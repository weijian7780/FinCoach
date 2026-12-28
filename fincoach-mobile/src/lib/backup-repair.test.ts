// One missing photo used to block every later backup, and every restore left the photos it
// replaced behind. These checks run the real backup code on a small fake Supabase; its
// storage answers are copied from the live server.
import { createHash } from 'node:crypto';
import { beforeEach, expect, test, vi } from 'vitest';

import { BackupBusyError, forgetBlockedBackup, readBlockedBackup, runBackupJob } from './backup-activity';
import { downloadAndValidateBackup, performCloudBackup, removeLostPhotoLinks, repairMissingAttachments, runEligibleAutomaticBackup } from './backup-orchestrator';
import { canUnlink, explainRemovedLinks, explainWaiting, removeReplacedPhotos, unlinkLostFile } from './backup-repair';
import { attachmentReferences } from './backup-v2-domain';
import { buildExportCsv, buildExportHtml } from './export-backup-domain';
import { deleteBackup, fetchBackupSourceData, fetchExportSourceData, reconcileStaleRecords, restoreFinancialBackup, type ExportBackupDataClient } from './export-backup';
import { deleteReceiptImage, deleteTransaction, deleteTransactionWithReceipt } from './transactions';
import { saveAnswered, saveDeleted, saveSent, settleSaves } from './unseen-saves';
import type { BackupRecord, BackupSourceData, FinancialBackupDocument, FinancialBackupDocumentV2 } from './types';

type Row = Record<string, unknown>;
type Reply = { data: unknown; error: unknown; count?: number };

const live = vi.hoisted(() => ({ server: null as unknown as {
  from: (table: string) => unknown;
  rpc: (name: string, args: Record<string, unknown>) => unknown;
  bucket: (name: string) => unknown;
} }));
vi.mock('@/lib/supabase', () => ({ supabase: {
  from: (table: string) => live.server.from(table),
  rpc: (name: string, args: Record<string, unknown>) => live.server.rpc(name, args),
  storage: { from: (name: string) => live.server.bucket(name) },
} }));
vi.mock('expo-constants', () => ({ default: { expoConfig: { version: '1.0.0' } } }));
vi.mock('expo-crypto', async () => {
  const { createHash, randomUUID } = await import('node:crypto');
  return {
    CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
    randomUUID,
    digest: async (_algorithm: string, bytes: Uint8Array) => new Uint8Array(createHash('sha256').update(bytes).digest()).buffer,
    digestStringAsync: async (_algorithm: string, text: string) => createHash('sha256').update(text).digest('hex'),
  };
});

const user = 'user-1';
const notFound = { status: 400, statusCode: '404', message: 'Object not found' };
const expiredLogin = { status: 400, statusCode: '404', message: 'Bucket not found' };
const offline = { message: 'Network request failed' };
const empty: BackupSourceData = { profile: null, customCategories: [], userCategories: [], transactions: [], monthlyBudgets: [],
  categoryLimits: [], savingsGoals: [], savingsContributions: [], reports: [], notificationPreferences: null, reminders: [], alerts: [] };

function createServer() {
  const files = new Map<string, Blob>();
  const tables: Record<string, Row[]> = { transactions: [], categories: [], reports: [], backups: [], data_exports: [], profiles: [{ id: user, auto_backup_enabled: true }] };
  const snapshots = new Map<unknown, BackupSourceData>();
  // Set to make a request fail: return an error for the given bucket/path.
  const fail: { download?: (key: string) => unknown; list?: (key: string) => unknown; upload?: (key: string) => unknown } = {};
  let created = 0;

  const bucket = (name: string) => ({
    download: async (path: string): Promise<Reply> => {
      const key = `${name}/${path}`;
      const error = fail.download?.(key) ?? (files.has(key) ? null : notFound);
      return { data: error ? null : files.get(key), error };
    },
    upload: async (path: string, body: ArrayBuffer, options: { contentType: string }): Promise<Reply> => {
      const key = `${name}/${path}`;
      if (name === 'financial-reports' && path.split('/')[1] === 'coach') return { data: null, error: { statusCode: '403', message: 'new row violates row-level security policy' } };
      // The live rule on coach reports: the app may not write to their folder.
      if (name === 'financial-reports' && path.split('/')[1] === 'coach') return { data: null, error: { statusCode: '403', message: 'new row violates row-level security policy' } };
      const refused = fail.upload?.(key);
      if (refused) return { data: null, error: refused };
      if (files.has(key)) return { data: null, error: { statusCode: '409', message: 'The resource already exists' } };
      files.set(key, new Blob([body], { type: options.contentType }));
      return { data: { path }, error: null };
    },
    remove: async (paths: string[]): Promise<Reply> => {
      paths.forEach((path) => files.delete(`${name}/${path}`));
      return { data: paths, error: null };
    },
    list: async (folder: string, { limit, offset }: { limit: number; offset: number }): Promise<Reply> => {
      const prefix = `${name}/${folder}/`;
      const error = fail.list?.(prefix) ?? null;
      // Like the live server, a folder is listed by its name only, without any file details.
      const names = [...new Set([...files.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length).split('/')[0]))].sort();
      const page = await Promise.all(names.slice(offset, offset + limit).map(async (file) => (files.has(prefix + file) ? {
        name: file,
        id: `id-${file}`,
        metadata: { eTag: createHash('md5').update(await files.get(prefix + file)!.text()).digest('hex') },
      } : { name: file, id: null, metadata: null })));
      return { data: error ? null : page, error };
    },
  });

  const from = (table: string) => {
    const filters: ((row: Row) => boolean)[] = [];
    let action = 'select';
    let values: Row = {};
    let range = [0, Number.MAX_SAFE_INTEGER];
    const run = () => {
      if (action === 'insert') {
        created += 1;
        tables[table].unshift({ id: `${table}-${created}`, created_at: new Date(Date.now() + created).toISOString(), ...values });
        return [tables[table][0]];
      }
      let rows = tables[table].filter((row) => filters.every((matches) => matches(row)));
      if (action === 'delete') tables[table] = tables[table].filter((row) => !rows.includes(row));
      if (action === 'update') {
        // The live rule on reports: the app may not change the ones the coach made.
        rows = rows.filter((row) => !String(row.report_key ?? '').startsWith('coach:'));
        rows.forEach((row) => Object.assign(row, values));
      }
      return rows;
    };
    const query = {
      insert: (next: Row) => { action = 'insert'; values = next; return query; },
      update: (next: Row) => { action = 'update'; values = next; return query; },
      delete: () => { action = 'delete'; return query; },
      eq: (column: string, value: unknown) => { filters.push((row) => row[column] === value); return query; },
      in: (column: string, values: unknown[]) => { filters.push((row) => values.includes(row[column])); return query; },
      gte: (column: string, value: string) => { filters.push((row) => String(row[column]) >= value); return query; },
      lte: (column: string, value: string) => { filters.push((row) => String(row[column]) <= value); return query; },
      select: () => query, order: () => query, limit: () => query,
      range: (first: number, last: number) => { range = [first, last]; return query; },
      single: async (): Promise<Reply> => {
        const [row] = run();
        return row ? { data: row, error: null } : { data: null, error: { code: 'PGRST116', message: 'Cannot coerce the result to a single JSON object' } };
      },
      maybeSingle: async (): Promise<Reply> => ({ data: run()[0] ?? null, error: null }),
      then: (resolve: (reply: Reply) => void) => {
        const rows = run();
        resolve({ data: rows.slice(range[0], range[1] + 1), count: rows.length, error: null });
      },
    };
    return query;
  };

  const rpc = async (name: string, args: Row): Promise<Reply> => {
    const record = tables.backups.find((row) => row.id === args.backup_record_id);
    if (name === 'financial_backup_snapshot_v2') {
      if (args.backup_record_id && !['pending', 'processing'].includes(String(record?.status))) return { data: null, error: { code: 'P0001', message: 'Pending owned backup not found.' } };
      const snapshot = structuredClone({ ...empty, transactions: tables.transactions, customCategories: tables.categories, reports: tables.reports }) as unknown as BackupSourceData;
      if (args.backup_record_id) snapshots.set(args.backup_record_id, snapshot);
      return { data: structuredClone(snapshot), error: null };
    }
    if (name === 'begin_financial_backup_delete_v2') {
      if (!record) return { data: null, error: { code: 'P0001', message: 'Backup unavailable' } };
      Object.assign(record, { status: 'failed', cleanup_warning: 'Deletion pending' });
      return { data: null, error: null };
    }
    if (name === 'restore_financial_backup_v1' || name === 'restore_financial_backup_v2') {
      // Like the live functions: version 1 puts records back as saved, without checking their
      // files; version 2 links them to the copies the app has just recovered.
      const saved = structuredClone((args.payload as FinancialBackupDocument).data);
      const moved = (args.restored_paths ?? []) as { bucket: string; path: string; restoredPath: string }[];
      const relink = (rows: unknown[], bucketName: string, column: string) => (rows as Row[]).map((row) => ({
        ...row, [column]: moved.find((file) => file.bucket === bucketName && file.path === row[column])?.restoredPath ?? row[column],
      }));
      tables.transactions = relink(saved.transactions, 'receipts', 'receipt_image_path');
      tables.categories = relink(saved.customCategories, 'category-icons', 'icon_image_path');
      tables.reports = relink(saved.reports, 'financial-reports', 'storage_path');
      Object.assign(record!, { last_restore_status: 'completed', last_restored_at: new Date().toISOString() });
      return { data: {}, error: null };
    }
    if (record?.status !== 'processing') return { data: null, error: { code: 'P0001', message: 'Processing backup not found.' } };
    const document = args.document as FinancialBackupDocumentV2;
    if (document.attachments.length !== attachmentReferences(snapshots.get(args.backup_record_id)!).length) {
      return { data: null, error: { code: 'P0001', message: 'Attachment coverage mismatch.' } };
    }
    Object.assign(record!, { status: 'completed', schema_version: 2, storage_path: args.object_path, file_size_bytes: args.object_size,
      checksum_sha256: args.checksum, attachment_count: document.attachments.length, completed_at: new Date().toISOString() });
    return { data: record, error: null };
  };

  return { bucket, fail, files, from, rpc, tables };
}

