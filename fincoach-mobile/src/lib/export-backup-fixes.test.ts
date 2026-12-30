// Unit checks for the 2026-11-21 Export & Backup logic fixes (no schema or UI change).
import { createHash } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';

import { attachmentContentType, captureBackupAttachments, prepareRestoreAttachments, removeBackupAttachmentCopies } from './backup-attachments';
import { backupCounts, validateV2Document } from './backup-v2-domain';
import { fetchExportSourceData, reconcileStaleRecords, type ExportBackupDataClient } from './export-backup';
import {
  buildExportCsv,
  buildExportHtml,
  formatExportBackupError,
  normalizeExportContents,
  normalizeExportSelection,
  validateExportSelection,
} from './export-backup-domain';
import {
  clearCurrentExport,
  clearCurrentExportUnlessOwner,
  getCurrentExport,
  setCurrentExport,
  shareExportFile,
  type ExportFilePlatform,
} from './export-files';
import type { BackupSourceData, ExportSourceData, FinancialBackupDocumentV2 } from './types';

// vi.mock calls are hoisted above the imports by Vitest.
vi.mock('expo-crypto', () => ({ CryptoDigestAlgorithm: { SHA256: 'SHA-256' }, randomUUID: () => 'attempt', digest: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ supabase: {} }));
vi.mock('./supabase', () => ({ supabase: {} }));
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));
vi.mock('expo-print', () => ({ printToFileAsync: vi.fn() }));
vi.mock('expo-sharing', () => ({ isAvailableAsync: vi.fn(), shareAsync: vi.fn() }));

const hash = async (bytes: ArrayBuffer) => createHash('sha256').update(new Uint8Array(bytes)).digest('hex');
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const empty: BackupSourceData = { profile: null, customCategories: [], userCategories: [], transactions: [], monthlyBudgets: [],
  categoryLimits: [], savingsGoals: [], savingsContributions: [], reports: [], notificationPreferences: null, reminders: [], alerts: [] };
const source = (paths: string[]) => ({ ...empty, transactions: paths.map((path, i) => ({ id: `t-${i}`, user_id: 'owner', receipt_image_path: path })) } as BackupSourceData);

function storage(initial: [string, Blob][], options: { removeThrows?: boolean } = {}) {
  const files = new Map(initial);
  const client = { storage: { from: (bucket: string) => ({
    download: async (path: string) => ({ data: files.get(`${bucket}/${path}`) ?? null, error: files.has(`${bucket}/${path}`) ? null : { message: 'not found' } }),
    upload: async (path: string, body: ArrayBuffer, upload: { contentType: string }) => {
      files.set(`${bucket}/${path}`, new Blob([body], { type: upload.contentType }));
      return { data: { path }, error: null };
    },
    remove: async (paths: string[]) => {
      if (options.removeThrows) throw new Error('cleanup exploded');
      paths.forEach(path => files.delete(`${bucket}/${path}`));
      return { data: paths, error: null };
    },
  }) } } as unknown as ExportBackupDataClient;
  return { files, client };
}

describe('attachment file type', () => {
  test('tidies the reported type', () => {
    expect(attachmentContentType(' Image/JPG ; charset=x', new ArrayBuffer(0))).toBe('image/jpeg');
  });
  test.each([
    ['application/pdf', [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]],
    ['image/png', [...png]],
    ['image/jpeg', [0xff, 0xd8, 0xff, 0xe0]],
    ['image/webp', [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]],
  ])('reads %s from the file bytes when Android reports no type', (expected, bytes) => {
    expect(attachmentContentType('', new Uint8Array(bytes).buffer)).toBe(expected);
    expect(attachmentContentType('application/octet-stream', new Uint8Array(bytes).buffer)).toBe(expected);
  });
  test('a backup succeeds when the stored receipt comes back with an empty type', async () => {
    const { client } = storage([['receipts/owner/a.png', new Blob([png], { type: '' })]]);
    const manifest = await captureBackupAttachments('owner', 'backup', source(['owner/a.png']), client, hash);
    expect(manifest[0].contentType).toBe('image/png');
    expect(manifest[0].backupPath.endsWith('.png')).toBe(true);
  });
  test('a manifest with an unsupported type is rejected instead of making ".undefined" files', async () => {
    const { client } = storage([['receipts/owner/a.png', new Blob([png], { type: 'image/png' })]]);
    const data = source(['owner/a.png']);
    const attachments = await captureBackupAttachments('owner', 'backup', data, client, hash);
    const document: FinancialBackupDocumentV2 = { schemaVersion: 2, userId: 'owner', appVersion: '1', createdAt: '2026-10-01',
      data, counts: backupCounts(data), attachments: [{ ...attachments[0], contentType: 'image/gif' }] };
    expect(() => validateV2Document(document)).toThrow('Invalid backup attachment manifest.');
    await expect(prepareRestoreAttachments('backup', document, client, hash)).rejects.toThrow('Unsupported backup attachment type.');
  });
});

