import { afterEach, describe, expect, test, vi } from 'vitest';

import { BackupBusyError, holdAutomaticBackup, runBackupJob } from './backup-activity';
import { serializeBackupDocument } from './export-backup-domain';
import {
  downloadAndValidateBackup,
  performCloudBackup,
  runEligibleAutomaticBackup,
  type BackupOrchestratorDependencies,
} from './backup-orchestrator';
import type { BackupRecord } from './types';

vi.mock('expo-constants', () => ({ default: { expoConfig: { version: '1.0.0' } } }));
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: vi.fn().mockResolvedValue('checksum'),
}));
vi.mock('./export-backup', () => ({
  createBackupRecord: vi.fn(),
  completeFinancialBackup: vi.fn(),
  defaultExportBackupClient: {},
  removeBackupObject: vi.fn(),
  deleteBackup: vi.fn(),
  downloadBackupObject: vi.fn(),
  fetchAutoBackupEnabled: vi.fn(),
  fetchBackups: vi.fn(),
  fetchBackupSourceData: vi.fn(),
  reconcileStaleRecords: vi.fn(),
  updateBackupRecord: vi.fn(),
  uploadBackupObject: vi.fn(),
}));

afterEach(() => vi.unstubAllGlobals());

// React Native's downloaded Blob has no text() method. FileReader reads its
// native data instead; Node's Blob alone cannot reproduce this Android failure.
function nativeDownloadedBlob(content: string, failure?: Error) {
  const blob = { size: new TextEncoder().encode(content).byteLength, type: 'application/json' } as Blob;
  const readAsText = vi.fn();
  vi.stubGlobal('FileReader', class {
    result: string | null = null;
    error: Error | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsText(value: Blob, encoding: string) {
      readAsText(value, encoding);
      queueMicrotask(() => {
        if (failure) {
          this.error = failure;
          this.onerror?.();
        } else {
          this.result = content;
          this.onload?.();
        }
      });
    }
  });
  return { blob, readAsText };
}

function dependencies(): BackupOrchestratorDependencies {
  const completed = {
    id: 'backup-1',
    user_id: 'user-1',
    backup_type: 'automatic' as const,
    status: 'completed' as const,
    file_name: 'backup.json',
    storage_path: 'user-1/automatic/backup-1.json',
    file_size_bytes: 20,
    checksum_sha256: 'checksum',
    schema_version: 1,
    last_restore_status: null,
    last_restored_at: null,
    completed_at: '2026-07-16T00:00:00.000Z',
    created_at: '2026-07-16T00:00:00.000Z',
  };
  return {
    now: () => new Date('2026-07-16T12:00:00.000Z'),
    appVersion: '1.0.0',
    createBackupRecord: vi.fn().mockResolvedValue({ ...completed, status: 'pending' }),
    updateBackupRecord: vi.fn().mockResolvedValue(completed),
    fetchBackupSourceData: vi.fn().mockResolvedValue({
      profile: null,
      customCategories: [],
      transactions: [],
      monthlyBudgets: [],
      categoryLimits: [],
      savingsGoals: [],
      savingsContributions: [],
      reports: [],
      notificationPreferences: null,
      reminders: [],
      alerts: [],
    }),
    uploadBackupObject: vi.fn().mockResolvedValue({ path: completed.storage_path }),
    fetchBackups: vi.fn().mockResolvedValue([]),
    deleteBackup: vi.fn().mockResolvedValue(undefined),
    fetchAutoBackupEnabled: vi.fn().mockResolvedValue(true),
    digest: vi.fn().mockResolvedValue('checksum'),
  };
}