let server: ReturnType<typeof createServer>;
const photo = (text: string) => new Blob([text], { type: 'image/jpeg' });
const receipt = (name: string) => `receipts/${user}/${name}.jpg`;
const linkOf = (id: string) => server.tables.transactions.find((row) => row.id === id)?.receipt_image_path;
const completed = () => server.tables.backups.filter((row) => row.status === 'completed');
function addReceipt(id: string) {
  server.files.set(receipt(id), photo(`photo of ${id}`));
  server.tables.transactions.push({ id, user_id: user, amount: 12.5, transaction_date: '2026-10-05', description: `Lunch ${id}`,
    created_at: '2026-10-05T09:00:00Z', updated_at: '2026-10-05T09:00:00Z', receipt_image_path: `${user}/${id}.jpg` });
}
const backUp = () => performCloudBackup(user, 'manual');

beforeEach(async () => {
  vi.useRealTimers();
  await forgetBlockedBackup(user);
  server = createServer();
  live.server = server;
  addReceipt('a');
  addReceipt('b');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

const lostLunchB = 'This backup needs the receipt photo of "Lunch b" (2026-10-05). The file is gone and none of your backups holds a copy. '
  + 'Open that transaction and scan its receipt again, or tap "Back up now" to remove only the link to it. Your earlier backups were not changed.';

test('a lost receipt keeps its link, and the backup says which record to correct', async () => {
  const saved = structuredClone({ ...empty, transactions: server.tables.transactions }) as unknown as BackupSourceData;
  server.tables.backups.push({ id: 'old', user_id: user, status: 'completed', schema_version: 1, storage_path: 'old.json' });
  await deleteTransaction('b', user);
  await deleteReceiptImage(`${user}/b.jpg`);
  await restoreFinancialBackup('old', { schemaVersion: 1, createdAt: '2026-10-08T00:00:00Z', userId: user, appVersion: '1.0.0', data: saved });
  expect(server.files.has(receipt('b'))).toBe(false);

  await expect(backUp()).rejects.toThrow(lostLunchB);
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
  // Correcting the record in the app is enough; the next backup is complete again.
  const [seen] = server.tables.transactions.filter((row) => row.id === 'b') as unknown as Parameters<typeof deleteTransactionWithReceipt>[0][];
  await deleteTransactionWithReceipt(seen, user);
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 1 });
  expect(linkOf('a')).toBe(`${user}/a.jpg`);
});

test('a lost photo is put back from an earlier backup, in the same place', async () => {
  await backUp();
  server.files.delete(receipt('b'));
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 2 });
  expect(await server.files.get(receipt('b'))!.text()).toBe('photo of b');
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
});

test('a damaged copy is skipped for an older good one', async () => {
  await backUp();
  await backUp();
  const [newest] = completed();
  for (const key of server.files.keys()) if (key.includes(`/assets/${newest.id}/`)) server.files.set(key, photo('damaged'));
  server.files.delete(receipt('b'));
  await expect(repairMissingAttachments(user)).resolves.toEqual([]);
  expect(await server.files.get(receipt('b'))!.text()).toBe('photo of b');
});

test('category pictures and report PDFs are repaired the same way', async () => {
  server.tables.categories.push({ id: 1, user_id: user, name: 'Pets', icon_image_path: `${user}/pets.jpg` });
  server.tables.reports.push({ id: 1, user_id: user, period: 'December 2026', report_key: 'monthly', storage_path: `${user}/restored/december.pdf` });
  const picture = `category-icons/${user}/pets.jpg`;
  const pdf = `financial-reports/${user}/restored/december.pdf`;
  server.files.set(picture, photo('pets'));
  server.files.set(pdf, new Blob(['december'], { type: 'application/pdf' }));
  await backUp();
  server.files.delete(picture);
  server.files.delete(pdf);
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 4 });
  expect(await server.files.get(picture)!.text()).toBe('pets');
  expect(await server.files.get(pdf)!.text()).toBe('december');

  // With no copy left the backup waits, and every link and report key stays. The PDF comes first,
  // because letting go of the picture would not be enough.
  completed().forEach((row) => { row.status = 'failed'; });
  server.files.delete(picture);
  server.files.delete(pdf);
  await expect(backUp()).rejects.toThrow('This backup needs the PDF of the report "December 2026". The file is gone and none of your backups holds a copy. The report and its link are kept. Please contact the FinCoach administrator. 1 more file needs attention too.');
  expect(server.tables.categories[0]).toMatchObject({ name: 'Pets', icon_image_path: `${user}/pets.jpg` });
  expect(server.tables.reports[0]).toMatchObject({ storage_path: `${user}/restored/december.pdf`, report_key: 'monthly' });
});

test('a coach report the server locks is left alone, and the backup is not tried again', async () => {
  server.tables.reports.push({ id: 1, user_id: user, title: 'October spending', report_key: 'coach:1', storage_path: `${user}/coach/1.pdf` });
  const newBackup = vi.spyOn(server, 'rpc');
  await expect(backUp()).rejects.toThrow('This backup needs the PDF of the report "October spending". The file is gone and none of your backups holds a copy. The report and its link are kept.');
  expect(server.tables.reports[0].storage_path).toBe(`${user}/coach/1.pdf`);
  expect(newBackup.mock.calls.filter(([name, args]) => name === 'financial_backup_snapshot_v2' && args.backup_record_id)).toHaveLength(1);
});

test.each([
  ['no internet', offline, 'FinCoach could not read the receipt photo of "Lunch b" (2026-10-05). Check your connection and try again.', 'unreachable'],
  ['an expired login', expiredLogin, 'The server did not allow FinCoach to read the receipt photo of "Lunch b" (2026-10-05). Sign out and in again, then try again.', 'denied'],
])('%s never looks like a missing photo', async (_name, error, message, reason) => {
  server.fail.download = (key) => key === receipt('b') ? error : null;
  await expect(backUp()).rejects.toThrow(message);
  server.files.delete(receipt('b'));
  await expect(repairMissingAttachments(user)).resolves.toMatchObject([{ recordId: 'b', reason }]);
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
});

test('losing the connection during the repair changes nothing and says so', async () => {
  server.files.delete(receipt('b'));
  server.fail.list = () => offline;
  await expect(backUp()).rejects.toThrow('It could not be checked. Check your connection and try again.');
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
});

test('an earlier backup that cannot be reached stops the repair, because it may hold the photo', async () => {
  await backUp();
  server.files.delete(receipt('b'));
  server.fail.download = (key) => key.endsWith('.json') ? offline : null;
  await expect(repairMissingAttachments(user)).resolves.toMatchObject([{ recordId: 'b', reason: 'unreachable' }]);
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
});

