import Constants from 'expo-constants';
import * as Crypto from 'expo-crypto';

import { BackupBusyError, forgetBlockedBackup, isAutomaticBackupHeld, rememberBlockedBackup, runBackupJob, trackRunningBackup } from '@/lib/backup-activity';
import {
  createBackupObjectPath,
  DELETION_PENDING,
  isDefinitiveDatabaseError,
  selectAutomaticBackupsForDeletion,
  serializeBackupDocument,
  validateBackupDocument,
} from '@/lib/export-backup-domain';
import {
  createBackupRecord,
  completeFinancialBackup,
  deleteBackup,
  downloadBackupObject,
  fetchAutoBackupEnabled,
  fetchBackups,
  fetchBackupSourceData,
  updateBackupRecord,
  uploadBackupObject,
  removeBackupObject,
  reconcileStaleRecords,
} from '@/lib/export-backup';
import type {
  BackupRecord,
  BackupSourceData,
  BackupType,
  FinancialBackupDocumentV1,
  FinancialBackupDocument,
  FinancialBackupDocumentV2,
  BackupAttachment,
} from '@/lib/types';
import { backupCounts } from './backup-v2-domain';
import {
  captureBackupAttachments,
  isMissingFileError,
  MissingAttachmentError,
  RefusedFileError,
  removeBackupAttachmentCopies,
} from './backup-attachments';
import { canUnlink, MissingFilesError, repairFileLinks, UnconfirmedRemovalError, unlinkLostFile, type UnrecoveredFile } from './backup-repair';
import { lateCopies } from './unseen-saves';

type BackupUpdates = Partial<BackupRecord>;

export type BackupOrchestratorDependencies = {
  now: () => Date;
  appVersion: string;
  createBackupRecord: (userId: string, type: BackupType, fileName: string) => Promise<BackupRecord>;
  updateBackupRecord: (backupId: string, userId: string, updates: BackupUpdates) => Promise<BackupRecord>;
  fetchBackupSourceData: (userId: string, backupId?: string) => Promise<BackupSourceData>;
  uploadBackupObject: (path: string, bytes: ArrayBuffer) => Promise<{ path: string }>;
  fetchBackups: (userId: string, limit?: number) => Promise<BackupRecord[]>;
  deleteBackup: (record: BackupRecord) => Promise<void>;
  fetchAutoBackupEnabled: (userId: string) => Promise<boolean>;
  digest: (content: string) => Promise<string>;
  captureAttachments?: (userId: string, backupId: string, source: BackupSourceData) => Promise<BackupAttachment[]>;
  completeBackup?: (backupId: string, document: FinancialBackupDocumentV2, path: string, size: number, checksum: string) => Promise<BackupRecord>;
  cleanupAttachments?: (userId: string, backupId: string) => Promise<void>;
  removeUploadedObject?: (path: string) => Promise<void>;
  reconcileStale?: (userId: string, cutoffIso: string) => Promise<void>;
  repairAttachments?: (userId: string) => Promise<UnrecoveredFile[]>;
  /** Transactions the user deleted that a slow save has added again. */
  findLateCopies?: (userId: string, transactions: BackupSourceData['transactions']) => Promise<unknown[]>;
  removeLateCopies?: (userId: string) => Promise<unknown>;
};

const defaultDependencies: BackupOrchestratorDependencies = {
  now: () => new Date(),
  appVersion: Constants.expoConfig?.version ?? '1.0.0',
  createBackupRecord,
  updateBackupRecord,
  fetchBackupSourceData: (userId, backupId) => fetchBackupSourceData(userId, undefined, backupId),
  uploadBackupObject,
  fetchBackups,
  deleteBackup,
  fetchAutoBackupEnabled,
  digest: (content) =>
    Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, content),
  captureAttachments: captureBackupAttachments,
  completeBackup: completeFinancialBackup,
  cleanupAttachments: removeBackupAttachmentCopies,
  removeUploadedObject: removeBackupObject,
  reconcileStale: reconcileStaleRecords,
  repairAttachments: repairMissingAttachments,
  findLateCopies: lateCopies,
  // Loading the full list removes them, but keeps one that somebody has edited since.
  removeLateCopies: async (userId) => (await import('./transactions')).fetchTransactions(userId),
};

/** The backup would save a transaction the user has deleted, and restoring it would bring it back. */
class LateCopyError extends Error {
  constructor() {
    super('A transaction you deleted is still being removed. Your earlier backups were not changed. Please try again in a moment.');
  }
}

/** The user switched automatic backup off before this one had started. */
class AutomaticBackupOffError extends Error {}