describe('cloud backup orchestration', () => {
  test('preserves a completed backup when the completion response is lost', async () => {
    const deps = dependencies();
    const completed = { ...(await deps.createBackupRecord('user-1', 'manual', 'backup.json')), status: 'completed' as const, schema_version: 2 };
    deps.completeBackup = async () => { throw new Error('Response lost after server commit'); };
    vi.mocked(deps.fetchBackups).mockResolvedValue([completed]);
    await expect(performCloudBackup('user-1', 'manual', deps)).resolves.toMatchObject({ status: 'completed', schema_version: 2 });
    expect(deps.updateBackupRecord).not.toHaveBeenCalledWith('backup-1', 'user-1', { status: 'failed' });
  });
  test('validates a native downloaded Blob without Blob.text()', async () => {
    const deps = dependencies();
    const source = await deps.fetchBackupSourceData('user-1');
    const json = serializeBackupDocument('user-1', '1.0.0', source, deps.now().toISOString());
    const { blob, readAsText } = nativeDownloadedBlob(json);
    const record = await deps.updateBackupRecord('backup-1', 'user-1', {});
    await expect(downloadAndValidateBackup(
      { ...record, file_size_bytes: blob.size }, 'user-1', deps, blob,
    )).resolves.toEqual(JSON.parse(json));
    expect(readAsText).toHaveBeenCalledWith(blob, 'UTF-8');
    expect(deps.digest).toHaveBeenCalledWith(json);
  });

  test.each([
    ['checksum mismatch', '{}', null, 'different', 'checksum does not match'],
    ['size mismatch', '{}', 100, 'checksum', 'file size does not match'],
    ['invalid JSON', '{broken', null, 'checksum', 'Invalid backup file'],
  ])('still blocks a native Blob with %s', async (_name, json, size, checksum, message) => {
    const deps = dependencies();
    const record = await deps.updateBackupRecord('backup-1', 'user-1', {});
    const { blob } = nativeDownloadedBlob(json);
    await expect(downloadAndValidateBackup(
      { ...record, file_size_bytes: size, checksum_sha256: checksum }, 'user-1', deps, blob,
    )).rejects.toThrow(message);
  });

  test('rejects native file read failures before hashing the backup', async () => {
    const deps = dependencies();
    const record = await deps.updateBackupRecord('backup-1', 'user-1', {});
    const { blob } = nativeDownloadedBlob('{}', new Error('Native read failed'));
    await expect(downloadAndValidateBackup(
      { ...record, file_size_bytes: null }, 'user-1', deps, blob,
    )).rejects.toThrow('Native read failed');
    expect(deps.digest).not.toHaveBeenCalled();
  });

  test('creates and uploads an exact automatic backup document', async () => {
    const deps = dependencies();
    await performCloudBackup('user-1', 'automatic', deps);
    expect(deps.uploadBackupObject).toHaveBeenCalledOnce();
    expect(deps.updateBackupRecord).toHaveBeenCalledWith(
      'backup-1',
      'user-1',
      expect.objectContaining({
        status: 'completed',
        checksum_sha256: 'checksum',
        schema_version: 2,
      }),
    );
  });

  test('skips automatic backup when the preference is disabled', async () => {
    const deps = dependencies();
    vi.mocked(deps.fetchAutoBackupEnabled).mockResolvedValue(false);
    await expect(runEligibleAutomaticBackup('user-1', deps)).resolves.toBeNull();
    expect(deps.createBackupRecord).not.toHaveBeenCalled();
  });

  test('skips automatic backup when a completed one exists within 24 hours', async () => {
    const deps = dependencies();
    vi.mocked(deps.fetchBackups).mockResolvedValue([
      {
        ...(await vi.mocked(deps.createBackupRecord)('user-1', 'automatic', 'backup.json')),
        status: 'completed',
        created_at: '2026-07-16T00:00:00.000Z',
      },
    ]);
    vi.mocked(deps.createBackupRecord).mockClear();
    await expect(runEligibleAutomaticBackup('user-1', deps)).resolves.toBeNull();
    expect(deps.createBackupRecord).not.toHaveBeenCalled();
  });

  test('shares one in-flight automatic backup promise per user', async () => {
    const deps = dependencies();
    let release!: () => void;
    vi.mocked(deps.fetchBackupSourceData).mockImplementation(
      () => new Promise((resolve) => {
        release = () => resolve({
          profile: null,
          customCategories: [],
          transactions: [],
          monthlyBudgets: [],
          categoryLimits: [],
          savingsGoals: [],
          savingsContributions: [],
          reports: [],
          notificationPreferences: null,
          reminders: [],
          alerts: [],
        });
      }),
    );
    const first = runEligibleAutomaticBackup('user-1', deps);
    const second = runEligibleAutomaticBackup('user-1', deps);
    await vi.waitFor(() => expect(deps.createBackupRecord).toHaveBeenCalledOnce());
    release();
    await Promise.all([first, second]);
    expect(deps.createBackupRecord).toHaveBeenCalledOnce();
  });

  test('blocks a downloaded backup when its checksum differs', async () => {
    const deps = dependencies();
    vi.mocked(deps.digest).mockResolvedValue('tampered');
    const record = await vi.mocked(deps.updateBackupRecord)(
      'backup-1',
      'user-1',
      {},
    );
    await expect(
      downloadAndValidateBackup(
        { ...record, checksum_sha256: 'expected', file_size_bytes: null },
        'user-1',
        deps,
        new Blob(['{}']),
      ),
    ).rejects.toThrow('checksum does not match');
  });
  test('deletes a definitively failed backup so its snapshot copy is not kept', async () => {
    const deps = dependencies();
    deps.completeBackup = async () => { throw Object.assign(new Error('deadlock'), { code: '40P01' }); };
    await expect(performCloudBackup('user-1', 'manual', deps)).rejects.toThrow('deadlock');
    expect(deps.deleteBackup).toHaveBeenCalledWith(expect.objectContaining({
      id: 'backup-1', storage_path: expect.stringContaining('user-1/manual/'),
    }));
    expect(deps.updateBackupRecord).not.toHaveBeenCalledWith('backup-1', 'user-1', { status: 'failed' });
  });

  test('marks the backup failed when it cannot be deleted', async () => {
    const deps = dependencies();
    vi.mocked(deps.fetchBackupSourceData).mockRejectedValue(Object.assign(new Error('denied'), { code: '42501' }));
    vi.mocked(deps.deleteBackup).mockRejectedValue(new Error('offline'));
    await expect(performCloudBackup('user-1', 'manual', deps)).rejects.toThrow('denied');
    expect(deps.updateBackupRecord).toHaveBeenCalledWith('backup-1', 'user-1', { status: 'failed' });
  });

  test('waits six hours after a failed automatic backup and cleans stale records', async () => {
    const deps = dependencies();
    let clock = new Date('2026-07-16T12:00:00.000Z').getTime();
    deps.now = () => new Date(clock);
    deps.reconcileStale = vi.fn().mockResolvedValue(undefined);
    vi.mocked(deps.fetchBackupSourceData).mockRejectedValue(new Error('attachment missing'));
    await expect(runEligibleAutomaticBackup('user-retry', deps)).rejects.toThrow('attachment missing');
    expect(deps.reconcileStale).toHaveBeenCalledWith('user-retry', '2026-07-16T11:45:00.000Z');
    clock += 60 * 60 * 1000;
    await expect(runEligibleAutomaticBackup('user-retry', deps)).resolves.toBeNull();
    expect(deps.createBackupRecord).toHaveBeenCalledOnce();
    clock += 6 * 60 * 60 * 1000;
    await expect(runEligibleAutomaticBackup('user-retry', deps)).rejects.toThrow('attachment missing');
    expect(deps.createBackupRecord).toHaveBeenCalledTimes(2);
  });
});