test('a photo that can still be read is kept even when the folder list leaves it out', async () => {
  server.bucket = ((bucket) => (name: string) => ({ ...bucket(name), list: async () => ({ data: [], error: null }) }))(server.bucket);
  await expect(repairMissingAttachments(user)).resolves.toEqual([]);
  expect([linkOf('a'), linkOf('b')]).toEqual([`${user}/a.jpg`, `${user}/b.jpg`]);
});

test('folders with more than one page of photos are read to the end', async () => {
  for (let i = 0; i < 230; i += 1) addReceipt(`extra-${i}`);
  server.files.delete(receipt('extra-229'));
  await expect(repairMissingAttachments(user)).resolves.toEqual([
    { bucket: 'receipts', path: `${user}/extra-229.jpg`, recordId: 'extra-229', record: 'the receipt photo of "Lunch extra-229" (2026-10-05)', version: { updated_at: '2026-10-05T09:00:00Z' }, reason: 'lost', gone: true },
  ]);
  expect(server.tables.transactions.every((row) => row.receipt_image_path)).toBe(true);
});

test('a receipt deleted while the backup is copying only costs a second try', async () => {
  const { bucket } = server;
  let deleted = false;
  server.bucket = (name) => ({ ...bucket(name), download: async (path: string) => {
    if (name === 'receipts' && path === `${user}/a.jpg` && !deleted) {
      deleted = true;
      await deleteTransaction('b', user);
      await deleteReceiptImage(`${user}/b.jpg`);
    }
    return bucket(name).download(path);
  } });
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 1 });
  expect(server.tables.transactions.map((row) => row.id)).toEqual(['a']);
});

test('automatic backup puts a missing photo back too, but never unlinks one without a copy', async () => {
  const first = await backUp();
  server.files.delete(receipt('b'));
  await expect(runEligibleAutomaticBackup(user)).resolves.toMatchObject({ backup_type: 'automatic', status: 'completed', attachment_count: 2 });

  completed().forEach((row) => { row.completed_at = '2026-01-01T00:00:00Z'; });
  for (const key of [...server.files.keys()]) if (key.includes('/assets/')) server.files.delete(key);
  server.files.delete(receipt('b'));
  await expect(runEligibleAutomaticBackup(user)).rejects.toThrow(lostLunchB);
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
  expect(completed().map((row) => row.id)).toContain(first.id);
});

/** The same steps as the restore screen for a new-format backup. */
async function restoreBackup(id: unknown) {
  const record = server.tables.backups.find((row) => row.id === id) as unknown as BackupRecord;
  const document = await downloadAndValidateBackup(record, user) as FinancialBackupDocumentV2;
  const before = await fetchBackupSourceData(user);
  await restoreFinancialBackup(record.id, document, undefined, before);
  await removeReplacedPhotos(user, before, document);
}
const storedIn = (bucket: string) => [...server.files.keys()].filter((key) => key.startsWith(`${bucket}/`));
const everyLinkWorks = () => attachmentReferences({ ...empty, transactions: server.tables.transactions,
  customCategories: server.tables.categories, reports: server.tables.reports } as unknown as BackupSourceData)
  .every((ref) => server.files.has(`${ref.bucket}/${ref.path}`));

test('a restore removes the photos it replaced, but keeps one that has no other copy', async () => {
  const { id } = await backUp();
  addReceipt('c'); // Added after the backup, so this photo exists nowhere else.
  await restoreBackup(id);
  expect(server.files.has(receipt('a'))).toBe(false);
  expect(server.files.has(receipt('b'))).toBe(false);
  expect(server.files.has(receipt('c'))).toBe(true);
  expect(server.tables.transactions).toHaveLength(2);
  expect(everyLinkWorks()).toBe(true);
  expect(storedIn('financial-backups').filter((key) => key.includes('/assets/'))).toHaveLength(2);
});

test('restoring again leaves only the photos in use, and backups keep working', async () => {
  const { id } = await backUp();
  await restoreBackup(id);
  await restoreBackup(id);
  await restoreBackup(id);
  expect(storedIn('receipts')).toHaveLength(2);
  expect(everyLinkWorks()).toBe(true);
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 2 });
});

test('nothing is removed while an old-format backup still links to the original photos', async () => {
  const { id } = await backUp();
  server.tables.backups.push({ id: 'old', user_id: user, status: 'completed', schema_version: 1, storage_path: 'old.json' });
  await restoreBackup(id);
  expect(server.files.has(receipt('a'))).toBe(true);
  expect(server.files.has(receipt('b'))).toBe(true);
});

test('a photo that is not the same as the copy in the backup is kept', async () => {
  const { id } = await backUp();
  server.files.set(receipt('a'), photo('a different photo'));
  await restoreBackup(id);
  expect(server.files.has(receipt('a'))).toBe(true);
  expect(server.files.has(receipt('b'))).toBe(false);
});

test('a photo a record still uses is kept', async () => {
  const { id } = await backUp();
  const document = await downloadAndValidateBackup(server.tables.backups.find((row) => row.id === id) as unknown as BackupRecord, user) as FinancialBackupDocumentV2;
  await removeReplacedPhotos(user, await fetchBackupSourceData(user), document);
  expect(storedIn('receipts')).toHaveLength(2);
});

test('category pictures are tidied up too, but report PDFs never are', async () => {
  server.tables.categories.push({ id: 1, user_id: user, name: 'Pets', icon_image_path: `${user}/pets.jpg` });
  server.tables.reports.push({ id: 1, user_id: user, report_key: 'monthly', storage_path: `${user}/december.pdf` });
  server.files.set(`category-icons/${user}/pets.jpg`, photo('pets'));
  server.files.set(`financial-reports/${user}/december.pdf`, new Blob(['december'], { type: 'application/pdf' }));
  const { id } = await backUp();
  await restoreBackup(id);
  expect(server.files.has(`category-icons/${user}/pets.jpg`)).toBe(false);
  expect(server.files.has(`financial-reports/${user}/december.pdf`)).toBe(true);
  expect(everyLinkWorks()).toBe(true);
});

test('losing the connection while tidying up removes nothing', async () => {
  const { id } = await backUp();
  server.fail.list = () => offline;
  await expect(restoreBackup(id)).rejects.toBe(offline);
  expect(server.files.has(receipt('a'))).toBe(true);
  expect(server.files.has(receipt('b'))).toBe(true);
  expect(everyLinkWorks()).toBe(true);
});

test('more than one batch of photos is tidied up', async () => {
  for (let i = 0; i < 130; i += 1) addReceipt(`extra-${i}`);
  const { id } = await backUp();
  await restoreBackup(id);
  expect(storedIn('receipts')).toHaveLength(132);
  expect(everyLinkWorks()).toBe(true);
});

// ---- Safe outcomes for the review of 2026-12-28. The names give its check numbers. ----

const manifestOf = async (id: unknown) => (await downloadAndValidateBackup(
  server.tables.backups.find((row) => row.id === id) as unknown as BackupRecord, user) as FinancialBackupDocumentV2).attachments;

test('B01 a photo that a restore made is put back from the backup it came from', async () => {
  const { id } = await backUp();
  await restoreBackup(id);
  const path = String(linkOf('a'));
  expect(path).toContain(`/restored/${id}/`);
  server.files.delete(`receipts/${path}`);
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 2 });
  expect(linkOf('a')).toBe(path);
  expect(await server.files.get(`receipts/${path}`)!.text()).toBe('photo of a');
});

test.each([
  ['another checksum', (path: string) => path.replace(/-[a-f0-9]{64}\./, `-${'0'.repeat(64)}.`)],
  ['another owner', (path: string) => path.replace(user, 'user-2')],
])('B01 a restored file name with %s is not trusted', async (_name, change) => {
  const { id } = await backUp();
  await restoreBackup(id);
  const row = server.tables.transactions.find((item) => item.id === 'a')!;
  server.files.delete(`receipts/${row.receipt_image_path}`);
  row.receipt_image_path = change(String(row.receipt_image_path));
  const link = row.receipt_image_path;
  await expect(repairMissingAttachments(user)).resolves.toMatchObject([{ reason: 'lost' }]);
  expect(row.receipt_image_path).toBe(link);
  expect(server.files.has(`receipts/${link}`)).toBe(false);
});

