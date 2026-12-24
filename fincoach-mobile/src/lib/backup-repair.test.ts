// One missing photo used to block every later backup, and every restore left the photos it
// replaced behind. These checks run the real backup code on a small fake Supabase; its
// storage answers are copied from the live server.
import { createHash } from 'node:crypto';
import { beforeEach, expect, test, vi } from 'vitest';

import { downloadAndValidateBackup, performCloudBackup, repairMissingAttachments, runEligibleAutomaticBackup } from './backup-orchestrator';
import { removeReplacedPhotos } from './backup-repair';
import { attachmentReferences } from './backup-v2-domain';
import { fetchBackupSourceData, restoreFinancialBackup } from './export-backup';
import { deleteReceiptImage, deleteTransaction } from './transactions';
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
  const tables: Record<string, Row[]> = { transactions: [], categories: [], reports: [], backups: [], profiles: [{ id: user, auto_backup_enabled: true }] };
  const snapshots = new Map<unknown, BackupSourceData>();
  // Set to make a request fail: return an error for the given bucket/path.
  const fail: { download?: (key: string) => unknown; list?: (key: string) => unknown } = {};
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
      const names = [...files.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
        .filter((rest) => !rest.includes('/')).sort();
      const page = await Promise.all(names.slice(offset, offset + limit).map(async (file) => ({
        name: file,
        metadata: { eTag: createHash('md5').update(await files.get(prefix + file)!.text()).digest('hex') },
      })));
      return { data: error ? null : page, error };
    },
  });

  const from = (table: string) => {
    const filters: Row = {};
    let action = 'select';
    let values: Row = {};
    let range = [0, Number.MAX_SAFE_INTEGER];
    const run = () => {
      if (action === 'insert') {
        created += 1;
        tables[table].unshift({ id: `${table}-${created}`, created_at: new Date(Date.now() + created).toISOString(), ...values });
        return [tables[table][0]];
      }
      let rows = tables[table].filter((row) => Object.entries(filters).every(([column, value]) => row[column] === value));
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
      eq: (column: string, value: unknown) => { filters[column] = value; return query; },
      select: () => query, order: () => query, in: () => query, lte: () => query, limit: () => query,
      range: (first: number, last: number) => { range = [first, last]; return query; },
      single: async (): Promise<Reply> => ({ data: run()[0] ?? null, error: null }),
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
      const snapshot = structuredClone({ ...empty, transactions: tables.transactions, customCategories: tables.categories, reports: tables.reports }) as unknown as BackupSourceData;
      if (args.backup_record_id) snapshots.set(args.backup_record_id, snapshot);
      return { data: structuredClone(snapshot), error: null };
    }
    if (name === 'begin_financial_backup_delete_v2') {
      Object.assign(record!, { status: 'failed' });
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
      return { data: {}, error: null };
    }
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
  server.tables.transactions.push({ id, user_id: user, amount: 12.5, description: `Lunch ${id}`, receipt_image_path: `${user}/${id}.jpg` });
}
const backUp = () => performCloudBackup(user, 'manual');

beforeEach(() => {
  server = createServer();
  live.server = server;
  addReceipt('a');
  addReceipt('b');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

test('restoring an old-format backup of a deleted receipt no longer blocks later backups', async () => {
  const saved = structuredClone({ ...empty, transactions: server.tables.transactions }) as unknown as BackupSourceData;
  server.tables.backups.push({ id: 'old', user_id: user, status: 'completed', schema_version: 1, storage_path: 'old.json' });
  await deleteTransaction('b', user);
  await deleteReceiptImage(`${user}/b.jpg`);
  await restoreFinancialBackup('old', { schemaVersion: 1, createdAt: '2026-10-08T00:00:00Z', userId: user, appVersion: '1.0.0', data: saved });
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
  expect(server.files.has(receipt('b'))).toBe(false);

  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 1 });
  // The record stays complete; only the link to the lost photo is gone.
  expect(server.tables.transactions.find((row) => row.id === 'b')).toMatchObject({ amount: 12.5, description: 'Lunch b', receipt_image_path: null });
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
  await expect(repairMissingAttachments(user)).resolves.toBe(true);
  expect(await server.files.get(receipt('b'))!.text()).toBe('photo of b');
});