// Safe outcomes for the review of 2026-12-28. The names give its check numbers.
describe('automatic backup and the switch', () => {
  test('A01 switching it off during a slow check stops the backup before a record is made', async () => {
    const deps = dependencies();
    let enabled = true;
    vi.mocked(deps.fetchAutoBackupEnabled).mockImplementation(async () => enabled);
    vi.mocked(deps.fetchBackups).mockImplementation(async () => { enabled = false; return []; });
    await expect(runEligibleAutomaticBackup('user-a01', deps)).resolves.toBeNull();
    expect(deps.createBackupRecord).not.toHaveBeenCalled();
    // It was not a failure, so switching it on again works at once instead of after six hours.
    enabled = true;
    vi.mocked(deps.fetchBackups).mockResolvedValue([]);
    await expect(runEligibleAutomaticBackup('user-a01', deps)).resolves.toMatchObject({ status: 'completed' });
  });

  test('A01 a tap on "off" that is still being saved counts already', async () => {
    const deps = dependencies();
    const release = holdAutomaticBackup('user-hold');
    await expect(runEligibleAutomaticBackup('user-hold', deps)).resolves.toBeNull();
    expect(deps.fetchAutoBackupEnabled).not.toHaveBeenCalled();
    // The server never confirmed the tap, so the saved "on" counts again.
    release();
    await expect(runEligibleAutomaticBackup('user-hold', deps)).resolves.toMatchObject({ status: 'completed' });
  });

  test('a backup that is already uploading when it is switched off is finished', async () => {
    const deps = dependencies();
    let enabled = true;
    vi.mocked(deps.fetchAutoBackupEnabled).mockImplementation(async () => enabled);
    vi.mocked(deps.uploadBackupObject).mockImplementation(async (path) => { enabled = false; return { path }; });
    await expect(runEligibleAutomaticBackup('user-uploading', deps)).resolves.toMatchObject({ status: 'completed' });
  });

  test('it steps aside for a running backup, restore or deletion and tries again next time', async () => {
    const deps = dependencies();
    await runBackupJob('user-busy', async () => {
      await expect(runEligibleAutomaticBackup('user-busy', deps)).resolves.toBeNull();
      await expect(performCloudBackup('user-busy', 'manual', deps)).rejects.toThrow(BackupBusyError);
    });
    expect(deps.createBackupRecord).not.toHaveBeenCalled();
    await expect(runEligibleAutomaticBackup('user-busy', deps)).resolves.toMatchObject({ status: 'completed' });
  });
});