test('B01 a saved copy whose bytes changed is never put back', async () => {
  const { id } = await backUp();
  const [copy] = await manifestOf(id);
  await restoreBackup(id);
  server.files.delete(`receipts/${linkOf('a')}`);
  server.files.set(`financial-backups/${copy.backupPath}`, photo('changed!!!'));
  await expect(backUp()).rejects.toThrow('The file is gone and its saved copy is damaged. Open that transaction and scan its receipt again.');
  expect(server.files.has(`receipts/${linkOf('a')}`)).toBe(false);
});

test('B03 a backup that could not be read is not taken as proof that no copy is left', async () => {
  const first = await backUp();
  const key = `financial-backups/${first.storage_path}`;
  const good = server.files.get(key)!;
  server.files.delete(receipt('a'));
  server.files.set(key, { text: async () => { throw new Error('temporary FileReader error'); } } as unknown as Blob);
  await expect(backUp()).rejects.toThrow('A backup that may hold a copy could not be read just now. Please try again later.');
  expect(linkOf('a')).toBe(`${user}/a.jpg`);
  server.files.set(key, good);
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 2 });
});

test('a receipt replaced during the repair is left as the user made it', async () => {
  server.files.delete(receipt('b'));
  const { bucket } = server;
  server.bucket = (name) => ({ ...bucket(name), list: async (folder: string, page: { limit: number; offset: number }) => {
    const reply = await bucket(name).list(folder, page);
    if (name === 'receipts') {
      server.files.set(receipt('b2'), photo('new photo of b'));
      server.tables.transactions.find((row) => row.id === 'b')!.receipt_image_path = `${user}/b2.jpg`;
    }
    return reply;
  } });
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 2 });
  expect(linkOf('b')).toBe(`${user}/b2.jpg`);
});

test('B06 a coach PDF that only an administrator can put back keeps its key, link and saved copy', async () => {
  const path = `${user}/coach/1.pdf`;
  server.tables.reports.push({ id: 1, user_id: user, title: 'October spending', report_key: 'coach:1', storage_path: path });
  server.files.set(`financial-reports/${path}`, new Blob(['october'], { type: 'application/pdf' }));
  const first = await backUp();
  server.files.delete(`financial-reports/${path}`);
  await expect(backUp()).rejects.toThrow('This backup needs the PDF of the report "October spending". A saved copy was found, but only the FinCoach administrator can put a protected coach report back.');
  expect(server.tables.reports[0]).toMatchObject({ report_key: 'coach:1', storage_path: path });
  expect(completed().map((row) => row.id)).toEqual([first.id]);
});

async function backUpWithReport() {
  server.tables.reports.push({ id: 1, user_id: user, period: 'December 2026', report_key: 'monthly', storage_path: `${user}/december.pdf` });
  server.files.set(`financial-reports/${user}/december.pdf`, new Blob(['december'], { type: 'application/pdf' }));
  return (await backUp()).id;
}

test('B07 restoring the same backup again does not pile up report PDFs', async () => {
  const id = await backUpWithReport();
  for (let i = 0; i < 3; i += 1) await restoreBackup(id);
  // The original, which older coach messages may still open, and one restored copy.
  expect(storedIn('financial-reports')).toHaveLength(2);
  expect(everyLinkWorks()).toBe(true);
});

test('B07 a changed PDF is not used again, and a failed restore never removes a PDF in use', async () => {
  const id = await backUpWithReport();
  await restoreBackup(id);
  const inUse = `financial-reports/${server.tables.reports[0].storage_path}`;

  const { rpc } = server;
  server.rpc = async (name, args) => name === 'restore_financial_backup_v2' ? { data: null, error: { code: '40P01', message: 'deadlock detected' } } : rpc(name, args);
  await expect(restoreBackup(id)).rejects.toMatchObject({ message: 'deadlock detected' });
  expect(server.files.has(inUse)).toBe(true);
  expect(storedIn('financial-reports')).toHaveLength(2);
  expect(storedIn('receipts')).toHaveLength(2);
  expect(everyLinkWorks()).toBe(true);

  server.rpc = rpc;
  server.files.set(inUse, new Blob(['tampered'], { type: 'application/pdf' }));
  await restoreBackup(id);
  expect(`financial-reports/${server.tables.reports[0].storage_path}`).not.toBe(inUse);
  expect(await server.files.get(`financial-reports/${server.tables.reports[0].storage_path}`)!.text()).toBe('december');
});

const lateId = '00000000-0000-4000-8000-000000000027';
const lateRow = { id: lateId, user_id: user, category_id: 1, category: { type: 'expense' }, amount: 27, transaction_date: '2026-10-05', description: 'Late RM27',
  receipt_image_path: null, created_at: '2026-10-05T09:00:12Z', updated_at: '2026-10-05T09:00:12Z' };
/** The user added RM27, deleted it, and a slow copy of the first request then added it again. */
async function lateCopyArrives(change: Row = {}) {
  await settleSaves(user, []);
  await saveSent(user, lateId);
  await saveDeleted(user, lateId, '2026-10-05T09:00:00Z');
  await saveAnswered(user, lateId);
  server.tables.transactions.push({ ...lateRow, ...change });
}
const savedIds = async (record: { id: string }) => (await downloadAndValidateBackup(
  server.tables.backups.find((row) => row.id === record.id) as unknown as BackupRecord, user)).data.transactions.map((row) => row.id);

test('B08 a deleted transaction that came back is removed before it can enter a backup', async () => {
  await lateCopyArrives();
  // A real second purchase of the same amount on the same day stays.
  server.tables.transactions.push({ ...lateRow, id: 'genuine', description: 'Second RM27' });
  expect((await savedIds(await backUp())).sort()).toEqual(['a', 'b', 'genuine']);
  expect(server.tables.transactions.map((row) => row.id)).not.toContain(lateId);
  expect(server.tables.backups).toHaveLength(1);
});

test('B08 a late copy that somebody edited on another phone is wanted and saved', async () => {
  await lateCopyArrives({ updated_at: '2026-10-06T10:00:00Z', amount: 30 });
  expect(await savedIds(await backUp())).toContain(lateId);
});

test('B08 the backup waits when the late copy cannot be removed', async () => {
  await lateCopyArrives();
  const { from } = server;
  server.from = (table) => {
    const query = from(table);
    if (table !== 'transactions') return query;
    return { ...query, delete: () => { throw new Error('offline'); } } as typeof query;
  };
  // Every chained call returns the original query, so only a deletion of transactions fails.
  await expect(backUp()).rejects.toThrow('A transaction you deleted is still being removed. Your earlier backups were not changed.');
  expect(server.tables.backups).toHaveLength(0);
  expect(storedIn('financial-backups')).toHaveLength(0);
});

const longAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
const cutoff = () => longAgo(0.25);
const unfinished = (id: string, change: Row = {}) => {
  const row = { id, user_id: user, backup_type: 'manual', status: 'processing', storage_path: `${user}/manual/${id}.json`, created_at: longAgo(30), cleanup_warning: null, ...change };
  server.tables.backups.push(row);
  server.files.set(`financial-backups/${row.storage_path}`, photo('backup file'));
  return row;
};

test('B10 a backup that completes after cleanup listed it is kept', async () => {
  const row = unfinished('slow');
  const { from } = server;
  server.from = (table) => {
    const query = from(table);
    if (table !== 'backups') return query;
    return { ...query, update: (values: Row) => {
      // The other phone's completion is committed just before the cleanup's own update.
      Object.assign(row, { status: 'completed' });
      return query.update(values);
    } } as typeof query;
  };
  const begin = vi.spyOn(server, 'rpc');
  await reconcileStaleRecords(user, cutoff());
  expect(row).toMatchObject({ status: 'completed', cleanup_warning: null });
  expect(server.files.has(`financial-backups/${row.storage_path}`)).toBe(true);
  expect(begin).not.toHaveBeenCalled();
});

test('B10 when cleanup marks the backup first, a late completion cannot bring it back', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { rpc } = server;
  server.rpc = async (name, args) => {
    if (name === 'complete_financial_backup_v2') await held;
    return rpc(name, args);
  };
  const running = backUp();
  running.catch(() => undefined);
  await vi.waitFor(() => expect(storedIn('financial-backups').some((key) => key.includes('/manual/'))).toBe(true));
  // Another phone does not know that this one is still working, and its clock is far ahead.
  const [row] = server.tables.backups;
  Object.assign(row, { status: 'failed', cleanup_warning: 'Deletion pending' });
  release();
  await expect(running).rejects.toMatchObject({ message: 'Processing backup not found.' });
  // The phone that was still uploading also clears its own files, so nothing is left over.
  expect(server.tables.backups).toHaveLength(0);
  expect(storedIn('financial-backups')).toHaveLength(0);
});

