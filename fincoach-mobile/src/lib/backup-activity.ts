import type { MissingReason } from './backup-repair';
import { phoneList } from './phone-list';

/**
 * What this phone is doing with each account's backups right now. The backup screen, the restore
 * screen and the automatic check share it, so they never work against each other. It cannot see
 * another phone; there only the conditions in the database calls protect a backup.
 */
const working = new Set<string>();
const runningBackups = new Set<string>();
const offChoices = new Map<string, number>();

export class BackupBusyError extends Error {
  constructor() {
    super('Another backup, restore or deletion is still running on this phone. Wait for it to finish, then try again.');
    this.name = 'BackupBusyError';
  }
}

/** Runs one backup, restore or deletion per account at a time. A second one is refused and never
 * queued, because a queued restore or deletion could run long after the user confirmed it. */
export async function runBackupJob<T>(userId: string, job: () => Promise<T>): Promise<T> {
  if (working.has(userId)) throw new BackupBusyError();
  working.add(userId);
  try {
    return await job();
  } finally {
    working.delete(userId);
  }
}

/** Call when this phone starts filling a backup record, and the returned function when it stops. */
export function trackRunningBackup(backupId: string) {
  runningBackups.add(backupId);
  return () => { runningBackups.delete(backupId); };
}

/** However old its record is, this backup is still being made here. */
export function isBackupRunning(backupId: string) {
  return runningBackups.has(backupId);
}

/** The user switched automatic backup off, but the server has not confirmed it yet. No automatic
 * backup starts until the returned function is called. */
export function holdAutomaticBackup(userId: string) {
  offChoices.set(userId, (offChoices.get(userId) ?? 0) + 1);
  return () => { offChoices.set(userId, (offChoices.get(userId) ?? 1) - 1); };
}

export function isAutomaticBackupHeld(userId: string) {
  return (offChoices.get(userId) ?? 0) > 0;
}

/** The automatic backup waits for the user, because of the file of this record and perhaps of `more`
 * records. `gone` is false when the file may well be there but could not be checked. Kept on this
 * phone, like the budget warning setting, until a backup works. */
export type BlockedBackup = { record: string; reason: MissingReason; gone: boolean; more: number };

const blocked = phoneList<BlockedBackup>('blocked-backup', (entry) => {
  const { record, reason, gone, more } = (entry ?? {}) as Partial<BlockedBackup>;
  return typeof record === 'string' && typeof reason === 'string' && typeof more === 'number' ? { record, reason, gone: gone === true, more } : null;
});

export const rememberBlockedBackup = (userId: string, backup: BlockedBackup) => blocked.change(userId, () => [backup]);
export const forgetBlockedBackup = (userId: string) => blocked.change(userId, () => []);
export const readBlockedBackup = async (userId: string) => (await blocked.read(userId))[0] ?? null;
