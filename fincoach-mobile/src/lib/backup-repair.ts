import { blobBytes, hashAttachment, isMissingFileError, isRefusedError, unreadableFileError } from './backup-attachments';
import { attachmentReferences, backupAttachmentExtensions, recordsOfFile, safeOwnerPath, type FileReference } from './backup-v2-domain';
import type { BlockedBackup } from './backup-activity';
import { isDefinitiveDatabaseError } from './export-backup-domain';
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

type Digest = (bytes: ArrayBuffer) => Promise<string>;

export type RepairSources = {
  /** The user's records as they are now. */
  source: BackupSourceData;
  /** Newest first. */
  fetchBackups: () => Promise<BackupRecord[]>;
  /** 'unlisted' when that backup's own file is gone or damaged, so it cannot say which copy belongs
   * to which record; 'unreadable' when it could not be read this time; rejects when it could not be
   * reached. */
  openBackup: (record: BackupRecord) => Promise<FinancialBackupDocument | 'unlisted' | 'unreadable'>;
};

/** Why a file is still missing:
 * - lost: it is gone, and every backup was checked and holds no copy;
 * - damaged: the only copies found are not the original any more;
 * - unlisted: a backup may hold a copy, but its list of files is missing or damaged;
 * - unproven: a backup holds a photo of the same record, but nothing tells whether it is this one;
 * - unreadable: a backup that may hold a copy could not be read this time;
 * - refused: a good copy was found, but the server did not let the app put it back;
 * - denied, unreachable: the server refused the check, or could not be reached. */
export type MissingReason = 'lost' | 'damaged' | 'unlisted' | 'unproven' | 'unreadable' | 'refused' | 'denied' | 'unreachable';

/** One record whose file is missing, or could not even be checked: then `gone` is false. */
export type UnrecoveredFile = FileReference & {
  recordId: string | number; record: string; version: Record<string, string>; reason: MissingReason; gone: boolean;
};

// Where each kind of file is linked from.
const links: Record<BackupAttachment['bucket'], { table: string; column: string }> = {
  receipts: { table: 'transactions', column: 'receipt_image_path' },
  'category-icons': { table: 'categories', column: 'icon_image_path' },
  'financial-reports': { table: 'reports', column: 'storage_path' },
};

const waysOut: Record<BackupAttachment['bucket'], string> = {
  receipts: 'Open that transaction and scan its receipt again',
  'category-icons': 'Choose another picture for that category',
  'financial-reports': 'The report and its link are kept. Please contact the FinCoach administrator',
};

function explainFile(file: UnrecoveredFile) {
  const wayOut = waysOut[file.bucket];
  switch (file.reason) {
    case 'lost':
      return `The file is gone and none of your backups holds a copy. ${wayOut}${canUnlink(file) ? ', or tap "Back up now" to remove only the link to it' : ''}.`;
    case 'damaged': return `The file is gone and its saved copy is damaged. ${wayOut}.`;
    case 'unlisted':
      return `The file is gone. A backup may still hold a copy, but its list of files is missing or damaged, so the copy cannot be matched safely. ${wayOut}.`;
    case 'unproven':
      return `The file is gone. A backup holds a file for the same record, but FinCoach cannot prove that it is the same one. ${wayOut}.`;
    case 'unreadable': return 'The file is gone. A backup that may hold a copy could not be read just now. Please try again later.';
    case 'refused': return file.path.split('/')[1] === 'coach'
      ? 'A saved copy was found, but only the FinCoach administrator can put a protected coach report back.'
      : 'A saved copy was found, but the server did not allow FinCoach to put it back. Sign out and in again, then try again.';
    case 'denied': return `${file.gone ? 'The file is gone, and the server did not allow FinCoach to look for a copy' : 'The server did not allow FinCoach to check it'}. Sign out and in again, then try again.`;
    case 'unreachable': return `${file.gone ? 'The file is gone, and your backups could not be checked for a copy' : 'It could not be checked'}. Check your connection and try again.`;
  }
}

/** Files that a removed link cannot solve come first, because they decide what happens next. */
const hardestFirst = (files: UnrecoveredFile[]) => [...files].sort((one, other) => Number(canUnlink(one)) - Number(canUnlink(other)));

/** Names one file only, because every file can have its own cause and its own way out. */
export function explainMissingFiles(unsorted: UnrecoveredFile[]) {
  const files = hardestFirst(unsorted);
  const more = files.length - 1;
  return `${files[0].record}. ${explainFile(files[0])}${more ? ` ${more} more ${more === 1 ? 'file needs' : 'files need'} attention too.` : ''}`;
}