test('a backup still running on this phone is never cleaned up, however old it is', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { rpc } = server;
  server.rpc = async (name, args) => {
    if (name === 'complete_financial_backup_v2') await held;
    return rpc(name, args);
  };
  const running = backUp();
  await vi.waitFor(() => expect(server.tables.backups[0]?.status).toBe('processing'));
  server.tables.backups[0].created_at = longAgo(72);
  await reconcileStaleRecords(user, cutoff());
  expect(server.tables.backups[0].status).toBe('processing');
  release();
  await expect(running).resolves.toMatchObject({ status: 'completed' });
});

test('cleanup leaves a possibly running backup of another phone for a day, and removes failed ones', async () => {
  unfinished('running-elsewhere', { created_at: longAgo(1) });
  unfinished('abandoned');
  unfinished('failed', { status: 'failed', created_at: longAgo(1) });
  await reconcileStaleRecords(user, cutoff());
  expect(server.tables.backups.map((row) => row.id)).toEqual(['running-elsewhere']);
  expect(storedIn('financial-backups')).toEqual([`financial-backups/${user}/manual/running-elsewhere.json`]);
});

test('when the reply to the mark is lost, no file is touched until the next cleanup', async () => {
  const row = unfinished('abandoned');
  const { from } = server;
  const lost = { message: 'Network request failed', code: '' };
  server.from = (table) => {
    const query = from(table);
    if (table !== 'backups') return query;
    return { ...query, update: (values: Row) => {
      const update = query.update(values);
      const apply = update.then;
      update.then = (resolve) => apply(() => resolve({ data: null, error: lost }));
      return update;
    } } as typeof query;
  };
  await expect(reconcileStaleRecords(user, cutoff())).rejects.toBe(lost);
  expect(row).toMatchObject({ status: 'failed', cleanup_warning: 'Deletion pending' });
  expect(server.files.has(`financial-backups/${row.storage_path}`)).toBe(true);

  server.from = from;
  await reconcileStaleRecords(user, cutoff());
  expect(server.tables.backups).toHaveLength(0);
  expect(storedIn('financial-backups')).toHaveLength(0);
});

test('a deletion that was interrupted after the mark is finished later', async () => {
  const { id } = await backUp();
  const record = server.tables.backups[0] as unknown as BackupRecord;
  server.fail.list = () => offline;
  await expect(deleteBackup(record)).rejects.toBe(offline);
  expect(server.tables.backups[0]).toMatchObject({ id, status: 'failed', cleanup_warning: 'Deletion pending' });
  server.fail.list = undefined;
  server.tables.backups[0].created_at = longAgo(1);
  await reconcileStaleRecords(user, cutoff());
  expect(server.tables.backups).toHaveLength(0);
  expect(storedIn('financial-backups')).toHaveLength(0);
});

test('B09 a restore cannot run while this phone is still making a backup', async () => {
  const first = await backUp();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { rpc } = server;
  server.rpc = async (name, args) => {
    if (name === 'complete_financial_backup_v2') await held;
    return rpc(name, args);
  };
  const running = backUp();
  const restore = vi.fn();
  await expect(runBackupJob(user, restore)).rejects.toThrow(BackupBusyError);
  await expect(backUp()).rejects.toThrow('Another backup, restore or deletion is still running on this phone.');
  expect(restore).not.toHaveBeenCalled();
  release();
  await running;
  // Refused, not queued, and free again afterwards. Another account was never held up.
  await expect(runBackupJob(user, async () => 'restored')).resolves.toBe('restored');
  expect(completed().map((row) => row.id)).toContain(first.id);
});

// ---- Exports that need more than one request. ----

const exported = { format: 'csv' as const, contents: ['transaction' as const], startDate: '2026-10-01', endDate: '2026-10-31' };
const purchase = (id: string, change: Row = {}) => ({ id, description: `Purchase-${id}`, amount: 2, transaction_date: '2026-10-03', source: 'manual', category: { name: 'Food', type: 'expense' }, ...change });
/** Answers `pageSize` rows at a time. `rowsAt` gives the stored rows at the moment of each request. */
function pagedClient(rowsAt: (request: number) => Row[], pageSize: number) {
  let requests = 0;
  const query: Record<string, unknown> = { range: async (from: number) => {
    const rows = rowsAt(requests);
    requests += 1;
    return { data: rows.slice(from, from + pageSize), count: rows.length, error: null };
  } };
  for (const method of ['select', 'eq', 'gte', 'lte', 'order']) query[method] = () => query;
  return { client: { from: () => query } as unknown as ExportBackupDataClient, requests: () => requests };
}

test('B11 rows that never existed together are not exported', async () => {
  // The account changes from A+B to B+C between the first and the second page.
  const { client, requests } = pagedClient((request) => request === 0 ? [purchase('a'), purchase('b')] : [purchase('b'), purchase('c')], 1);
  const source = await fetchExportSourceData(user, exported, client);
  expect(source.transactions.map((row) => row.id)).toEqual(['b', 'c']);
  expect(requests()).toBe(6);
  for (const text of [buildExportCsv(source, exported), buildExportHtml(source, exported)]) {
    expect(text).not.toContain('Purchase-a');
    expect(text).toContain('Purchase-b');
    expect(text).toContain('Purchase-c');
  }
});

test.each([
  ['an amount', { amount: 9 }],
  ['a category name', { category: { name: 'Groceries', type: 'expense' } }],
])('B11 changing %s without changing any ID is noticed', async (_name, change) => {
  const { client } = pagedClient((request) => [purchase('a', request >= 1 ? change : {}), purchase('b', request >= 1 ? change : {})], 1);
  const source = await fetchExportSourceData(user, exported, client);
  expect(source.transactions).toEqual([purchase('a', change), purchase('b', change)]);
});

test('B11 an account that keeps changing gives a message instead of a file', async () => {
  const { client, requests } = pagedClient((request) => [purchase('a', { amount: request }), purchase('b')], 1);
  await expect(fetchExportSourceData(user, exported, client)).rejects.toThrow('Your records changed while they were being exported, so no file was made.');
  expect(requests()).toBe(6);
});

test('B12 a changed number of rows still stops the export', async () => {
  const { client } = pagedClient((request) => [purchase('a'), purchase('b'), ...(request ? [purchase('c')] : [])], 1);
  await expect(fetchExportSourceData(user, exported, client)).rejects.toThrow(/changed/);
});

test.each([[40, 1], [501, 4], [1201, 6]])('an unchanged account with %i transactions takes %i requests', async (count, expected) => {
  const rows = Array.from({ length: count }, (_, i) => purchase(String(i)));
  const { client, requests } = pagedClient(() => rows, 500);
  const source = await fetchExportSourceData(user, exported, client);
  expect(requests()).toBe(expected);
  expect(source.transactions).toEqual(rows);
  expect(buildExportCsv(source, exported).match(/Purchase-/g)).toHaveLength(count);
  expect(buildExportHtml(source, exported).match(/Purchase-/g)).toHaveLength(count);
});

// ---- Second review of 2026-12-28: four recovery problems. ----

const recordOf = (id: unknown) => server.tables.backups.find((row) => row.id === id) as unknown as BackupRecord;
const notAllowed = { statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy' };

test('R1 a restored photo is found in another backup when the backup it came from is gone', async () => {
  const first = await backUp();
  const other = await backUp();
  await restoreBackup(first.id);
  await deleteBackup(recordOf(first.id));
  const path = String(linkOf('a'));
  server.files.delete(`receipts/${path}`);
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 2 });
  expect(linkOf('a')).toBe(path);
  expect(await server.files.get(`receipts/${path}`)!.text()).toBe('photo of a');
  expect(completed().map((row) => row.id)).toContain(other.id);
});

test('R2 a restored photo is found although the list of files of its only backup is gone', async () => {
  const { id, storage_path } = await backUp();
  await restoreBackup(id);
  const path = String(linkOf('a'));
  server.files.delete(`receipts/${path}`);
  server.files.delete(`financial-backups/${storage_path}`);
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 2 });
  expect(await server.files.get(`receipts/${path}`)!.text()).toBe('photo of a');
});

test('R2 a copy that cannot be matched without the list of files is not reported as lost', async () => {
  const { storage_path } = await backUp();
  server.files.delete(receipt('a'));
  server.files.delete(`financial-backups/${storage_path}`);
  await expect(repairMissingAttachments(user)).resolves.toMatchObject([{ reason: 'unlisted' }]);
  await expect(backUp()).rejects.toThrow('A backup may still hold a copy, but its list of files is missing or damaged');
});