function backupFileName(type: BackupType, date: Date) {
  const stamp = date.toISOString().replace(/[:.]/g, '-');
  return `FinCoach_${type}_backup_${stamp}.json`;
}

function exactArrayBuffer(bytes: Uint8Array) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** Puts back the files that records point to but that are gone. Returns the ones that are still
 * missing. The records themselves are never changed. */
export async function repairMissingAttachments(userId: string) {
  return repairFileLinks(userId, {
    source: await fetchBackupSourceData(userId),
    fetchBackups: () => fetchBackups(userId),
    async openBackup(record) {
      let blob: Blob;
      try {
        blob = await downloadBackupObject(record.storage_path!);
      } catch (error) {
        if (isMissingFileError(error)) return 'unlisted';
        throw error;
      }
      // Reading can fail for a moment. A text that was read but does not check out stays that way.
      try {
        await readBackupText(blob);
      } catch {
        return 'unreadable';
      }
      return downloadAndValidateBackup(record, userId, undefined, blob).catch(() => 'unlisted' as const);
    },
  });
}

/** Removes the links to lost photos that the user has just agreed to, one by one, but only when a
 * complete backup is possible afterwards. The questions may have been open for a long time, so
 * everything is checked again first: a copy that turned up is put back, and any file that is new,
 * changed or not solved by this stops it, and then nothing is removed. A failure in between stops
 * the rest but undoes nothing. The result counts only the removals that are certain, and `unknown`
 * those that could not be checked. */
export async function removeLostPhotoLinks(userId: string, agreed: UnrecoveredFile[]) {
  const result: { removed: number; unknown: number; failure?: unknown } = { removed: 0, unknown: 0 };
  const identity = ({ bucket, path, recordId, version }: UnrecoveredFile) => JSON.stringify([bucket, path, recordId, version]);
  const known = new Set(agreed.map(identity));
  try {
    const missing = await repairMissingAttachments(userId);
    if (!missing.every((file) => canUnlink(file) && known.has(identity(file)))) return result;
    for (const file of missing) if (await unlinkLostFile(userId, file)) result.removed += 1;
  } catch (error) {
    result.failure = error;
    if (error instanceof UnconfirmedRemovalError) result.unknown = 1;
  }
  return result;
}

/** Makes one full backup. Refused while another backup, restore or deletion of this account runs. */
export function performCloudBackup(
  userId: string,
  type: BackupType,
  dependencies: BackupOrchestratorDependencies = defaultDependencies,
) {
  return runBackupJob(userId, async () => {
    const completed = await attemptTwice(userId, type, dependencies);
    // Whatever stood in the way is solved, also for the automatic backup.
    await forgetBlockedBackup(userId);
    automaticBackupFailedAt.delete(userId);
    return completed;
  });
}

async function attemptTwice(userId: string, type: BackupType, dependencies: BackupOrchestratorDependencies) {
  try {
    return await attemptCloudBackup(userId, type, dependencies);
  } catch (error) {
    // Clear up what stood in the way, then try once more with a fresh copy of the data.
    if (error instanceof LateCopyError) {
      await dependencies.removeLateCopies?.(userId)
        .catch((cause) => console.warn('A deleted transaction could not be removed yet.', cause));
    } else if (error instanceof MissingAttachmentError) {
      await recoverMissingFiles(userId, dependencies, error);
    } else {
      throw error;
    }
    return attemptCloudBackup(userId, type, dependencies);
  }
}

/** Throws when a file stays missing. The backup then waits, because saving without the file would
 * mean cutting it loose from its record without the user knowing. */
async function recoverMissingFiles(userId: string, dependencies: BackupOrchestratorDependencies, original: Error) {
  const unrecovered = await dependencies.repairAttachments?.(userId).catch((cause) => {
    console.warn('Missing files could not be repaired yet.', cause);
    return null;
  });
  if (!unrecovered) throw original;
  if (unrecovered.length) throw new MissingFilesError(unrecovered);
}

/** An automatic backup starts only while the switch is on, also when it was just tapped off. */
async function isAutomaticBackupOn(userId: string, dependencies: BackupOrchestratorDependencies) {
  return !isAutomaticBackupHeld(userId) && await dependencies.fetchAutoBackupEnabled(userId) && !isAutomaticBackupHeld(userId);
}

const cleanupWarning = 'Backup completed. Older backup cleanup will retry later.';

/** Keeps the newest five automatic backups. One that cannot be removed never stops the others.
 * Returns true when nothing is left to remove. */
async function removeOldAutomaticBackups(history: BackupRecord[], dependencies: BackupOrchestratorDependencies) {
  let finished = !history.some((record) => record.cleanup_warning === DELETION_PENDING);
  for (const old of selectAutomaticBackupsForDeletion(history)) {
    try {
      await dependencies.deleteBackup(old);
    } catch (error) {
      finished = false;
      console.warn('An older backup could not be removed yet.', error);
    }
  }
  return finished;
}