/** A backup cannot be complete without these files. */
export class MissingFilesError extends Error {
  readonly files: UnrecoveredFile[];
  constructor(files: UnrecoveredFile[]) {
    super(`This backup needs ${explainMissingFiles(files)} Your earlier backups were not changed.`);
    this.name = 'MissingFilesError';
    this.files = hardestFirst(files);
  }
}

/** Why the automatic backup waits, with the real cause: a file is called gone only when it is. */
export function explainWaiting({ record, reason, gone, more }: BlockedBackup) {
  const causes: Record<MissingReason, string> = {
    lost: `${record} is gone and no backup holds a copy`,
    damaged: `${record} is gone and its saved copy is damaged`,
    unlisted: `${record} is gone and a backup that may hold a copy has lost its list of files`,
    unproven: `${record} is gone and no copy could be proven to be the same file`,
    unreadable: `${record} is gone and a backup that may hold a copy could not be read`,
    refused: `the server did not allow FinCoach to put back ${record}`,
    denied: gone ? `${record} is gone and the server did not allow FinCoach to look for a copy` : `the server did not allow FinCoach to check ${record}`,
    unreachable: `${record} could not be checked`,
  };
  return `Automatic backup is waiting, because ${causes[reason]}.${more ? ` ${more} more ${more === 1 ? 'file needs' : 'files need'} attention too.` : ''} Tap "Back up now" to see what you can do.`;
}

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
async function isMissing(ref: FileReference, lookUp: ReturnType<typeof createFileIndex>, client: ExportBackupDataClient) {
  if ((await lookUp(ref.bucket, ref.path)).exists) return false;
  const { data, error } = await client.storage.from(ref.bucket).download(ref.path);
  if (isMissingFileError(error)) return true;
  if (error || !data) throw error ?? new Error('The file could not be checked.');
  return false;
}

/** A stored file that may hold the missing content, and how to prove that it does. */
type Copy = { bucket: string; path: string; checksum: string; size?: number; contentType: string };

async function readCopy(copy: Pick<Copy, 'bucket' | 'path' | 'checksum' | 'size'>, client: ExportBackupDataClient, digest: Digest) {
  const { data, error } = await client.storage.from(copy.bucket).download(copy.path);
  if (isMissingFileError(error)) return 'gone';
  if (error || !data) throw error ?? new Error('The file could not be read.');
  const bytes = await blobBytes(data as Blob);
  const intact = (copy.size === undefined || bytes.byteLength === copy.size) && await digest(bytes) === copy.checksum;
  return intact ? bytes : 'damaged';
}

/** Copies the first intact copy to the place the record already points to. Never overwrites. */
async function putBack(ref: FileReference, copies: Copy[], client: ExportBackupDataClient, digest: Digest): Promise<'recovered' | 'refused' | 'damaged' | 'lost'> {
  let damaged = false;
  for (const copy of copies) {
    const bytes = await readCopy(copy, client, digest);
    if (bytes === 'damaged') damaged = true;
    if (typeof bytes === 'string') continue;
    const { error } = await client.storage.from(ref.bucket)
      .upload(ref.path, bytes, { contentType: copy.contentType, upsert: false });
    // Reading it back also covers an upload that worked but whose reply was lost.
    if (typeof await readCopy({ ...copy, ...ref }, client, digest) !== 'string') return 'recovered';
    if (isRefusedError(error)) return 'refused';
    throw error ?? new Error('The recovered file could not be verified.');
  }
  return damaged ? 'damaged' : 'lost';
}

const contentTypes = Object.fromEntries(Object.entries(backupAttachmentExtensions).map(([type, extension]) => [extension, type]));

/** Backup copies and restored files carry the checksum of their content in their name. */
function namedCopy(bucket: string, path: string): Copy | null {
  const [, checksum, extension] = /\/\d+-([a-f0-9]{64})\.(\w+)$/.exec(path) ?? [];
  return checksum && contentTypes[extension] ? { bucket, path, checksum, contentType: contentTypes[extension] } : null;
}

const isRestoredPath = (path: string, userId: string) => path.startsWith(`${userId}/restored/`) && safeOwnerPath(path, userId);

/** All files that earlier restores left in this bucket: restored/<backup>/<attempt>/<file>. */
async function listRestoredFiles(bucket: string, userId: string, client: ExportBackupDataClient) {
  let folders = [`${userId}/restored`];
  for (let depth = 0; depth < 3; depth += 1) {
    const next: string[] = [];
    for (const folder of folders) for (const name of (await listFolder(bucket, folder, client)).keys()) next.push(`${folder}/${name}`);
    folders = next;
  }
  return folders.flatMap((path) => namedCopy(bucket, path) ?? []);
}