test('R3 a damaged saved copy is reported as damaged', async () => {
  const { id } = await backUp();
  const [copy] = await manifestOf(id);
  server.files.delete(receipt('a'));
  server.files.set(`financial-backups/${copy.backupPath}`, photo('damaged'));
  await expect(repairMissingAttachments(user)).resolves.toMatchObject([{ reason: 'damaged' }]);
  await expect(backUp()).rejects.toThrow('The file is gone and its saved copy is damaged.');
});

test('R4 a refused receipt recovery says nothing about coach reports', async () => {
  await backUp();
  server.files.delete(receipt('a'));
  server.fail.upload = (key) => key.startsWith('receipts/') ? notAllowed : null;
  const message = await backUp().then(() => '', (error: Error) => error.message);
  expect(message).toContain('the receipt photo of "Lunch a" (2026-10-05). A saved copy was found, but the server did not allow FinCoach to put it back.');
  expect(message).not.toMatch(/coach report|administrator/);
});

test('a copy that an earlier restore left behind is used when no backup holds a good one', async () => {
  const first = await backUpWithReport();
  const later = (await backUp()).id;
  await restoreBackup(first);
  const earlier = String(server.tables.reports[0].storage_path);
  await restoreBackup(later);
  const path = String(server.tables.reports[0].storage_path);
  expect(path).not.toBe(earlier);
  server.files.delete(`financial-reports/${path}`);
  for (const key of [...server.files.keys()]) if (key.includes('/assets/')) server.files.set(key, photo('damaged'));
  await expect(repairMissingAttachments(user)).resolves.toEqual([]);
  expect(await server.files.get(`financial-reports/${path}`)!.text()).toBe('december');
  expect(server.files.has(`financial-reports/${earlier}`)).toBe(true);
});

test('a backup whose text was changed cannot say which copy belongs to a record', async () => {
  const { storage_path } = await backUp();
  server.files.set(`financial-backups/${storage_path}`, new Blob(['{"changed":true}']));
  server.files.delete(receipt('a'));
  await expect(repairMissingAttachments(user)).resolves.toMatchObject([{ recordId: 'a', reason: 'unlisted' }]);
  expect(server.files.has(receipt('a'))).toBe(false);
});

test('files are only called lost when no backup is left that could hold them', async () => {
  const { id, storage_path } = await backUp();
  server.files.delete(receipt('a'));
  server.files.delete(`financial-backups/${storage_path}`);
  expect((await repairMissingAttachments(user)).map((file) => file.reason)).toEqual(['unlisted']);
  // The copies of that backup are gone as well, so nothing can hold the photo any more.
  for (const key of [...server.files.keys()]) if (key.includes(`/assets/${id}/`)) server.files.delete(key);
  expect((await repairMissingAttachments(user)).map((file) => file.reason)).toEqual(['lost']);
});

test('every record gets its own cause and its own way out', async () => {
  server.tables.categories.push({ id: 7, user_id: user, name: 'Pets', icon: null, icon_image_path: `${user}/pets.jpg` });
  server.tables.reports.push({ id: 1, user_id: user, title: 'October', report_key: 'coach:1', storage_path: `${user}/coach/1.pdf` });
  const files = await repairMissingAttachments(user);
  expect(files.map(({ record, reason }) => [record, reason])).toEqual([['the PDF of the report "October"', 'lost'], ['the picture of the category "Pets"', 'lost']]);
  expect(files.map(canUnlink)).toEqual([false, true]);
  const message = await backUp().then(() => '', (error: Error) => error.message);
  expect(message).toContain('1 more file needs attention too.');
  // Money records are never the price of a lost photo.
  expect(message).not.toMatch(/delete/i);
});

async function loseReceiptB() {
  server.files.delete(receipt('b'));
  Object.assign(server.tables.transactions.find((row) => row.id === 'b')!, { receipt_items: [{ description: 'Nasi lemak', amount: 12.5 }] });
  const [file] = await repairMissingAttachments(user);
  expect(canUnlink(file)).toBe(true);
  return file;
}
const recordB = () => server.tables.transactions.find((row) => row.id === 'b')!;

test('a confirmed removal changes only the link of that one record, and the backup is complete again', async () => {
  const file = await loseReceiptB();
  const before = structuredClone(recordB());
  const others = structuredClone(server.tables.transactions.filter((row) => row.id !== 'b'));
  await expect(unlinkLostFile(user, file)).resolves.toBe(true);
  expect(recordB()).toEqual({ ...before, receipt_image_path: null, updated_at: expect.any(String) });
  expect(recordB().updated_at).not.toBe(before.updated_at);
  expect(server.tables.transactions.filter((row) => row.id !== 'b')).toEqual(others);
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 1 });
});

test('a category keeps everything but its lost picture', async () => {
  server.tables.categories.push({ id: 7, user_id: user, name: 'Pets', icon: 'pets', color: '#123456', icon_image_path: `${user}/pets.jpg` });
  const [file] = await repairMissingAttachments(user);
  await expect(unlinkLostFile(user, file)).resolves.toBe(true);
  expect(server.tables.categories).toEqual([{ id: 7, user_id: user, name: 'Pets', icon: 'pets', color: '#123456', icon_image_path: null }]);
});

test('two transactions with the same lost photo are confirmed one by one', async () => {
  server.tables.transactions.push({ ...recordB(), id: 'b2', description: 'Lunch b again' });
  server.files.delete(receipt('b'));
  const files = await repairMissingAttachments(user);
  expect(files.map((file) => file.recordId)).toEqual(['b', 'b2']);
  await unlinkLostFile(user, files[0]);
  expect([linkOf('b'), linkOf('b2')]).toEqual([null, `${user}/b.jpg`]);
});

test.each([
  ['a new photo was scanned', () => { recordB().receipt_image_path = `${user}/new.jpg`; }, () => expect(linkOf('b')).toBe(`${user}/new.jpg`)],
  ['the photo was put back', () => { server.files.set(receipt('b'), photo('photo of b')); }, () => expect(linkOf('b')).toBe(`${user}/b.jpg`)],
  ['the transaction was deleted', () => { server.tables.transactions = server.tables.transactions.filter((row) => row.id !== 'b'); }, () => expect(server.tables.transactions.map((row) => row.id)).toEqual(['a'])],
  ['the record belongs to somebody else', () => { recordB().user_id = 'user-2'; }, () => expect(linkOf('b')).toBe(`${user}/b.jpg`)],
])('nothing is removed when %s while the question was open', async (_name, change, expectKept) => {
  const file = await loseReceiptB();
  change();
  await expect(unlinkLostFile(user, file)).resolves.toBe(false);
  expectKept();
});

test('nothing is removed when the last check fails, and the next try works', async () => {
  const file = await loseReceiptB();
  server.fail.list = () => offline;
  await expect(unlinkLostFile(user, file)).rejects.toThrow('FinCoach could not read the receipt photo of "Lunch b" (2026-10-05). Check your connection and try again.');
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
  server.fail.list = undefined;
  await expect(unlinkLostFile(user, file)).resolves.toBe(true);
});

test.each(['damaged', 'unlisted', 'unproven', 'unreadable', 'refused', 'denied', 'unreachable'] as const)('a file that is %s cannot be unlinked', async (reason) => {
  const file = await loseReceiptB();
  await expect(unlinkLostFile(user, { ...file, reason })).rejects.toThrow('This link cannot be removed.');
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
});

test('a report PDF and a file outside the own folder cannot be unlinked', async () => {
  const file = await loseReceiptB();
  await expect(unlinkLostFile(user, { ...file, bucket: 'financial-reports' })).rejects.toThrow('cannot be removed');
  await expect(unlinkLostFile('user-2', file)).rejects.toThrow('cannot be removed');
});

