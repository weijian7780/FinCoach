import { blobBytes, hashAttachment, isMissingFileError } from './backup-attachments';
import { attachmentReferences } from './backup-v2-domain';
import {
  defaultExportBackupClient,
  fetchBackups as fetchAllBackups,
  fetchBackupSourceData,
  type ExportBackupDataClient,
} from './export-backup';
import type {
  BackupAttachment,
  BackupRecord,
  BackupSourceData,
  FinancialBackupDocument,
  FinancialBackupDocumentV2,
} from './types';

type FileReference = Pick<BackupAttachment, 'bucket' | 'path'>;
type Digest = (bytes: ArrayBuffer) => Promise<string>;

export type RepairSources = {
  /** The user's records as they are now. */
  source: BackupSourceData;
  /** Newest first. */
  fetchBackups: () => Promise<BackupRecord[]>;
  /** Null when that backup is unusable; rejects when it could not be checked right now. */
  openBackup: (record: BackupRecord) => Promise<FinancialBackupDocument | null>;
};

// Where each kind of file is linked from, and what to clear when the file is lost.
// The database only lets a report lose its PDF together with its key.
const links: Record<BackupAttachment['bucket'], { table: string; column: string; cleared: Record<string, null> }> = {
  receipts: { table: 'transactions', column: 'receipt_image_path', cleared: { receipt_image_path: null } },
  'category-icons': { table: 'categories', column: 'icon_image_path', cleared: { icon_image_path: null } },
  'financial-reports': { table: 'reports', column: 'storage_path', cleared: { storage_path: null, report_key: null } },
};

/** Every file in a folder, with the fingerprint (ETag) Storage keeps of its content. */
async function listFolder(bucket: string, folder: string, client: ExportBackupDataClient) {
  const files = new Map<string, string | undefined>();
  for (;;) {
    const { data, error } = await client.storage.from(bucket).list(folder, { limit: 100, offset: files.size });
    if (error) throw error;
    const known = files.size;
    for (const file of (data ?? []) as { name: string; metadata?: { eTag?: string } | null }[]) {
      files.set(file.name, file.metadata?.eTag);
    }
    // Stop only when a page adds nothing, so a shorter page never hides later files.
    if (files.size === known) return files;
  }
}

/** Looks files up by path, listing each folder only once. */
function createFileIndex(client: ExportBackupDataClient) {
  const folders = new Map<string, Map<string, string | undefined>>();
  return async (bucket: string, path: string) => {
    const slash = path.lastIndexOf('/');
    const folder = path.slice(0, slash);
    const key = `${bucket}/${folder}`;
    const files = folders.get(key) ?? await listFolder(bucket, folder, client);
    folders.set(key, files);
    const name = path.slice(slash + 1);
    return { exists: files.has(name), fingerprint: files.get(name) };
  };
}

/** A file counts as missing only when its folder listing leaves it out and reading it
 * directly also says it does not exist. Anything unclear throws, so nothing is changed. */
async function findMissingFiles(source: BackupSourceData, client: ExportBackupDataClient) {
  const lookUp = createFileIndex(client);
  const missing: FileReference[] = [];
  for (const ref of attachmentReferences(source)) {
    if ((await lookUp(ref.bucket, ref.path)).exists) continue;
    const { data, error } = await client.storage.from(ref.bucket).download(ref.path);
    if (isMissingFileError(error)) missing.push(ref);
    else if (error || !data) throw error ?? new Error(`File could not be checked: ${ref.bucket}/${ref.path}`);
  }
  return missing;
}

/** The file's bytes, or null when it is gone or damaged. */
async function readIntact(bucket: string, path: string, expected: BackupAttachment,
  client: ExportBackupDataClient, digest: Digest) {
  const { data, error } = await client.storage.from(bucket).download(path);
  if (isMissingFileError(error)) return null;
  if (error || !data) throw error ?? new Error(`File could not be read: ${bucket}/${path}`);
  const bytes = await blobBytes(data as Blob);
  return bytes.byteLength === expected.size && await digest(bytes) === expected.checksumSha256 ? bytes : null;
}