/** Every copy in every completed backup. A backup without a usable list of files still has the
 * files themselves, so those are listed too, but only their checksums tell what they are. */
async function collectCopies(userId: string, { fetchBackups, openBackup }: RepairSources, client: ExportBackupDataClient) {
  const listed: BackupAttachment[] = [];
  const unlisted: (Copy & { why: 'unlisted' | 'unreadable' })[] = [];
  // Records whose saved file came from an earlier restore. Its first name is not known any more.
  const renamed = new Set<string>();
  for (const record of await fetchBackups()) {
    // Old-format backups saved only links, so they have no copies to offer.
    if (record.status !== 'completed' || record.schema_version !== 2) continue;
    const document = await openBackup(record);
    if (typeof document !== 'string') {
      if (document.schemaVersion !== 2) continue;
      listed.push(...document.attachments);
      for (const copy of document.attachments) {
        if (isRestoredPath(copy.path, userId)) for (const { id } of recordsOfFile(copy, document.data)) renamed.add(`${copy.bucket}/${id}`);
      }
      continue;
    }
    const folder = `${userId}/assets/${record.id}`;
    for (const name of (await listFolder('financial-backups', folder, client)).keys()) {
      const copy = namedCopy('financial-backups', `${folder}/${name}`);
      if (copy) unlisted.push({ ...copy, why: document });
    }
  }
  return { listed, unlisted, renamed };
}

/** Puts back files that records point to but that are gone, which would block every backup.
 * Returns the ones that are still missing, each with its cause. Their records keep the link, so
 * nothing is cut loose without the user knowing. */
export async function repairFileLinks(userId: string, sources: RepairSources,
  client: ExportBackupDataClient = defaultExportBackupClient, digest: Digest = hashAttachment): Promise<UnrecoveredFile[]> {
  const { source } = sources;
  const unrecovered: UnrecoveredFile[] = [];
  const report = (ref: FileReference, reason: MissingReason, { gone = true, isLinked = () => true }: { gone?: boolean; isLinked?: (id: string | number) => boolean } = {}) => {
    for (const { id, text, version } of recordsOfFile(ref, source)) if (isLinked(id)) unrecovered.push({ ...ref, recordId: id, record: text, version, reason, gone });
  };
  const references = attachmentReferences(source);
  // Where the work is, in case it has to stop: the file being checked, and the ones that are
  // known to be gone but not settled yet.
  let checking: FileReference | null = null;
  let unsettled: FileReference[] = [];
  try {
    const lookUp = createFileIndex(client);
    for (const ref of references) {
      checking = ref;
      if (await isMissing(ref, lookUp, client)) unsettled.push(ref);
    }
    checking = null;
    if (!unsettled.length) return [];
    const { listed, unlisted, renamed } = await collectCopies(userId, sources, client);
    const restored = new Map<string, Copy[]>();

    for (const ref of [...unsettled]) {
      unsettled = unsettled.slice(unsettled.indexOf(ref));
      // The user may have replaced or deleted it since these records were read.
      const { table, column } = links[ref.bucket];
      const { data, error } = await client.from(table).select('id').eq('user_id', userId).eq(column, ref.path);
      if (error) throw error;
      const linkedIds = ((data ?? []) as { id: string | number }[]).map((row) => row.id);
      if (!linkedIds.length) continue;

      // A backup's list tells the checksum of this file, and so does the name a restore gave it.
      // Any intact copy with that checksum is the same file, whichever backup or restore it is from.
      const sameFile = listed.filter((copy) => copy.bucket === ref.bucket && copy.path === ref.path);
      const ownName = isRestoredPath(ref.path, userId) ? namedCopy(ref.bucket, ref.path) : null;
      const checksums = new Set([...sameFile.map((copy) => copy.checksumSha256), ...(ownName ? [ownName.checksum] : [])]);
      const isWanted = (copy: Copy) => checksums.has(copy.checksum);
      let result = await putBack(ref, [
        ...listed.filter((copy) => copy.bucket === ref.bucket).map((copy): Copy => (
          { bucket: 'financial-backups', path: copy.backupPath, checksum: copy.checksumSha256, size: copy.size, contentType: copy.contentType })),
        ...unlisted,
      ].filter(isWanted), client, digest);
      if ((result === 'lost' || result === 'damaged') && checksums.size) {
        const others = restored.get(ref.bucket) ?? await listRestoredFiles(ref.bucket, userId, client);
        restored.set(ref.bucket, others);
        const next = await putBack(ref, others.filter((copy) => copy.path !== ref.path && isWanted(copy)), client, digest);
        if (next !== 'lost') result = next;
      }
      if (result === 'recovered') continue;

      // Without a known checksum, a copy of the same kind in a backup without a list may be this file.
      const isPdf = ref.bucket === 'financial-reports';
      const doubts: MissingReason[] = checksums.size ? [] : unlisted.filter((copy) => (copy.contentType === 'application/pdf') === isPdf).map((copy) => copy.why);
      if (!checksums.size && linkedIds.some((id) => renamed.has(`${ref.bucket}/${id}`))) doubts.push('unproven');
      const doubt = doubts.includes('unreadable') ? 'unreadable' : doubts[0];
      report(ref, result === 'lost' && doubt ? doubt : result, { isLinked: (id) => linkedIds.includes(id) });
    }
  } catch (error) {
    // The other files would most likely fail the same way, so the check stops here.
    console.warn('Missing files could not be checked completely.', error);
    const reason = isRefusedError(error) ? 'denied' : 'unreachable';
    for (const ref of unsettled) report(ref, reason);
    if (checking) report(checking, reason, { gone: false });
  }
  return unrecovered;
}

