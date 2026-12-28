import * as Crypto from 'expo-crypto';
import { decode } from 'base64-arraybuffer';
import { attachmentReferences, backupAttachmentExtensions, describeFile, safeOwnerPath } from './backup-v2-domain';
import { defaultExportBackupClient, type ExportBackupDataClient } from './export-backup';
import type { BackupAttachment, BackupSourceData, FinancialBackupDocumentV2 } from './types';

export async function blobBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  // Native React Native Blobs may lack both text() and arrayBuffer().
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string' || !reader.result.includes(';base64,')) reject(new Error('Attachment could not be read.'));
      else resolve(decode(reader.result.split(';base64,')[1]));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Attachment could not be read.'));
    reader.onabort = () => reject(new Error('Attachment reading cancelled.'));
    reader.readAsDataURL(blob);
  });
}

export async function hashAttachment(bytes: ArrayBuffer) {
  // Android's native digest only accepts a typed array; a raw ArrayBuffer fails
  // with "no ArrayBuffer attached" even though the TS type allows it.
  const hash = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, new Uint8Array(bytes));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

/** A record points to a file that is no longer in Storage. */
export class MissingAttachmentError extends Error {}

/** True only when Storage clearly says the file does not exist. An expired login
 * also answers 404 ("Bucket not found") and a lost connection has no code, so
 * neither is ever mistaken for a missing file. */
export function isMissingFileError(error: unknown) {
  const { statusCode, message } = (error ?? {}) as { statusCode?: unknown; message?: unknown };
  return String(statusCode) === '404' && /object not found/i.test(String(message));
}

/** The server answered and said no: missing rights, or a login that has ended ("Bucket not found").
 * A lost connection never looks like this. */
export function isRefusedError(error: unknown) {
  const { code, statusCode, message } = (error ?? {}) as { code?: unknown; statusCode?: unknown; message?: unknown };
  return ['401', '403'].includes(String(statusCode)) || ['42501', 'PGRST301'].includes(String(code))
    || /row-level security|bucket not found|jwt/i.test(String(message));
}

/** The server did not let the app read a file. */
export class RefusedFileError extends Error {
  constructor(public readonly what: string) {
    super(`The server did not allow FinCoach to read ${what}. Sign out and in again, then try again.`);
  }
}

/** Why a stored file could not be read, for the user. `what` names it, such as: the receipt photo of "Lunch". */
export function unreadableFileError(error: unknown, what: string) {
  if (isMissingFileError(error)) return new MissingAttachmentError(`FinCoach could not find ${what}.`);
  if (isRefusedError(error)) return new RefusedFileError(what);
  return new Error(`FinCoach could not read ${what}. Check your connection and try again.`);
}

async function downloaded(bucket: string, path: string, client: ExportBackupDataClient, what: string) {
  const result = await client.storage.from(bucket).download(path);
  if (result.error || !result.data) throw unreadableFileError(result.error, what);
  return result.data as Blob;
}

const mimeExtensions = backupAttachmentExtensions;

function startsWith(bytes: Uint8Array, signature: number[], offset = 0) {
  return bytes.length >= offset + signature.length && signature.every((value, index) => bytes[offset + index] === value);
}

/** Android can download a stored file with an empty or generic type, so the
 * file's own first bytes decide the type when the reported one is unusable. */