test('a blocked automatic backup is remembered until a backup works', async () => {
  const file = await loseReceiptB();
  // A lost connection solves itself, so it does not ask for the user.
  server.fail.list = () => offline;
  await expect(runEligibleAutomaticBackup(user)).rejects.toThrow('It could not be checked.');
  await expect(readBlockedBackup(user)).resolves.toBeNull();
  server.fail.list = undefined;
  vi.setSystemTime(Date.now() + 7 * 60 * 60 * 1000);
  await expect(runEligibleAutomaticBackup(user)).rejects.toThrow(lostLunchB);
  await expect(readBlockedBackup(user)).resolves.toEqual({ record: file.record, reason: 'lost', gone: true, more: 0 });
  expect(linkOf('b')).toBe(`${user}/b.jpg`);

  await unlinkLostFile(user, file);
  await backUp();
  await expect(readBlockedBackup(user)).resolves.toBeNull();
  // The automatic backup does not have to wait out its six hours after that.
  await expect(runEligibleAutomaticBackup(user)).resolves.toMatchObject({ backup_type: 'automatic', status: 'completed' });
  vi.useRealTimers();
});

test('a photo that a backup may hold under another name is not called lost', async () => {
  const first = await backUp();
  await restoreBackup(first.id);
  await backUp();
  await deleteBackup(recordOf(first.id));
  // An old-format backup brought the first name back, and that file is gone.
  recordB().receipt_image_path = `${user}/b.jpg`;
  await expect(repairMissingAttachments(user)).resolves.toMatchObject([{ recordId: 'b', reason: 'unproven' }]);
  await expect(backUp()).rejects.toThrow('A backup holds a file for the same record, but FinCoach cannot prove that it is the same one. Open that transaction and scan its receipt again.');
});

test('an earlier photo of the same transaction does not count as a copy of the new one', async () => {
  await backUp();
  recordB().receipt_image_path = `${user}/second-scan.jpg`;
  await expect(repairMissingAttachments(user)).resolves.toMatchObject([{ recordId: 'b', reason: 'lost' }]);
});

// ---- Third review of 2026-12-28: three workflow problems. ----

test('T1 a valid backup that appears during the question is used, and the link stays', async () => {
  const { id } = await backUp();
  Object.assign(recordOf(id), { status: 'pending' });
  const file = await loseReceiptB();
  Object.assign(recordOf(id), { status: 'completed' });
  await expect(removeLostPhotoLinks(user, [file])).resolves.toEqual({ removed: 0, unknown: 0 });
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
  expect(await server.files.get(receipt('b'))!.text()).toBe('photo of b');
});

test('T1 a backup that may hold a copy, but cannot prove it, also stops the removal', async () => {
  const { id, storage_path } = await backUp();
  Object.assign(recordOf(id), { status: 'pending' });
  const file = await loseReceiptB();
  Object.assign(recordOf(id), { status: 'completed' });
  server.files.delete(`financial-backups/${storage_path}`);
  await expect(removeLostPhotoLinks(user, [file])).resolves.toEqual({ removed: 0, unknown: 0 });
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
});

test('T1 a transaction edited during the question is asked about again', async () => {
  const file = await loseReceiptB();
  Object.assign(recordB(), { amount: 99, updated_at: '2026-10-09T10:00:00Z' });
  await expect(removeLostPhotoLinks(user, [file])).resolves.toEqual({ removed: 0, unknown: 0 });
  expect(recordB()).toMatchObject({ amount: 99, receipt_image_path: `${user}/b.jpg` });
  // The question now shows the edited record, and that one may be confirmed.
  await expect(removeLostPhotoLinks(user, await repairMissingAttachments(user))).resolves.toEqual({ removed: 1, unknown: 0 });
  expect(recordB()).toMatchObject({ amount: 99, receipt_image_path: null });
});

test('T1 the version is checked in the update itself, for transactions and for categories', async () => {
  server.tables.categories.push({ id: 7, user_id: user, name: 'Pets', icon: 'pets', icon_image_path: `${user}/pets.jpg` });
  await loseReceiptB();
  const files = await repairMissingAttachments(user);
  recordB().updated_at = '2026-10-09T10:00:00Z';
  server.tables.categories[0].name = 'Animals';
  for (const file of files) await expect(unlinkLostFile(user, file)).resolves.toBe(false);
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
  expect(server.tables.categories[0].icon_image_path).toBe(`${user}/pets.jpg`);
});

test('T1 nothing is removed when the last check cannot reach the backups', async () => {
  await backUp();
  completed().forEach((row) => { row.status = 'pending'; });
  const file = await loseReceiptB();
  server.tables.backups.forEach((row) => { row.status = 'completed'; });
  server.fail.download = (key) => key.endsWith('.json') ? offline : null;
  await expect(removeLostPhotoLinks(user, [file])).resolves.toEqual({ removed: 0, unknown: 0 });
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
});

test('T2 a lost PDF keeps every photo link, also when it is lost only after the question', async () => {
  const pdf = { id: 1, user_id: user, title: 'October', report_key: 'coach:1', storage_path: `${user}/coach/1.pdf` };
  const file = await loseReceiptB();
  server.tables.reports.push(pdf);
  await expect(removeLostPhotoLinks(user, [file])).resolves.toEqual({ removed: 0, unknown: 0 });
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
  expect(server.tables.reports).toEqual([pdf]);
  await expect(backUp()).rejects.toThrow('This backup needs the PDF of the report "October". The file is gone and none of your backups holds a copy. The report and its link are kept. Please contact the FinCoach administrator. 1 more file needs attention too.');
});

test('T2 a second photo that was not asked about stops the removal of the first', async () => {
  const file = await loseReceiptB();
  server.files.delete(receipt('a'));
  await expect(removeLostPhotoLinks(user, [file])).resolves.toEqual({ removed: 0, unknown: 0 });
  expect([linkOf('a'), linkOf('b')]).toEqual([`${user}/a.jpg`, `${user}/b.jpg`]);
  await expect(removeLostPhotoLinks(user, await repairMissingAttachments(user))).resolves.toEqual({ removed: 2, unknown: 0 });
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 0 });
});

const warning = async () => { const waiting = await readBlockedBackup(user); return waiting && explainWaiting(waiting); };
// Always later than in the test before, because the app waits six hours after a failure.
let clock = Date.now() + 24 * 60 * 60 * 1000;
async function automaticFails(change: () => void) {
  change();
  clock += 7 * 60 * 60 * 1000;
  vi.setSystemTime(clock);
  await expect(runEligibleAutomaticBackup(user)).rejects.toThrow();
}

test('T3 a refused check never calls an existing photo missing', async () => {
  await automaticFails(() => { server.files.delete(receipt('b')); server.fail.list = () => notAllowed; });
  expect(server.files.has(receipt('a'))).toBe(true);
  await expect(warning()).resolves.toBe('Automatic backup is waiting, because the server did not allow FinCoach to check the receipt photo of "Lunch a" (2026-10-05). Tap "Back up now" to see what you can do.');
});

test('T3 a photo that is refused while it is copied is not called missing either', async () => {
  await automaticFails(() => { server.fail.download = (key) => key === receipt('a') ? notAllowed : null; });
  await expect(warning()).resolves.toContain('because the server did not allow FinCoach to check the receipt photo of "Lunch a" (2026-10-05).');
});

test('T3 a photo that is gone keeps that fact when the backups may not be read', async () => {
  await backUp();
  await automaticFails(() => { server.files.delete(receipt('b')); server.fail.download = (key) => key.endsWith('.json') ? notAllowed : null; });
  await expect(warning()).resolves.toContain('because the receipt photo of "Lunch b" (2026-10-05) is gone and the server did not allow FinCoach to look for a copy.');
  await expect(backUp()).rejects.toThrow('The file is gone, and the server did not allow FinCoach to look for a copy. Sign out and in again, then try again.');
});

test('T3 every cause has its own warning', async () => {
  const { id, storage_path } = await backUp();
  const [, copy] = await manifestOf(id);
  const [json, saved] = [server.files.get(`financial-backups/${storage_path}`)!, server.files.get(`financial-backups/${copy.backupPath}`)!];
  await automaticFails(() => { server.files.delete(receipt('b')); server.files.set(`financial-backups/${copy.backupPath}`, photo('damaged')); });
  await expect(warning()).resolves.toContain('is gone and its saved copy is damaged.');
  await automaticFails(() => { server.files.set(`financial-backups/${copy.backupPath}`, saved); server.fail.upload = (key) => key.startsWith('receipts/') ? notAllowed : null; });
  await expect(warning()).resolves.toContain('because the server did not allow FinCoach to put back the receipt photo of "Lunch b"');
  await automaticFails(() => { server.files.delete(`financial-backups/${storage_path}`); });
  await expect(warning()).resolves.toContain('is gone and a backup that may hold a copy has lost its list of files.');
  // A lost connection solves itself. It neither adds a warning nor replaces the real one.
  await automaticFails(() => { server.fail.list = () => offline; });
  await expect(warning()).resolves.toContain('has lost its list of files.');
  server.fail = Object.assign(server.fail, { list: undefined, upload: undefined });
  server.files.set(`financial-backups/${storage_path}`, json);
  await backUp();
  await expect(warning()).resolves.toBeNull();
});