/** Copies the file from an earlier backup to the place its record already points to. */
async function putBack(ref: FileReference, copies: BackupAttachment[], client: ExportBackupDataClient, digest: Digest) {
  for (const copy of copies) {
    const bytes = await readIntact('financial-backups', copy.backupPath, copy, client, digest);
    if (!bytes) continue;
    const { error } = await client.storage.from(ref.bucket)
      .upload(ref.path, bytes, { contentType: copy.contentType, upsert: false });
    // Reading it back also covers an upload that worked but whose reply was lost.
    if (await readIntact(ref.bucket, ref.path, copy, client, digest)) return true;
    throw error ?? new Error(`The recovered file could not be verified: ${ref.bucket}/${ref.path}`);
  }
  return false;
}

/** Fixes records that point to a file that is gone, which would block every backup.
 * The file is put back from an earlier backup. If no copy is left, only the dead link
 * is removed and the record stays. Returns true when nothing is missing any more. */
export async function repairFileLinks(userId: string, { source, fetchBackups, openBackup }: RepairSources,
  client: ExportBackupDataClient = defaultExportBackupClient, digest: Digest = hashAttachment) {
  const missing = await findMissingFiles(source, client);
  if (!missing.length) return true;

  const copies: BackupAttachment[] = [];
  for (const record of await fetchBackups()) {
    // Old-format backups saved only links, so they have no copies to offer.
    if (record.status !== 'completed' || record.schema_version !== 2) continue;
    const document = await openBackup(record);
    if (document?.schemaVersion === 2) copies.push(...document.attachments);
  }

  let repaired = true;
  for (const ref of missing) {
    const own = copies.filter((copy) => copy.bucket === ref.bucket && copy.path === ref.path);
    if (await putBack(ref, own, client, digest)) continue;
    const { table, column, cleared } = links[ref.bucket];
    const { data, error } = await client.from(table).update(cleared)
      .eq('user_id', userId).eq(column, ref.path).select('id');
    if (error) throw error;
    // The server does not let the app change some records, such as coach reports.
    if (!(data as unknown[] | null)?.length) repaired = false;
  }
  return repaired;
}

/** Removes the photos a finished restore replaced. Deleting is final, so a photo goes only when:
 * - the records used it before the restore and nothing uses it now;
 * - the backup that was just restored holds the same photo, proven by its fingerprint;
 * - no old-format backup is left, because those link to the original photos.
 * Report PDFs are never removed, because older coach messages still open them. */
export async function removeReplacedPhotos(userId: string, before: BackupSourceData,
  restored: FinancialBackupDocumentV2, client: ExportBackupDataClient = defaultExportBackupClient) {
  const backups = await fetchAllBackups(userId, undefined, client);
  if (backups.some((backup) => backup.status === 'completed' && backup.schema_version < 2)) return;

  const now = attachmentReferences(await fetchBackupSourceData(userId, client));
  const inUse = new Set(now.map((ref) => `${ref.bucket}/${ref.path}`));
  const lookUp = createFileIndex(client);
  const replaced = new Map<string, string[]>();
  for (const { bucket, path } of attachmentReferences(before)) {
    if (bucket === 'financial-reports' || inUse.has(`${bucket}/${path}`)) continue;
    // Copies made by an earlier restore have the checksum in their name.
    const saved = restored.attachments.find((copy) => copy.bucket === bucket &&
      (copy.path === path || path.includes(`-${copy.checksumSha256}.`)));
    if (!saved) continue;
    const old = await lookUp(bucket, path);
    const copy = await lookUp('financial-backups', saved.backupPath);
    if (!old.fingerprint || old.fingerprint !== copy.fingerprint) continue;
    replaced.set(bucket, [...(replaced.get(bucket) ?? []), path]);
  }

  for (const [bucket, paths] of replaced) {
    for (let start = 0; start < paths.length; start += 100) {
      const { error } = await client.storage.from(bucket).remove(paths.slice(start, start + 100));
      if (error) throw error;
    }
  }
}