describe('attachment cleanup', () => {
  test('a cleanup failure never hides the error that caused the cleanup', async () => {
    const { client } = storage([['receipts/owner/a.png', new Blob([png], { type: 'image/png' })]], { removeThrows: true });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(captureBackupAttachments('owner', 'backup', source(['owner/a.png', 'owner/missing.png']), client, hash))
      .rejects.toThrow('FinCoach could not read the receipt photo of');
  });
  test('stops instead of looping forever when removed copies keep coming back', async () => {
    const client = { storage: { from: () => ({
      list: async () => ({ data: [{ name: 'stuck.png' }], error: null }),
      remove: async () => ({ data: [], error: null }),
    }) } } as unknown as ExportBackupDataClient;
    await expect(removeBackupAttachmentCopies('owner', 'backup', client)).rejects.toThrow('could not be removed');
  });
  test('ignores the storage folder placeholder', async () => {
    const remove = vi.fn();
    const client = { storage: { from: () => ({
      list: async () => ({ data: [{ name: '.emptyFolderPlaceholder' }], error: null }), remove,
    }) } } as unknown as ExportBackupDataClient;
    await removeBackupAttachmentCopies('owner', 'backup', client);
    expect(remove).not.toHaveBeenCalled();
  });
});

// A chainable fake query: every builder call returns itself, awaiting gives `result`.
function query(result: unknown): unknown {
  const target: Record<string, unknown> = {};
  const proxy: unknown = new Proxy(target, {
    get: (_, prop) => prop === 'then'
      ? (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(result).then(resolve, reject)
      : () => proxy,
  });
  return proxy;
}

describe('export and cleanup queries', () => {
  test('only the chosen sections are read', async () => {
    const tables: string[] = [];
    const client = { from: (table: string) => { tables.push(table); return query({ data: [], count: 0, error: null }); } } as unknown as ExportBackupDataClient;
    const result = await fetchExportSourceData('owner', { format: 'csv', startDate: ' 2026-10-01 ', endDate: '2026-10-31', contents: ['savings'] }, client);
    expect(tables).toEqual(['savings_goals']);
    expect(result.transactions).toEqual([]);
  });
  test('one stale backup that fails to delete does not stop the others', async () => {
    const old = { user_id: 'owner', status: 'failed', created_at: '2026-10-20T00:00:00Z', storage_path: null };
    const records = [{ ...old, id: 'bad' }, { ...old, id: 'good' }];
    const locked = { message: 'locked', code: '55P03' };
    // The list first, then one conditional mark per record, then the removal of the marked one.
    const replies = [{ data: records, error: null }, { data: null, error: locked }, { data: [records[1]], error: null }, { data: null, error: null }];
    const client = {
      from: (table: string) => query(table === 'backups' ? replies.shift() : { data: null, error: null }),
      rpc: () => { throw new Error('Cleanup must never use the unconditional delete.'); },
      storage: { from: () => ({ list: async () => ({ data: [], error: null }), remove: async () => ({ data: [], error: null }) }) },
    } as unknown as ExportBackupDataClient;
    await expect(reconcileStaleRecords('owner', '2026-10-21T00:00:00Z', client)).rejects.toMatchObject({ message: 'locked' });
    expect(replies).toEqual([]);
  });
});

describe('export domain', () => {
  test('sections are de-duplicated and kept in one fixed order', () => {
    expect(normalizeExportContents(['report', 'transaction', 'report', 'budget'])).toEqual(['transaction', 'budget', 'report']);
  });
  test('dates with stray spaces are accepted and trimmed', () => {
    const selection = { format: 'csv' as const, startDate: ' 2026-10-01', endDate: '2026-10-31 ', contents: ['transaction' as const] };
    expect(validateExportSelection(selection)).toBeNull();
    expect(normalizeExportSelection(selection)).toMatchObject({ startDate: '2026-10-01', endDate: '2026-10-31' });
  });
  test('a transaction with no category and a report with a bad date do not crash the export', () => {
    const data = { transactions: [{ transaction_date: '2026-10-02', description: 'x', amount: 1, source: 'a,b', category: null }],
      monthlyBudgets: [], categoryLimits: [], savingsGoals: [], reports: [{ period: 'Oct', type: 'monthly', generated_at: 'not a date' }] } as unknown as ExportSourceData;
    const selection = { format: 'csv' as const, startDate: '2026-10-01', endDate: '2026-10-31', contents: ['transaction' as const, 'report' as const] };
    const csv = buildExportCsv(data, selection);
    expect(csv).toContain('2026-10-02,x,,,1.00,"a,b"');
    expect(csv).not.toContain('not a date');
    expect(() => buildExportHtml(data, selection)).not.toThrow();
  });
  test.each([
    [{ message: 'permission denied for bucket financial-backups', code: '42501' }, 'permission denied for bucket financial-backups'],
    [new Error('network down'), 'network down'],
    [{ code: '23505' }, 'Fallback text'],
    [null, 'Fallback text'],
    [{ message: 'relation "public.backups" does not exist', code: '' }, 'Export & Backup database setup is not installed yet. Apply the module migration in Supabase, then retry.'],
    [{ message: 'Could not find the function public.restore_financial_backup_v2', code: 'PGRST202' }, 'Export & Backup database setup is not installed yet. Apply the module migration in Supabase, then retry.'],
  ])('error %o reads as %s', (error, expected) => {
    expect(formatExportBackupError(error, 'Fallback text')).toBe(expected);
  });
});

describe('held export file ownership', () => {
  const file = { uri: 'file:///cache/a.csv', size: 1, mimeType: 'text/csv' as const, fileName: 'a.csv', format: 'csv' as const, ownerId: 'owner-a', exportId: 'export-a' };
  const platform = (exists = true): ExportFilePlatform => ({
    writeText: vi.fn(), readBytes: vi.fn(), printHtml: vi.fn(), moveToExports: vi.fn(),
    isSharingAvailable: vi.fn().mockResolvedValue(true), share: vi.fn(), remove: vi.fn(), exists: () => exists,
  });
  test('only the account that made it can get it', () => {
    setCurrentExport(file, platform());
    expect(getCurrentExport('owner-a')).toBe(file);
    expect(getCurrentExport('owner-b')).toBeNull();
    expect(getCurrentExport(null)).toBeNull();
    clearCurrentExport(platform());
  });
  test('sign-out or a different account deletes it; the same account keeps it', () => {
    const adapter = platform();
    setCurrentExport(file, adapter);
    clearCurrentExportUnlessOwner('owner-a', adapter);
    expect(getCurrentExport()).toBe(file);
    clearCurrentExportUnlessOwner('owner-b', adapter);
    expect(getCurrentExport()).toBeNull();
    expect(adapter.remove).toHaveBeenCalledWith(file.uri);
  });
  test('sharing a file Android already cleared gives a clear message', async () => {
    const adapter = platform(false);
    await expect(shareExportFile(file, adapter)).rejects.toThrow('no longer on the device');
    expect(adapter.share).not.toHaveBeenCalled();
  });
});