test('T3 a connection lost halfway reports only the photos that are not settled', async () => {
  addReceipt('c');
  await backUp();
  for (const id of ['a', 'b', 'c']) server.files.delete(receipt(id));
  server.fail.upload = (key) => key === receipt('b') ? offline : null;
  await expect(repairMissingAttachments(user)).resolves.toMatchObject([{ recordId: 'b', reason: 'unreachable', gone: true }, { recordId: 'c', reason: 'unreachable', gone: true }]);
  expect(server.files.has(receipt('a'))).toBe(true);
});

// ---- Last fix before the freeze: a removal that stops halfway. ----

const lostConnection = { message: 'TypeError: Network request failed', code: '' };
/** Breaks the nth link removal: 'before' it reaches the database, or 'after' the change was made. */
function breakRemoval(nth: number, moment: 'before' | 'after', { error = lostConnection as unknown, thrown = false, readable = true } = {}) {
  const { from } = server;
  let removals = 0;
  let broken = false;
  server.from = (table) => {
    const query = from(table);
    if (table !== 'transactions' && table !== 'categories') return query;
    return {
      ...query,
      update: (values: Row) => {
        removals += 1;
        const change = query.update(values);
        if (removals !== nth) return change;
        broken = true;
        const run = change.then;
        change.then = (resolve) => {
          if (moment === 'after') run(() => undefined);
          if (thrown) throw error;
          resolve({ data: null, error });
        };
        return change;
      },
      select: () => {
        if (broken && !readable) query.maybeSingle = async () => ({ data: null, error: lostConnection });
        return query;
      },
    } as typeof query;
  };
  return () => { server.from = from; };
}
async function loseBoth() {
  for (const id of ['a', 'b']) server.files.delete(receipt(id));
  server.tables.transactions.forEach((row) => { row.receipt_items = [{ description: 'Nasi lemak', amount: 12.5 }]; });
  return { files: await repairMissingAttachments(user), before: structuredClone(server.tables.transactions) };
}
const links = () => [linkOf('a'), linkOf('b')];
/** Everything but the link and the version of a record that lost its link. */
const financialPart = (rows: Row[]) => rows.map(({ receipt_image_path: _link, updated_at: _version, ...rest }) => rest);

test('L1 a connection lost before the first removal removes nothing', async () => {
  const { files, before } = await loseBoth();
  breakRemoval(1, 'before');
  await expect(removeLostPhotoLinks(user, files)).resolves.toEqual({ removed: 0, unknown: 0, failure: lostConnection });
  expect(server.tables.transactions).toEqual(before);
});

test('L2 a connection lost after the first removal is reported as one removal, and nothing is rolled back', async () => {
  const { files, before } = await loseBoth();
  const repair = breakRemoval(2, 'before');
  await expect(removeLostPhotoLinks(user, files)).resolves.toEqual({ removed: 1, unknown: 0, failure: lostConnection });
  expect(links()).toEqual([null, `${user}/b.jpg`]);
  expect(financialPart(server.tables.transactions)).toEqual(financialPart(before));

  // L5: the next try starts from fresh data and is only about the other photo.
  repair();
  const left = await repairMissingAttachments(user);
  expect(left.map((file) => file.recordId)).toEqual(['b']);
  await expect(removeLostPhotoLinks(user, left)).resolves.toEqual({ removed: 1, unknown: 0 });
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 0 });
});

test.each([[1], [2]])('L3 a lost reply for removal %i is checked against the record and counted', async (nth) => {
  const { files } = await loseBoth();
  breakRemoval(nth, 'after');
  await expect(removeLostPhotoLinks(user, files)).resolves.toEqual({ removed: 2, unknown: 0 });
  expect(links()).toEqual([null, null]);
});

test.each(['before', 'after'] as const)('L3 a removal that broke %s the change stays open when the record cannot be read', async (moment) => {
  const { files } = await loseBoth();
  breakRemoval(2, moment, { readable: false });
  await expect(removeLostPhotoLinks(user, files)).resolves.toMatchObject({ removed: 1, unknown: 1, failure: expect.any(Error) });
  // Neither success nor failure is claimed, and the database keeps what it really has.
  expect(links()).toEqual([null, moment === 'after' ? null : `${user}/b.jpg`]);
});

test('L3 a request that breaks off with an exception is checked in the same way', async () => {
  const { files } = await loseBoth();
  breakRemoval(1, 'after', { thrown: true, error: new Error('Aborted') });
  await expect(removeLostPhotoLinks(user, files)).resolves.toEqual({ removed: 2, unknown: 0 });
});

test('L3 a clear refusal by the database needs no second look', async () => {
  const { files } = await loseBoth();
  const refused = { code: '42501', message: 'permission denied' };
  breakRemoval(2, 'before', { error: refused, readable: false });
  await expect(removeLostPhotoLinks(user, files)).resolves.toEqual({ removed: 1, unknown: 0, failure: refused });
});

test('L7 a record that changes between two removals is kept as it is', async () => {
  const { files } = await loseBoth();
  const { from } = server;
  server.from = (table) => {
    const query = from(table);
    return { ...query, update: (values: Row) => {
      // While the first link is being removed, another phone edits the second transaction.
      if (table === 'transactions') Object.assign(recordB(), { amount: 99, updated_at: '2026-10-09T10:00:00Z' });
      return query.update(values);
    } } as typeof query;
  };
  await expect(removeLostPhotoLinks(user, files)).resolves.toEqual({ removed: 1, unknown: 0 });
  expect(links()).toEqual([null, `${user}/b.jpg`]);
  expect(recordB()).toMatchObject({ amount: 99, updated_at: '2026-10-09T10:00:00Z' });
});

test('L7 a lost reply for a record that got a new photo is not counted as a removal', async () => {
  const { files } = await loseBoth();
  const repair = breakRemoval(2, 'before');
  const { from } = server;
  server.from = (table) => {
    const query = from(table);
    return { ...query, update: (values: Row) => {
      const change = query.update(values);
      recordB().receipt_image_path = recordB().receipt_image_path && linkOf('a') === null ? `${user}/new.jpg` : recordB().receipt_image_path;
      return change;
    } } as typeof query;
  };
  await expect(removeLostPhotoLinks(user, files)).resolves.toEqual({ removed: 1, unknown: 0 });
  expect(links()).toEqual([null, `${user}/new.jpg`]);
  repair();
});

test('L8 a lost category picture is counted in the same way and keeps the category', async () => {
  server.tables.categories.push({ id: 7, user_id: user, name: 'Pets', icon: 'pets', color: '#123456', icon_image_path: `${user}/pets.jpg` });
  const { files } = await loseBoth();
  expect(files).toHaveLength(3);
  breakRemoval(3, 'after');
  await expect(removeLostPhotoLinks(user, files)).resolves.toEqual({ removed: 3, unknown: 0 });
  expect(server.tables.categories).toEqual([{ id: 7, user_id: user, name: 'Pets', icon: 'pets', color: '#123456', icon_image_path: null }]);
  await expect(backUp()).resolves.toMatchObject({ status: 'completed' });
});

test.each([
  [{ removed: 1, unknown: 0, total: 2 }, 'One of two missing photo links was removed.'],
  [{ removed: 2, unknown: 0, total: 3 }, 'Two of three missing photo links were removed.'],
  [{ removed: 1, unknown: 0, total: 1 }, 'The missing photo link was removed.'],
  [{ removed: 2, unknown: 0, total: 2 }, 'Both missing photo links were removed.'],
  [{ removed: 12, unknown: 0, total: 12 }, 'All 12 missing photo links were removed.'],
  [{ removed: 0, unknown: 0, total: 2 }, 'No photo link was removed.'],
  [{ removed: 1, unknown: 1, total: 3 }, 'One of three missing photo links was removed. For one more, it could not be checked whether it was removed.'],
  [{ removed: 0, unknown: 1, total: 1 }, 'For the missing photo link, it could not be checked whether it was removed.'],
  [{ removed: 0, unknown: 1, total: 2 }, 'For one of two missing photo links, it could not be checked whether it was removed.'],
])('the message for %j is exact', (counts, text) => {
  expect(explainRemovedLinks(counts)).toBe(`${text} Your financial records are unchanged.`);
});