/** Only a photo that is proven gone may be let go. A report always keeps its PDF link. */
export function canUnlink(file: UnrecoveredFile) {
  return file.reason === 'lost' && file.bucket !== 'financial-reports';
}

/** The link may or may not have been removed: the reply was lost and the record cannot be read. */
export class UnconfirmedRemovalError extends Error {}

/** Removes the link of one record to a photo that is gone for good. Use removeLostPhotoLinks, which
 * looks for copies again first. Everything else in the record stays. Returns false, and changes
 * nothing, when the photo is back or the record is not the version the user was shown any more.
 * Any error except UnconfirmedRemovalError means that the link was not removed. */
export async function unlinkLostFile(userId: string, file: UnrecoveredFile, client: ExportBackupDataClient = defaultExportBackupClient) {
  if (!canUnlink(file) || !safeOwnerPath(file.path, userId)) throw new Error('This link cannot be removed.');
  // Checked again, because the question may have been open for a long time.
  const missing = await isMissing(file, createFileIndex(client), client)
    .catch((error) => { throw unreadableFileError(error, file.record); });
  if (!missing) return false;
  const { table, column } = links[file.bucket];
  // An open edit screen then notices that the transaction changed, as after every other change.
  const newVersion = table === 'transactions' ? { updated_at: new Date().toISOString() } : null;
  let update = client.from(table).update({ [column]: null, ...newVersion })
    .eq('id', file.recordId).eq('user_id', userId).eq(column, file.path);
  for (const [seenColumn, seen] of Object.entries(file.version)) update = update.eq(seenColumn, seen);
  let failure: unknown;
  try {
    const { data, error } = await update.select('id');
    if (!error) return ((data ?? []) as unknown[]).length === 1;
    failure = error;
  } catch (error) {
    failure = error;
  }
  if (isDefinitiveDatabaseError(failure)) throw failure;
  // Without an answer the change may still have been made, so the record itself decides.
  let link: unknown;
  try {
    const { data, error } = await client.from(table).select(`id, ${column}`).eq('id', file.recordId).eq('user_id', userId).maybeSingle();
    if (error) throw error;
    link = (data as Record<string, unknown> | null)?.[column];
  } catch {
    throw new UnconfirmedRemovalError();
  }
  if (link === file.path) throw failure;
  return link === null;
}

/** What is certain about the links the user agreed to let go of, `total` in all. */
export type RemovedLinks = { removed: number; unknown: number; total: number };

const inWords = (count: number) => ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][count] ?? String(count);

/** For example: One of two missing photo links was removed. Your financial records are unchanged. */
export function explainRemovedLinks({ removed, unknown, total }: RemovedLinks) {
  const links = total === 1 ? 'missing photo link' : 'missing photo links';
  const were = removed === 1 ? 'was' : 'were';
  let text: string;
  if (removed === total) text = total === 1 ? `The ${links} was removed.` : `${total === 2 ? 'Both' : `All ${inWords(total)}`} ${links} were removed.`;
  else if (removed) text = `${inWords(removed)} of ${inWords(total)} ${links} ${were} removed.`;
  else if (unknown) text = '';
  else text = 'No photo link was removed.';
  if (unknown) text += `${text && ' '}For ${removed ? `${inWords(unknown)} more` : total === 1 ? 'the missing photo link' : `${inWords(unknown)} of ${inWords(total)} ${links}`}, it could not be checked whether it was removed.`;
  return `${text[0].toUpperCase()}${text.slice(1)} Your financial records are unchanged.`;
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