async function attemptCloudBackup(
  userId: string,
  type: BackupType,
  dependencies: BackupOrchestratorDependencies,
) {
  // Asked as late as possible: the checks before this can take a while.
  if (type === 'automatic' && !await isAutomaticBackupOn(userId, dependencies)) throw new AutomaticBackupOffError();
  const createdAt = dependencies.now();
  const record = await dependencies.createBackupRecord(
    userId,
    type,
    backupFileName(type, createdAt),
  );
  const stopTracking = trackRunningBackup(record.id);
  let completionAttempted = false;
  let uploadedPath: string | null = null;

  try {
    await dependencies.updateBackupRecord(record.id, userId, { status: 'processing' });
    const source = await dependencies.fetchBackupSourceData(userId, record.id);
    // The server accepts only its own full copy, so a late copy cannot be left out of it here.
    if ((await dependencies.findLateCopies?.(userId, source.transactions))?.length) throw new LateCopyError();
    const canonical = JSON.parse(serializeBackupDocument(
      userId,
      dependencies.appVersion,
      { ...source, userCategories: source.userCategories ?? [] },
      createdAt.toISOString(),
    )) as FinancialBackupDocumentV1;
    const attachments = await (dependencies.captureAttachments ?? captureBackupAttachments)(userId, record.id, canonical.data);
    const document: FinancialBackupDocumentV2 = { ...canonical, schemaVersion: 2, counts: backupCounts(canonical.data), attachments };
    validateBackupDocument(document, userId);
    const json = JSON.stringify(document);
    const bytes = new TextEncoder().encode(json);
    const checksum = await dependencies.digest(json);
    const path = createBackupObjectPath(userId, type, record.id, createdAt);
    // Persist the planned object path so failed uploads can be cleaned later.
    await dependencies.updateBackupRecord(record.id, userId, { storage_path: path });
    uploadedPath = path;
    await dependencies.uploadBackupObject(path, exactArrayBuffer(bytes));
    completionAttempted = true;
    const completed = dependencies.completeBackup
      ? await dependencies.completeBackup(record.id, document, path, bytes.byteLength, checksum)
      : await dependencies.updateBackupRecord(record.id, userId, {
      status: 'completed',
      storage_path: path,
      file_size_bytes: bytes.byteLength,
      checksum_sha256: checksum,
      schema_version: 2,
      data_counts: document.counts,
      attachment_count: attachments.length,
      completed_at: dependencies.now().toISOString(),
    });

    if (type === 'automatic') {
      // Removing old backups is maintenance; the new verified backup stays completed.
      const cleaned = await dependencies.fetchBackups(userId, 100)
        .then((history) => removeOldAutomaticBackups(history.some((item) => item.id === completed.id) ? history : [completed, ...history], dependencies))
        .catch(() => false);
      if (!cleaned) {
        await dependencies.updateBackupRecord(record.id, userId, { cleanup_warning: cleanupWarning }).catch(() => undefined);
        completed.cleanup_warning = cleanupWarning;
      }
    }
    return completed;
  } catch (error) {
    if (completionAttempted) {
      // A lost response is not proof that the transaction rolled back. Preserve
      // a committed backup and leave an unknown outcome available for retry.
      const current = await dependencies.fetchBackups(userId, 100).then(records => records.find(b => b.id === record.id)).catch(() => undefined);
      if (current?.status === 'completed') return current;
      if (!isDefinitiveDatabaseError(error)) throw new Error('Backup completion could not be confirmed. Refresh backup history before retrying.');
    }
    // Deleting the record also drops its full server snapshot copy. If that
    // fails (often offline), mark it failed; stale cleanup deletes it later.
    const deleted = await dependencies.deleteBackup({ ...record, storage_path: uploadedPath })
      .then(() => true, () => false);
    if (!deleted) {
      if (uploadedPath) await dependencies.removeUploadedObject?.(uploadedPath).catch(() => undefined);
      await dependencies.cleanupAttachments?.(userId, record.id).catch(() => undefined);
      await dependencies
        .updateBackupRecord(record.id, userId, { status: 'failed' })
        .catch(() => undefined);
    }
    throw error;
  } finally {
    stopTracking();
  }
}

function readBackupText(blob: Blob): Promise<string> {
  // Browser Blobs support text(), but React Native's downloaded Blobs do not.
  // Read native data as UTF-8 without changing the JSON used for verification.
  if (typeof blob.text === 'function') return blob.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('The backup file could not be read as text.'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('The backup file could not be read.'));
    reader.onabort = () => reject(new Error('Reading the backup file was cancelled.'));
    reader.readAsText(blob, 'UTF-8');
  });
}