describe('keeping five automatic backups', () => {
  async function eightBackups(newestAt: string) {
    const deps = dependencies();
    const seed = await deps.updateBackupRecord('backup-1', 'user-1', {});
    vi.mocked(deps.updateBackupRecord).mockClear();
    const rows: BackupRecord[] = Array.from({ length: 8 }, (_, day) => {
      const at = new Date(Date.parse(newestAt) - day * 24 * 60 * 60 * 1000).toISOString();
      return { ...seed, id: `auto-${day}`, created_at: at, completed_at: at };
    });
    const manual: BackupRecord = { ...seed, id: 'manual', backup_type: 'manual', created_at: '2026-01-01T00:00:00Z' };
    vi.mocked(deps.fetchBackups).mockResolvedValue([...rows, manual]);
    return { deps, rows };
  }
  const deleted = (deps: BackupOrchestratorDependencies) => vi.mocked(deps.deleteBackup).mock.calls.map(([record]) => record.id);

  test('A03 the newest five and every manual backup stay', async () => {
    const { deps } = await eightBackups('2026-07-16T06:00:00Z');
    await runEligibleAutomaticBackup('user-keep', deps);
    expect(deleted(deps)).toEqual(['auto-5', 'auto-6', 'auto-7']);
    expect(deps.updateBackupRecord).not.toHaveBeenCalled();
  });

  test('A04 one backup that cannot be removed does not stop the others, and the warning stays', async () => {
    const { deps, rows } = await eightBackups('2026-07-16T06:00:00Z');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(deps.deleteBackup).mockImplementation(async ({ id }) => { if (id === 'auto-5') throw new Error('locked'); });
    await runEligibleAutomaticBackup('user-keep', deps);
    expect(deleted(deps)).toEqual(['auto-5', 'auto-6', 'auto-7']);
    expect(deps.updateBackupRecord).toHaveBeenCalledWith('auto-0', 'user-keep', { cleanup_warning: 'Backup completed. Older backup cleanup will retry later.' });

    // Next time only auto-5 is left. The warning goes when that one is gone too.
    rows[0].cleanup_warning = 'Backup completed. Older backup cleanup will retry later.';
    vi.mocked(deps.fetchBackups).mockResolvedValue(rows.slice(0, 6));
    vi.mocked(deps.updateBackupRecord).mockClear();
    await runEligibleAutomaticBackup('user-keep', deps);
    expect(deps.updateBackupRecord).not.toHaveBeenCalled();
    vi.mocked(deps.deleteBackup).mockResolvedValue(undefined);
    await runEligibleAutomaticBackup('user-keep', deps);
    expect(deps.updateBackupRecord).toHaveBeenCalledWith('auto-0', 'user-keep', { cleanup_warning: null });
  });

  test('A04 the same holds right after a new backup, which stays completed', async () => {
    const { deps } = await eightBackups('2026-07-10T06:00:00Z');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(deps.deleteBackup).mockRejectedValueOnce(new Error('locked'));
    const completed = await runEligibleAutomaticBackup('user-keep', deps);
    expect(completed).toMatchObject({ id: 'backup-1', status: 'completed', cleanup_warning: expect.stringContaining('retry later') });
    // The new one is the first of the five.
    expect(deleted(deps)).toEqual(['auto-4', 'auto-5', 'auto-6', 'auto-7']);
  });
});