export function attachmentContentType(reported: string | undefined, bytes: ArrayBuffer) {
  const normalized = (reported ?? '').split(';')[0].trim().toLowerCase();
  const declared = normalized === 'image/jpg' ? 'image/jpeg' : normalized;
  if (declared && declared !== 'application/octet-stream') return declared;
  const head = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 12));
  if (startsWith(head, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(head, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(head, [0x52, 0x49, 0x46, 0x46]) && startsWith(head, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return declared;
}

/** Cleanup must never replace the error that caused it. */
async function removeQuietly(client: ExportBackupDataClient, bucket: string, paths: string[]) {
  try {
    const result = await client.storage.from(bucket).remove(paths);
    if (result.error) console.warn('Unused attachment cleanup will need retry.', result.error);
  } catch (error) {
    console.warn('Unused attachment cleanup will need retry.', error);
  }
}

/** Backup copies are immutable and independent of the original file lifecycle. */
export async function captureBackupAttachments(userId: string, backupId: string, source: BackupSourceData,
  client: ExportBackupDataClient = defaultExportBackupClient,
  digest: (bytes: ArrayBuffer) => Promise<string> = hashAttachment): Promise<BackupAttachment[]> {
  const manifest: BackupAttachment[] = [];
  try {
    for (const ref of attachmentReferences(source)) {
      if (!safeOwnerPath(ref.path, userId)) throw new Error('Attachment owner mismatch.');
      const what = describeFile(ref, source);
      const blob = await downloaded(ref.bucket, ref.path, client, what);
      const bytes = await blobBytes(blob);
      const contentType = attachmentContentType(blob.type, bytes);
      if (!Object.prototype.hasOwnProperty.call(mimeExtensions, contentType) || !bytes.byteLength) throw new Error('Unsupported or empty backup attachment.');
      const checksumSha256 = await digest(bytes);
      const backupPath = `${userId}/assets/${backupId}/${manifest.length}-${checksumSha256}.${mimeExtensions[contentType]}`;
      const result = await client.storage.from('financial-backups').upload(backupPath, bytes, { contentType, upsert: false });
      if (result.error) throw result.error;
      manifest.push({ ...ref, backupPath, contentType, size: bytes.byteLength, checksumSha256 });
      // Verify the actual stored copy before allowing the backup to complete.
      const stored = await downloaded('financial-backups', backupPath, client, `the new copy of ${what}`);
      const storedBytes = await blobBytes(stored);
      if (storedBytes.byteLength !== bytes.byteLength || await digest(storedBytes) !== checksumSha256) throw new Error('Attachment copy verification failed.');
    }
    return manifest;
  } catch (error) {
    if (manifest.length) await removeQuietly(client, 'financial-backups', manifest.map(a => a.backupPath));
    throw error;
  }
}

export type RestoredAttachmentPath = { bucket: BackupAttachment['bucket']; path: string; restoredPath: string };

/** Restoring the same backup again would leave one more copy of each report PDF every time, because
 * older coach messages keep the earlier ones in use. So the PDF this backup restored before is used
 * again, if the same report still has it and its bytes are still the saved ones. */
async function reportAlreadyRestored(asset: BackupAttachment, backupId: string, document: FinancialBackupDocumentV2,
  current: BackupSourceData | null, client: ExportBackupDataClient, digest: (bytes: ArrayBuffer) => Promise<string>) {
  if (asset.bucket !== 'financial-reports') return null;
  const saved = document.data.reports.find((report) => report.storage_path === asset.path);
  const path = current?.reports.find((report) => report.id === saved?.id && report.report_key === saved?.report_key)?.storage_path;
  if (!path?.startsWith(`${document.userId}/restored/${backupId}/`) || !safeOwnerPath(path, document.userId)) return null;
  try {
    const bytes = await blobBytes(await downloaded(asset.bucket, path, client, 'this PDF'));
    return bytes.byteLength === asset.size && await digest(bytes) === asset.checksumSha256 ? path : null;
  } catch {
    return null; // Not usable, so a new copy is made as usual.
  }
}

/** Every copy is downloaded and hashed before any financial rows are replaced.
 * Existing source objects are never overwritten; recovery uses new owned paths. */
export async function prepareRestoreAttachments(backupId: string, document: FinancialBackupDocumentV2,
  client: ExportBackupDataClient = defaultExportBackupClient,
  digest: (bytes: ArrayBuffer) => Promise<string> = hashAttachment,
  current: BackupSourceData | null = null) {
  // Separate attempts must never clean up objects committed by another restore.
  const attemptId = Crypto.randomUUID();
  const paths: RestoredAttachmentPath[] = [];
  const created: RestoredAttachmentPath[] = [];
  const cleanup = async () => {
    for (const ref of created) await removeQuietly(client, ref.bucket, [ref.restoredPath]);
  };
  try {
    // Read and verify each immutable copy, then upload into the recovery namespace.
    for (const [index, asset] of document.attachments.entries()) {
      const restoredBefore = await reportAlreadyRestored(asset, backupId, document, current, client, digest);
      if (restoredBefore) {
        // Not in `created`: a failed restore must never remove a file that is in use now.
        paths.push({ bucket: asset.bucket, path: asset.path, restoredPath: restoredBefore });
        continue;
      }
      const what = describeFile(asset, document.data);
      const blob = await downloaded('financial-backups', asset.backupPath, client, `the saved copy of ${what}`);
      const bytes = await blobBytes(blob);
      if (bytes.byteLength !== asset.size || await digest(bytes) !== asset.checksumSha256) throw new Error('Backup attachment checksum or size mismatch.');
      const extension = Object.prototype.hasOwnProperty.call(mimeExtensions, asset.contentType) ? mimeExtensions[asset.contentType] : null;
      if (!extension) throw new Error('Unsupported backup attachment type.');
      const restoredPath = `${document.userId}/restored/${backupId}/${attemptId}/${index}-${asset.checksumSha256}.${extension}`;
      const ref = { bucket: asset.bucket, path: asset.path, restoredPath };
      const existing = await client.storage.from(asset.bucket).download(restoredPath);
      if (existing.data && !existing.error) {
        const existingBytes = await blobBytes(existing.data as Blob);
        if (existingBytes.byteLength !== asset.size || await digest(existingBytes) !== asset.checksumSha256) throw new Error('Recovery destination contains different data.');
      } else {
        const result = await client.storage.from(asset.bucket).upload(restoredPath, bytes, { contentType: asset.contentType, upsert: false });
        if (result.error) throw result.error;
        created.push(ref);
        const uploaded = await blobBytes(await downloaded(asset.bucket, restoredPath, client, `the restored copy of ${what}`));
        if (uploaded.byteLength !== asset.size || await digest(uploaded) !== asset.checksumSha256) throw new Error('Recovered attachment verification failed.');
      }
      paths.push(ref);
    }
    return { paths, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function removeBackupAttachmentCopies(userId: string, backupId: string,
  client: ExportBackupDataClient = defaultExportBackupClient) {
  const prefix = `${userId}/assets/${backupId}`;
  // Delete from the front on each iteration; offset pagination while deleting
  // would skip objects as the remaining list shrinks.
  let previousBatch = '';
  while (true) {
    const result = await client.storage.from('financial-backups').list(prefix, { limit: 100, offset: 0 });
    if (result.error) throw result.error;
    // Storage lists a placeholder in some folders; it is not a backup copy.
    const files = ((result.data ?? []) as { name: string }[]).filter(f => f.name !== '.emptyFolderPlaceholder');
    if (!files.length) return;
    // If a removal reports success but the same files come back, stop instead of looping forever.
    const batch = files.map(f => f.name).join('/');
    if (batch === previousBatch) throw new Error('Backup attachment copies could not be removed.');
    previousBatch = batch;
    const removed = await client.storage.from('financial-backups').remove(files.map(f => `${prefix}/${f.name}`));
    if (removed.error) throw removed.error;
  }
}