export async function downloadAndValidateBackup(
  record: BackupRecord,
  expectedUserId: string,
  dependencies: Pick<BackupOrchestratorDependencies, 'digest'> = defaultDependencies,
  downloadedBlob?: Blob,
): Promise<FinancialBackupDocument> {
  if (record.user_id !== expectedUserId || record.status !== 'completed' || !record.storage_path) {
    throw new Error('This backup is not available for restore.');
  }
  const blob = downloadedBlob ?? await downloadBackupObject(record.storage_path);
  const json = await readBackupText(blob);
  const size = new TextEncoder().encode(json).byteLength;
  if (record.file_size_bytes !== null && record.file_size_bytes !== size) {
    throw new Error('Backup verification failed. The stored file size does not match.');
  }
  const checksum = await dependencies.digest(json);
  if (record.checksum_sha256 && checksum !== record.checksum_sha256) {
    throw new Error('Backup verification failed. The checksum does not match.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('Invalid backup file.');
  }
  const document = validateBackupDocument(parsed, expectedUserId);
  if (document.schemaVersion === 2 && document.attachments.some(asset => !asset.backupPath.startsWith(`${expectedUserId}/assets/${record.id}/`))) {
    throw new Error('Backup attachment belongs to another snapshot.');
  }
  return document;
}

const automaticBackupInFlight = new Map<string, Promise<BackupRecord | null>>();
// Failed records are deleted, so the last failure time is kept per app session.
// Without it every foreground would re-copy all attachments and fail again.
const automaticBackupFailedAt = new Map<string, number>();
const automaticRetryDelayMs = 6 * 60 * 60 * 1000;
const staleBackupAgeMs = 15 * 60 * 1000;

export function runEligibleAutomaticBackup(
  userId: string,
  dependencies: BackupOrchestratorDependencies = defaultDependencies,
) {
  const existing = automaticBackupInFlight.get(userId);
  if (existing) return existing;

  const operation = (async () => {
    if (!await isAutomaticBackupOn(userId, dependencies)) return null;
    const now = dependencies.now().getTime();
    await dependencies.reconcileStale?.(userId, new Date(now - staleBackupAgeMs).toISOString())
      .catch((error) => console.warn('Unfinished backup cleanup will retry later.', error));
    const failedAt = automaticBackupFailedAt.get(userId);
    if (failedAt !== undefined && now - failedAt < automaticRetryDelayMs) return null;
    const history = await dependencies.fetchBackups(userId, 20);
    const cutoff = dependencies.now().getTime() - 24 * 60 * 60 * 1000;
    const recent = history.some(
      (record) =>
        record.backup_type === 'automatic' &&
        record.status === 'completed' &&
        new Date(record.completed_at ?? record.created_at).getTime() >= cutoff,
    );
    if (recent) {
      const latest = history.find(record => record.backup_type === 'automatic' && record.status === 'completed');
      await runBackupJob(userId, async () => {
        const cleaned = await removeOldAutomaticBackups(history, dependencies);
        // The warning stays until every old backup is really gone.
        if (latest && cleaned === Boolean(latest.cleanup_warning)) {
          await dependencies.updateBackupRecord(latest.id, userId, { cleanup_warning: cleaned ? null : cleanupWarning });
        }
      }).catch((error) => console.warn('Older backup cleanup will retry on the next foreground check.', error));
      return null;
    }
    try {
      return await performCloudBackup(userId, 'automatic', dependencies);
    } catch (error) {
      // Not a failure: the user is backing up or restoring, or has just switched this off.
      if (error instanceof BackupBusyError || error instanceof AutomaticBackupOffError) return null;
      automaticBackupFailedAt.set(userId, now);
      // Trying again later will not solve this, so the backup screen says that the user is needed.
      const blocking = error instanceof MissingFilesError ? error.files.find((file) => file.reason !== 'unreachable') : undefined;
      if (blocking) {
        const { record, reason, gone } = blocking;
        await rememberBlockedBackup(userId, { record, reason, gone, more: (error as MissingFilesError).files.length - 1 });
      } else if (error instanceof RefusedFileError) {
        await rememberBlockedBackup(userId, { record: error.what, reason: 'denied', gone: false, more: 0 });
      }
      throw error;
    }
  })();

  automaticBackupInFlight.set(userId, operation);
  const clear = () => {
    if (automaticBackupInFlight.get(userId) === operation) {
      automaticBackupInFlight.delete(userId);
    }
  };
  void operation.then(clear, clear);
  return operation;
}