test('category pictures and report PDFs are repaired the same way', async () => {
  server.tables.categories.push({ id: 1, user_id: user, name: 'Pets', icon_image_path: `${user}/pets.jpg` });
  server.tables.reports.push({ id: 1, user_id: user, report_key: 'monthly', storage_path: `${user}/restored/december.pdf` });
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

  // With no copy left, only the links are removed. A report must lose its key too.
  completed().forEach((row) => { row.status = 'failed'; });
  server.files.delete(picture);
  server.files.delete(pdf);
  await expect(backUp()).resolves.toMatchObject({ status: 'completed', attachment_count: 2 });
  expect(server.tables.categories[0]).toMatchObject({ name: 'Pets', icon_image_path: null });
  expect(server.tables.reports[0]).toMatchObject({ storage_path: null, report_key: null });
});

test('a coach report the server locks is left alone, and the backup is not tried again', async () => {
  server.tables.reports.push({ id: 1, user_id: user, report_key: 'coach:1', storage_path: `${user}/coach/1.pdf` });
  const newBackup = vi.spyOn(server, 'rpc');
  await expect(backUp()).rejects.toThrow('Required attachment is unavailable: financial-reports/user-1/coach/1.pdf');
  expect(server.tables.reports[0].storage_path).toBe(`${user}/coach/1.pdf`);
  expect(newBackup.mock.calls.filter(([name, args]) => name === 'financial_backup_snapshot_v2' && args.backup_record_id)).toHaveLength(1);
});

test.each([['no internet', offline], ['an expired login', expiredLogin]])('%s never looks like a missing photo', async (_name, error) => {
  server.fail.download = (key) => key === receipt('b') ? error : null;
  await expect(backUp()).rejects.toThrow('Required attachment is unavailable');
  server.files.delete(receipt('b'));
  await expect(repairMissingAttachments(user)).rejects.toBe(error);
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
});

test('losing the connection during the repair changes nothing and keeps the first error', async () => {
  server.files.delete(receipt('b'));
  server.fail.list = () => offline;
  await expect(backUp()).rejects.toThrow('Required attachment is unavailable: receipts/user-1/b.jpg');
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
});

test('an earlier backup that cannot be reached stops the repair, because it may hold the photo', async () => {
  await backUp();
  server.files.delete(receipt('b'));
  server.fail.download = (key) => key.endsWith('.json') ? offline : null;
  await expect(repairMissingAttachments(user)).rejects.toBe(offline);
  expect(linkOf('b')).toBe(`${user}/b.jpg`);
});

test('a photo that can still be read is kept even when the folder list leaves it out', async () => {
  server.bucket = ((bucket) => (name: string) => ({ ...bucket(name), list: async () => ({ data: [], error: null }) }))(server.bucket);
  await expect(repairMissingAttachments(user)).resolves.toBe(true);
  expect([linkOf('a'), linkOf('b')]).toEqual([`${user}/a.jpg`, `${user}/b.jpg`]);
});

test('folders with more than one page of photos are read to the end', async () => {
  for (let i = 0; i < 230; i += 1) addReceipt(`extra-${i}`);
  server.files.delete(receipt('extra-229'));
  await expect(repairMissingAttachments(user)).resolves.toBe(true);
  expect(server.tables.transactions.filter((row) => row.receipt_image_path === null).map((row) => row.id)).toEqual(['extra-229']);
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

test('automatic backup repairs a missing photo too', async () => {
  server.files.delete(receipt('b'));
  await expect(runEligibleAutomaticBackup(user)).resolves.toMatchObject({ backup_type: 'automatic', status: 'completed', attachment_count: 1 });
});

/** The same steps as the restore screen for a new-format backup. */
async function restoreBackup(id: unknown) {
  const record = server.tables.backups.find((row) => row.id === id) as unknown as BackupRecord;
  const document = await downloadAndValidateBackup(record, user) as FinancialBackupDocumentV2;
  const before = await fetchBackupSourceData(user);
  await restoreFinancialBackup(record.id, document);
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
