import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { validateBillReminderInput } from './alerts-domain';
import { clearReceiptDraft, extractReceipt, getReceiptDraft, photoFingerprint, setReceiptDraft } from './receipt-ocr';
import { amountText, parseAmount } from './savings-domain';
import { findSimilarIncomeEntries, validateTransactionInput } from './transaction-domain';
import { cleanUpReceiptImages, settleReceiptImage } from './receipt-image-cleanup';
import { changedFields, deleteTransactionWithReceipt, fetchTransactions, editTransaction, replaceTransactionReceipt, createTransactionWithRecovery, saveReceiptTransaction, TransactionDraftConflictError } from './transactions';
import { findUnseenSave, forgetSave, unseenSaveOfPhoto } from './unseen-saves';

const net = vi.hoisted(() => ({ fetch: vi.fn(), nextId: 0, phone: new Map<string, string>(), md5: new Map<string, string>() }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async (k: string) => net.phone.get(k) ?? null, setItem: async (k: string, v: string) => { net.phone.set(k, v); }, removeItem: async (k: string) => { net.phone.delete(k); } } }));
vi.mock('@/lib/supabase', () => ({ supabase: {} }));
vi.mock('@/lib/env', () => ({ fincoachApiUrl: 'http://test' }));
vi.mock('@/lib/receipt-upload', () => ({ buildReceiptUploadForm: () => ({}) }));
vi.mock('expo-crypto', () => ({ CryptoDigestAlgorithm: { SHA256: 'SHA-256' }, digestStringAsync: async (_: string, text: string) => text, randomUUID: () => `draft-${++net.nextId}` }));
vi.mock('expo-file-system', () => ({ File: class { constructor(private uri: string) {} get md5() { return net.md5.get(this.uri) ?? null; } } }));
vi.mock('expo/fetch', () => ({ fetch: net.fetch }));

const food = { id: 1, name: 'Food', type: 'expense' } as any;
const pay = { id: 2, name: 'Income', type: 'income' } as any;
const image = { uri: 'file:///r.jpg', fileName: 'r.jpg', mimeType: 'image/jpeg' };
const extraction = { merchant: 'Cafe', transactionDate: '2026-12-01', totalAmount: '18.50', suggestedCategory: 'Food', items: [], rawLines: [], confidence: {} } as any;

describe('typed amounts', () => {
  test.each([['18.50', 18.5], ['1,234.50', 1234.5], ['1234.5', 1234.5], [' 12.50 ', 12.5], ['12,345,678', 12345678], ['0', 0], ['9999999999.99', 9999999999.99]])('%s is read as %d', (typed, value) => {
    expect(parseAmount(typed)).toBe(value);
  });
  test.each(['12,50', '-12.50', '12.345', '1,23,456', '12 50', '10000000000', '12.', 'RM 12', '', 'abc', '1.2.3', '1e5'])('%s is refused, never guessed', (typed) => {
    expect(parseAmount(typed)).toBeNull();
  });
  test('a pasted RM is dropped and nothing else is', () => {
    expect(['RM 12.50', 'rm12', '12,50', '-5'].map(amountText)).toEqual(['12.50', '12', '12,50', '-5']);
  });
  test('the forms refuse an unclear amount with their existing wording', () => {
    const input = { type: 'expense' as const, amount: '12,50', source: 'Cafe', transactionDate: '2026-12-01', description: '', categoryId: 1 };
    expect(validateTransactionInput(input, [food], '2026-12-28')).toEqual({ amount: 'Enter an amount greater than RM 0.' });
    expect(validateTransactionInput({ ...input, amount: '1,234.50' }, [food], '2026-12-28')).toEqual({});
    const reminder = { title: 'Rent', dueAt: '2099-01-01T00:00:00Z', leadDays: 1, recurrence: 'none' as const };
    expect(validateBillReminderInput({ ...reminder, amount: '12,50' })).toEqual({ amount: 'Enter a valid amount greater than RM 0.' });
    expect(validateBillReminderInput({ ...reminder, amount: '1,234.50' })).toEqual({});
  });
  test('a comma does not hide an income payment that was already recorded', () => {
    const entry = { category: pay, category_id: 2, amount: 1500, transaction_date: '2026-12-02', source: 'Allowance' } as any;
    expect(findSimilarIncomeEntries([entry], { type: 'income', amount: '1,500', source: 'Allowance', transactionDate: '2026-12-20', description: '', categoryId: 2 })).toHaveLength(1);
  });
});

describe('receipt drafts', () => {
  test('another account cannot open the scan, and an old save cannot clear a newer one', () => {
    setReceiptDraft('a', image, extraction);
    const first = getReceiptDraft('a')!;
    expect(getReceiptDraft('b')).toBeNull();
    expect(getReceiptDraft(undefined)).toBeNull();
    setReceiptDraft('a', image, extraction, { replacesId: 'tx-1' });
    clearReceiptDraft(first.id);
    expect(getReceiptDraft('a')).toMatchObject({ replacesId: 'tx-1' });
  });
  test('a photo is known by its contents, whatever file name the phone gives it', () => {
    net.md5.set('file:///pick-1.jpg', 'same').set('file:///pick-2.jpg', 'same').set('file:///other.jpg', 'other');
    const print = (uri: string, originalUri?: string) => photoFingerprint({ ...image, uri, originalUri });
    expect(print('file:///pick-1.jpg')).toBe(print('file:///pick-2.jpg'));
    expect(print('file:///cropped.jpg', 'file:///pick-2.jpg')).toBe('same');
    expect(print('file:///other.jpg')).toBe('other');
    expect(print('file:///unreadable.jpg')).toBe('file:///unreadable.jpg');
  });
  test('a photo with an unseen save keeps that ID, in a draft and photo file of its own', () => {
    setReceiptDraft('a', image, extraction, { photo: 'same' });
    const first = getReceiptDraft('a')!;
    first.uploading = true;
    clearReceiptDraft(first.id);
    expect(getReceiptDraft('a')).toBeNull();
    setReceiptDraft('a', { ...image, uri: 'file:///pick-2.jpg' }, extraction, { photo: 'same', earlierId: first.id });
    const again = getReceiptDraft('a')!;
    expect(again).toMatchObject({ id: first.id, uploading: false });
    expect(again.imageId).not.toBe(first.imageId);
    setReceiptDraft('a', image, extraction, { photo: 'other' });
    expect(getReceiptDraft('a')!.id).not.toBe(first.id);
  });
  const item = { description: 'Tea', amount: 2, confidence: null, modifiers: ['ice'] };
  test('complete and minimal items both open', async () => {
    const body = { ...extraction, items: [item, { description: 'Bun', amount: 1.5 }], reviewWarnings: ['Check it'] };
    net.fetch.mockResolvedValueOnce({ ok: true, json: async () => body });
    await expect(extractReceipt(image, 'token')).resolves.toEqual(body);
  });
  test.each([[null], [{}], [{ ...extraction, items: undefined }], [{ ...extraction, merchant: null }], ['text'],
    ...[null, 'Tea', { ...item, modifiers: 'ice' }, { ...item, modifiers: [{}] }, { ...item, amount: '2' }, { ...item, amount: NaN }, { ...item, description: null }].map((bad) => [{ ...extraction, items: [item, bad] }]),
    ...[{}, 'Check it', [{}], [null]].map((reviewWarnings) => [{ ...extraction, reviewWarnings }])])('an unreadable success reply is an error, not a draft', async (body) => {
    net.fetch.mockResolvedValueOnce({ ok: true, json: async () => body });
    await expect(extractReceipt(image, 'token')).rejects.toThrow('Receipt extraction failed.');
  });
  test('good replies and server messages still pass through', async () => {
    net.fetch.mockResolvedValueOnce({ ok: true, json: async () => extraction });
    await expect(extractReceipt(image, 'token')).resolves.toEqual(extraction);
    net.fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ detail: 'Image is too large.' }) });
    await expect(extractReceipt(image, 'token')).rejects.toThrow('Image is too large.');
  });
});

/** A small in-memory transactions table and receipts bucket. */
function store() {
  const rows = new Map<string, any>([['tx-1', { id: 'tx-1', user_id: 'a', category_id: 1, amount: 18.5, transaction_date: '2026-12-01', source: 'Cafe', description: 'My note', receipt_image_path: 'a/old.jpg', receipt_items: [], created_at: '2026-12-01T00:00:00+00:00', updated_at: 'v1', category: food }]]);
  let clock = Date.parse('2026-12-02T00:00:00Z');
  const files = new Set(['a/old.jpg']);
  const next = { fail: null as null | { error: unknown; afterCommit?: boolean }, beforeWrite: null as null | (() => void), removeFails: false, readsFail: 0 };
  const from = () => {
    let id = ''; let op = 'read'; let values: any; let version: string | null = null; let photo: string | null = null;
    const run = async () => {
      if (op === 'read' && next.readsFail > 0) { next.readsFail -= 1; return { data: null, error: { message: 'offline' } }; }
      if (op === 'list') return { data: [...rows.values()].map((row) => ({ ...row })), count: rows.size, error: null };
      const failure = op === 'read' ? null : next.fail;
      if (failure) next.fail = null;
      if (failure && !failure.afterCommit) return { data: null, error: failure.error };
      if (op !== 'read' && next.beforeWrite) { next.beforeWrite(); next.beforeWrite = null; }
      if (photo) return { data: [...rows.values()].filter((row) => row.receipt_image_path === photo), error: null };
      if (op === 'update' && version && rows.get(id)?.updated_at !== version) return { data: null, error: { code: 'PGRST116', message: 'no rows' } };
      if (op === 'delete') {
        const row = rows.get(id);
        if (!row || (version && row.updated_at !== version)) return { data: [], error: null };
        rows.delete(id);
        return failure ? { data: null, error: failure.error } : { data: [{ id, receipt_image_path: row.receipt_image_path, created_at: row.created_at }], error: null };
      }
      // Like the real table: an ID can be stored only once.
      if (op === 'insert' && rows.has(values.id)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
      if (op === 'insert') { id = values.id; rows.set(id, { ...values, created_at: new Date(clock += 5000).toISOString(), category: food }); }
      if (op === 'update') rows.set(id, { ...rows.get(id), ...values });
      return failure ? { data: null, error: failure.error } : { data: rows.get(id) ? { ...rows.get(id) } : null, error: null };
    };
    const query: any = { select: () => query, limit: () => query, order: () => query, range: () => { op = 'list'; return query; }, then: (done: any, failed: any) => run().then(done, failed), delete: () => { op = 'delete'; return query; },
      eq: (column: string, value: string) => { if (column === 'id') id = value; if (column === 'updated_at') version = value; if (column === 'receipt_image_path') photo = value; return query; },
      insert: (v: any) => { op = 'insert'; values = v; return query; }, update: (v: any) => { op = 'update'; values = v; return query; }, single: run, maybeSingle: run };
    return query;
  };
  const bucket = {
    upload: vi.fn(async (path: string) => { files.add(path); return { data: { path }, error: null }; }),
    remove: vi.fn(async (paths: string[]) => { if (next.removeFails) return { data: null, error: new Error('storage') }; paths.forEach((path) => files.delete(path)); return { data: [], error: null }; }),
    createSignedUrl: vi.fn(async (path: string) => files.has(path) ? { data: { signedUrl: path }, error: null } : { data: null, error: new Error('missing') }),
  };
  return { rows, files, next, client: { from, storage: { from: () => bucket } } as any };
}
const payload = { id: 'draft', category_id: 1, amount: 20, transaction_date: '2026-12-02', source: 'New cafe', description: 'Scanned receipt', receipt_image_path: 'a/draft.jpg', receipt_items: [] };
const bytes = async () => new ArrayBuffer(2);
// The database accepts only IDs of this form, and so does the phone's memory.
const [DRAFT, DRAFT_2, DRAFT_3, TYPED, PLAIN, OLDER] = [1, 2, 3, 4, 5, 6].map((digit) => `${digit}1111111-1111-4111-8111-111111111111`);

describe('scanning from Edit', () => {
  let s: ReturnType<typeof store>;
  let draft: { id: string; uploading: boolean };
  const replace = () => replaceTransactionReceipt('a', 'tx-1', payload, draft, bytes, 'image/jpeg', s.client);
  beforeEach(() => { net.phone.clear(); s = store(); draft = { id: 'draft', uploading: false }; });

  test('updates the one transaction, keeps the note and swaps the image', async () => {
    const { previous, saved } = await replace();
    expect(s.rows.size).toBe(1);
    expect(saved).toMatchObject({ id: 'tx-1', amount: 20, source: 'New cafe', description: 'My note', receipt_image_path: 'a/draft.jpg' });
    expect(previous.amount).toBe(18.5);
    expect([...s.files]).toEqual(['a/draft.jpg']);
  });
  test('a failed update keeps the old expense and its image, and a retry works', async () => {
    s.next.fail = { error: new TypeError('offline') };
    await expect(replace()).rejects.toThrow('offline');
    expect(s.rows.get('tx-1')).toMatchObject({ amount: 18.5, receipt_image_path: 'a/old.jpg' });
    expect(s.files.has('a/old.jpg')).toBe(true);
    await replace();
    expect(s.rows.size).toBe(1);
    expect([...s.files]).toEqual(['a/draft.jpg']);
  });
  test('a lost reply after the update saved is safe to repeat', async () => {
    s.next.fail = { error: new TypeError('lost'), afterCommit: true };
    await expect(replace()).rejects.toThrow('lost');
    const { previous, saved } = await replace();
    expect(previous.amount).toBe(18.5);
    expect(saved).toMatchObject({ amount: 20, description: 'My note' });
    expect([...s.files]).toEqual(['a/draft.jpg']);
  });
  test('a retry after a lost reply recovers without writing again, and stops when the row was edited since', async () => {
    s.next.fail = { error: new TypeError('lost'), afterCommit: true };
    await expect(replace()).rejects.toThrow('lost');
    s.next.beforeWrite = () => { throw new Error('a second write must not happen'); };
    await expect(replace()).resolves.toMatchObject({ saved: { amount: 20 } });
    Object.assign(s.rows.get('tx-1'), { amount: 41, description: 'edited note', updated_at: 'v9' });
    await expect(replace()).rejects.toBeInstanceOf(TransactionDraftConflictError);
    expect(s.rows.get('tx-1')).toMatchObject({ amount: 41, description: 'edited note' });
    expect([...s.files]).toEqual(['a/draft.jpg']);
  });
  test('a retry after an unsaved attempt stops when the row was edited in between', async () => {
    s.next.fail = { error: new TypeError('offline') };
    await expect(replace()).rejects.toThrow('offline');
    Object.assign(s.rows.get('tx-1'), { amount: 41, updated_at: 'v9' });
    await expect(replace()).rejects.toBeInstanceOf(TransactionDraftConflictError);
    expect(s.rows.get('tx-1').amount).toBe(41);
  });
  test('an edit or a change to income during a slow upload is not overwritten, and the unused photo goes', async () => {
    s.next.beforeWrite = () => Object.assign(s.rows.get('tx-1'), { amount: 750, category: pay, category_id: 2, updated_at: 'v9' });
    await expect(replace()).rejects.toBeInstanceOf(TransactionDraftConflictError);
    expect(s.rows.get('tx-1')).toMatchObject({ amount: 750, category_id: 2, receipt_image_path: 'a/old.jpg' });
    expect([...s.files]).toEqual(['a/old.jpg']);
  });
  test('a new scan cannot undo an edit made after the user opened Edit', async () => {
    Object.assign(draft, { version: 'v1' });
    s.next.fail = { error: new TypeError('offline') };
    await expect(replace()).rejects.toThrow('offline');
    Object.assign(s.rows.get('tx-1'), { amount: 41, updated_at: 'v9' });
    const rescanned = { id: 'draft-2', uploading: false, version: 'v1' };
    const again = (state: typeof rescanned) => replaceTransactionReceipt('a', 'tx-1', { ...payload, id: state.id, receipt_image_path: `a/${state.id}.jpg` }, state, bytes, 'image/jpeg', s.client);
    await expect(again(rescanned)).rejects.toBeInstanceOf(TransactionDraftConflictError);
    expect(s.rows.get('tx-1').amount).toBe(41);
    await expect(again({ id: 'draft-3', uploading: false, version: 'v9' })).resolves.toMatchObject({ saved: { amount: 20 } });
  });
  test('a rescan after a lost reply finds that the receipt was already saved', async () => {
    Object.assign(draft, { version: 'v1' });
    s.next.fail = { error: new TypeError('lost'), afterCommit: true };
    await expect(replace()).rejects.toThrow('lost');
    s.rows.get('tx-1').updated_at = 'v2';
    const state = { id: 'draft-2', uploading: false, version: 'v1' };
    await expect(replaceTransactionReceipt('a', 'tx-1', { ...payload, id: 'draft-2', amount: 18.5, receipt_image_path: 'a/draft-2.jpg' }, state, bytes, 'image/jpeg', s.client)).rejects.toBeInstanceOf(TransactionDraftConflictError);
    expect(s.rows.get('tx-1').amount).toBe(20);
  });
  test('an income entry is never replaced, and nothing is uploaded', async () => {
    Object.assign(s.rows.get('tx-1'), { amount: 750, category: pay, category_id: 2 });
    await expect(replace()).rejects.toThrow('Transaction not found.');
    expect(s.rows.get('tx-1').amount).toBe(750);
    expect([...s.files]).toEqual(['a/old.jpg']);
  });
  test('a deleted transaction is not recreated', async () => {
    s.rows.clear();
    await expect(replace()).rejects.toThrow('Transaction not found.');
    expect(s.rows.size).toBe(0);
    expect(s.files.has('a/draft.jpg')).toBe(false);
  });
});

describe('editing and deleting from an old screen', () => {
  let s: ReturnType<typeof store>;
  let seen: any;
  beforeEach(async () => {
    s = store();
    seen = { ...s.rows.get('tx-1') };
    await settleReceiptImage('a', 'a/old.jpg'); await settleReceiptImage('a', 'a/draft.jpg');
  });
  const scanMeanwhile = () => replaceTransactionReceipt('a', 'tx-1', payload, { id: 'draft', uploading: false }, bytes, 'image/jpeg', s.client);
  const edited = (more = {}) => changedFields(seen, { category_id: 1, amount: 18.5, transaction_date: '2026-12-01', source: 'Cafe', description: 'My note', ...more });

  test('only changed fields count, and the photo is never among them', () => {
    expect(edited()).toEqual({});
    expect(changedFields({ ...seen, amount: '18.50', description: null }, { category_id: 1, amount: 18.5, transaction_date: '2026-12-01', source: 'Cafe', description: null })).toEqual({});
    expect(edited({ description: null, amount: 19 })).toEqual({ description: null, amount: 19 });
  });
  test('an edit is refused when a scan changed the transaction meanwhile, and then applies on top of it', async () => {
    await scanMeanwhile();
    const result = await editTransaction(seen, edited({ description: 'New note' }), 'a', s.client);
    expect(result).toMatchObject({ newer: { amount: 20, receipt_image_path: 'a/draft.jpg' } });
    expect(s.rows.get('tx-1')).toMatchObject({ amount: 20, description: 'My note', receipt_image_path: 'a/draft.jpg' });
    await editTransaction((result as any).newer, { description: 'New note' }, 'a', s.client);
    expect(s.rows.get('tx-1')).toMatchObject({ amount: 20, description: 'New note', receipt_image_path: 'a/draft.jpg' });
  });
  test('an edit whose reply was lost is recognised as saved', async () => {
    s.next.fail = { error: new TypeError('lost'), afterCommit: true };
    await expect(editTransaction(seen, { amount: 19 }, 'a', s.client)).rejects.toThrow('lost');
    await expect(editTransaction(seen, { amount: 19 }, 'a', s.client)).resolves.toMatchObject({ saved: { amount: 19 } });
  });
  test('an edit of a deleted transaction says so', async () => {
    s.rows.clear();
    await expect(editTransaction(seen, { amount: 19 }, 'a', s.client)).resolves.toEqual({ newer: null });
  });
  test('deleting from an old screen deletes nothing and returns the newer version; deleting that removes its photo', async () => {
    await scanMeanwhile();
    const newer = await deleteTransactionWithReceipt(seen, 'a', s.client);
    expect(newer).toMatchObject({ amount: 20 });
    expect(s.rows.size).toBe(1);
    expect(await deleteTransactionWithReceipt(newer!, 'a', s.client)).toBeNull();
    expect([s.rows.size, s.files.size]).toEqual([0, 0]);
  });
  test('deleting again after a lost reply succeeds and still removes the photo', async () => {
    s.next.fail = { error: new TypeError('lost'), afterCommit: true };
    await expect(deleteTransactionWithReceipt(seen, 'a', s.client)).rejects.toThrow('lost');
    expect(await deleteTransactionWithReceipt(seen, 'a', s.client)).toBeNull();
    expect(s.files.size).toBe(0);
  });
  test('a replacement that is left before its write changes nothing', async () => {
    const state = { id: 'draft', uploading: false, version: 'v1', cancelled: false };
    const readBytes = async () => { state.cancelled = true; return new ArrayBuffer(2); };
    await expect(replaceTransactionReceipt('a', 'tx-1', payload, state, readBytes, 'image/jpeg', s.client)).rejects.toThrow();
    expect(s.rows.get('tx-1')).toMatchObject({ amount: 18.5, receipt_image_path: 'a/old.jpg' });
    expect([...s.files]).toEqual(['a/old.jpg']);
  });
});

describe('leftover photos', () => {
  const later = (minutes: number) => vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-12-28T00:00:00Z').getTime() + minutes * 60_000);
  let s: ReturnType<typeof store>;
  beforeEach(async () => { await settleReceiptImage('a', 'a/old.jpg'); await settleReceiptImage('a', 'a/draft.jpg'); net.phone.clear(); s = store(); later(0); });
  afterEach(() => vi.restoreAllMocks());
  const watched = () => JSON.parse(net.phone.get('fincoach:receipt-image-cleanup:a') ?? '[]').map((entry: any) => entry.path);

  test('a photo that could not be removed with its transaction goes on a later visit', async () => {
    s.next.removeFails = true;
    await deleteTransactionWithReceipt(s.rows.get('tx-1'), 'a', s.client);
    expect(s.rows.size).toBe(0);
    expect(watched()).toEqual(['a/old.jpg']);
    s.next.removeFails = false;
    await cleanUpReceiptImages('a', s.client);
    expect(s.files.size).toBe(1);
    later(11);
    await cleanUpReceiptImages('a', s.client);
    expect(s.files.size).toBe(0);
    expect(watched()).toEqual([]);
  });
  test('a failed delete keeps the transaction and its photo', async () => {
    s.next.fail = { error: new Error('offline') };
    await expect(deleteTransactionWithReceipt(s.rows.get('tx-1'), 'a', s.client)).rejects.toThrow('offline');
    vi.resetModules();
    const restarted = await import('./receipt-image-cleanup');
    later(11);
    await restarted.cleanUpReceiptImages('a', s.client);
    expect([...s.files]).toEqual(['a/old.jpg']);
    expect(watched()).toEqual([]);
  });
  test('the old photo of a replaced receipt goes later when its removal failed', async () => {
    s.next.removeFails = true;
    await replaceTransactionReceipt('a', 'tx-1', payload, { id: 'draft', uploading: false }, bytes, 'image/jpeg', s.client);
    expect(watched()).toEqual(['a/old.jpg']);
    s.next.removeFails = false; later(11);
    await cleanUpReceiptImages('a', s.client);
    expect([...s.files]).toEqual(['a/draft.jpg']);
  });
  test('after a lost reply only the photo without a transaction goes', async () => {
    s.next.fail = { error: new TypeError('lost'), afterCommit: true };
    await expect(replaceTransactionReceipt('a', 'tx-1', payload, { id: 'draft', uploading: false }, bytes, 'image/jpeg', s.client)).rejects.toThrow('lost');
    await cleanUpReceiptImages('a', s.client);
    expect(s.files.size).toBe(2);
    later(11);
    await cleanUpReceiptImages('a', s.client);
    expect([...s.files]).toEqual(['a/draft.jpg']);
    expect(watched()).toEqual([]);
  });
  test('a photo that another transaction uses stays after a delete and after a replacement', async () => {
    s.rows.set('tx-2', { ...s.rows.get('tx-1'), id: 'tx-2' }).set('tx-3', { ...s.rows.get('tx-1'), id: 'tx-3' });
    await deleteTransactionWithReceipt(s.rows.get('tx-2'), 'a', s.client);
    expect(s.files.has('a/old.jpg')).toBe(true);
    await replaceTransactionReceipt('a', 'tx-1', payload, { id: 'draft', uploading: false }, bytes, 'image/jpeg', s.client);
    expect([...s.files].sort()).toEqual(['a/draft.jpg', 'a/old.jpg']);
    await deleteTransactionWithReceipt(s.rows.get('tx-3'), 'a', s.client);
    expect([...s.files]).toEqual(['a/draft.jpg']);
  });
  test('when it cannot check who uses the photo, it keeps it and tries later', async () => {
    s.next.readsFail = 1;
    await deleteTransactionWithReceipt(s.rows.get('tx-1'), 'a', s.client);
    expect(s.rows.size).toBe(0);
    expect(s.files.has('a/old.jpg')).toBe(true);
    later(11);
    await cleanUpReceiptImages('a', s.client);
    expect(s.files.size).toBe(0);
  });
  test('a given-up save loses its photo later; retrying it uploads the photo again', async () => {
    const state = { id: 'draft', uploading: false };
    s.next.fail = { error: new TypeError('offline') };
    await expect(saveReceiptTransaction('a', payload, state, bytes, 'image/jpeg', s.client)).rejects.toThrow('offline');
    expect(s.files.has('a/draft.jpg')).toBe(true);
    later(11);
    await cleanUpReceiptImages('a', s.client);
    expect(s.files.has('a/draft.jpg')).toBe(false);
    await expect(saveReceiptTransaction('a', payload, state, bytes, 'image/jpeg', s.client)).resolves.toMatchObject({ id: 'draft' });
    expect(s.files.has('a/draft.jpg')).toBe(true);
  });
  test('using a scan again after its transaction was deleted stores the photo again', async () => {
    const state = { id: 'draft', uploading: false };
    const saved = await saveReceiptTransaction('a', payload, state, bytes, 'image/jpeg', s.client);
    await deleteTransactionWithReceipt(saved, 'a', s.client);
    expect(s.files.has('a/draft.jpg')).toBe(false);
    await saveReceiptTransaction('a', payload, state, bytes, 'image/jpeg', s.client);
    expect(s.rows.has('draft') && s.files.has('a/draft.jpg')).toBe(true);
  });
  test('broken phone storage never blocks saving', async () => {
    net.phone.set('fincoach:receipt-image-cleanup:a', 'not json').set('fincoach:unseen-saves:a', '{}');
    await expect(saveReceiptTransaction('a', payload, { id: 'draft', uploading: false }, bytes, 'image/jpeg', s.client)).resolves.toMatchObject({ id: 'draft' });
  });
});

describe('a save that was reported as failed', () => {
  const at = (minutes: number) => vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-12-28T00:00:00Z').getTime() + minutes * 60_000);
  let s: ReturnType<typeof store>;
  beforeEach(async () => { net.phone.clear(); for (const id of ['draft', DRAFT, DRAFT_2, DRAFT_3, TYPED]) await forgetSave('a', id); s = store(); s.rows.clear(); at(0); });
  afterEach(() => vi.restoreAllMocks());
  const save = (id: string, photo: string, more = {}, state = { id, uploading: false, photo }) =>
    saveReceiptTransaction('a', { ...payload, id, receipt_image_path: `a/${id}.jpg`, ...more }, state, bytes, 'image/jpeg', s.client);
  /** The insert is stored, but its reply and the check after it are both lost. */
  async function loseReply() {
    s.next.fail = { error: new TypeError('lost'), afterCommit: true };
    s.next.beforeWrite = () => { s.next.readsFail = 1; };
    await expect(save(DRAFT, 'photo-1')).rejects.toThrow('lost');
    expect(s.rows.size).toBe(1);
  }

  test('picking the same photo again finds the stored expense', async () => {
    await loseReply();
    const earlierId = await unseenSaveOfPhoto('a', 'photo-1');
    expect(earlierId).toBe(DRAFT);
    await expect(save(earlierId!, 'photo-1')).resolves.toMatchObject({ id: DRAFT, amount: 20 });
    expect(s.rows.size).toBe(1);
  });
  test('this also works after the app was closed', async () => {
    await loseReply();
    vi.resetModules();
    const restarted = await import('./unseen-saves');
    expect(await restarted.unseenSaveOfPhoto('a', 'photo-1')).toBe(DRAFT);
    expect(await restarted.unseenSaveOfPhoto('b', 'photo-1')).toBeNull();
  });
  test('a new photo with the same amount and date is stopped once, then allowed', async () => {
    await loseReply();
    const conflict = await save(DRAFT_2, 'photo-2').catch((error) => error);
    expect(conflict).toBeInstanceOf(TransactionDraftConflictError);
    expect(conflict.existing.id).toBe(DRAFT);
    expect(s.rows.size).toBe(1);
    await forgetSave('a', conflict.existing.id);
    await save(DRAFT_2, 'photo-2');
    expect(s.rows.size).toBe(2);
  });
  test('a different purchase is not held up, and the lost one is still remembered', async () => {
    await loseReply();
    await save(DRAFT_2, 'photo-2', { amount: 7 });
    expect(s.rows.size).toBe(2);
    expect(await unseenSaveOfPhoto('a', 'photo-1')).toBe(DRAFT);
  });
  test('leaving a slow save and scanning again stores one expense, whichever finishes first', async () => {
    for (const leave of [true, false]) {
      s.rows.clear(); s.files.clear();
      let finishUpload!: () => void;
      const slow = new Promise<ArrayBuffer>((resolve) => { finishUpload = () => resolve(new ArrayBuffer(2)); });
      const state = { id: DRAFT, uploading: false, photo: 'photo-1', cancelled: false };
      const first = saveReceiptTransaction('a', { ...payload, id: DRAFT }, state, () => slow, 'image/jpeg', s.client).then(() => 'saved', () => 'stopped');
      await vi.waitFor(async () => expect(await unseenSaveOfPhoto('a', 'photo-1')).toBe(DRAFT));
      state.cancelled = leave;
      await expect(save(DRAFT_2, 'photo-2')).resolves.toMatchObject({ id: DRAFT });
      finishUpload();
      // Without leaving, the first save finds that its purchase is stored already.
      expect(await first).toBe(leave ? 'stopped' : 'saved');
      expect([...s.rows.keys()]).toEqual([DRAFT]);
      expect([...s.files]).toEqual([`a/${DRAFT_2}.jpg`]);
      await forgetSave('a', DRAFT);
    }
  });
  test('a save that is left before its first check is already known to a typed entry', async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const slowClient = { ...s.client, from: (table: string) => { const query = s.client.from(table); const read = query.maybeSingle; query.maybeSingle = async () => { await held; return read(); }; return query; } };
    const first = saveReceiptTransaction('a', { ...payload, id: DRAFT }, { id: DRAFT, uploading: false, photo: 'photo-1' } as never, bytes, 'image/jpeg', slowClient as never).then(() => 'saved', () => 'stopped');
    const typed = await createTransactionWithRecovery('a', { ...payload, id: TYPED, description: null, receipt_image_path: null }, s.client, 'expense');
    expect(typed.id).toBe(DRAFT);
    await forgetSave('a', typed.id);
    answer();
    expect(await first).toBe('stopped');
    expect(s.rows.size).toBe(1);
  });
  /** The first insert leaves the phone and is stored only when `arrive` is called. */
  async function sendLate() {
    let arrive!: () => Promise<unknown>;
    const lateClient = { ...s.client, from: (table: string) => { const query = s.client.from(table); const insert = query.insert; query.insert = (values: any) => { insert(values); arrive = query.single; query.single = async () => { throw new Error('connection lost'); }; return query; }; return query; } };
    await expect(saveReceiptTransaction('a', { ...payload, id: DRAFT, receipt_image_path: `a/${DRAFT}.jpg` }, { id: DRAFT, uploading: false, photo: 'photo-1' } as never, bytes, 'image/jpeg', lateClient as never)).rejects.toThrow('connection lost');
    expect(s.rows.size).toBe(0);
    return () => arrive();
  }
  test.each([['typed', false], ['typed', true], ['new photo', false], ['new photo', true], ['same photo', false], ['same photo', true]])('a first save that arrives after a %s retry adds nothing (app restarted: %s)', async (retry, restart) => {
    const arrive = await sendLate();
    if (restart) vi.resetModules();
    const app = restart ? await import('./transactions') : { createTransactionWithRecovery, saveReceiptTransaction };
    const known = restart ? await import('./unseen-saves') : { unseenSaveOfPhoto, forgetSave };
    if (retry === 'typed') await app.createTransactionWithRecovery('a', { ...payload, id: TYPED, description: null, receipt_image_path: null }, s.client, 'expense');
    else {
      const photo = retry === 'same photo' ? 'photo-1' : 'photo-2';
      const id = await known.unseenSaveOfPhoto('a', photo) ?? DRAFT_2;
      await app.saveReceiptTransaction('a', { ...payload, id, receipt_image_path: 'a/again.jpg' }, { id, uploading: false, photo } as never, bytes, 'image/jpeg', s.client);
    }
    await arrive();
    expect([...s.rows.keys()]).toEqual([DRAFT]);
    await known.forgetSave('a', DRAFT);
  });
  test.each(['typed', 'new photo'])('a first save that arrives before a %s retry is found by it', async (retry) => {
    const arrive = await sendLate();
    await arrive();
    const again = retry === 'typed' ? createTransactionWithRecovery('a', { ...payload, id: TYPED, description: null, receipt_image_path: null }, s.client, 'expense') : save(DRAFT_2, 'photo-2');
    await expect(again).rejects.toBeInstanceOf(TransactionDraftConflictError);
    expect(s.rows.size).toBe(1);
  });
  test('correcting the amount after an unknown result still means the same purchase', async () => {
    const arrive = await sendLate();
    await createTransactionWithRecovery('a', { ...payload, id: TYPED, receipt_image_path: null }, { ...s.client, from: (table: string) => { const query = s.client.from(table); query.single = async () => { throw new Error('offline'); }; return query; } } as never, 'expense').catch(() => {});
    await createTransactionWithRecovery('a', { ...payload, id: TYPED, amount: 21, receipt_image_path: null }, s.client, 'expense');
    await arrive();
    expect(s.rows.size).toBe(1);
    expect(s.rows.get(DRAFT).amount).toBe(21);
  });
  test('two saves that start together never swap IDs', async () => {
    const [one, two] = await Promise.allSettled([save(DRAFT, 'photo-1'), save(DRAFT_2, 'photo-2')]);
    expect([one.status, two.status]).toContain('fulfilled');
    expect(s.rows.size).toBe(1);
  });
  test('a typed entry finds a scanned one that was stored, and income is not mixed up with it', async () => {
    await loseReply();
    const read = async (id: string) => s.rows.get(id) ?? null;
    const typed = { id: TYPED, amount: 20, transaction_date: '2026-12-02' };
    expect(await findUnseenSave('a', 'income', typed, read)).toBeNull();
    expect(await findUnseenSave('a', 'expense', typed, read)).toMatchObject({ id: DRAFT });
  });
  test('a typed entry with a lost reply is remembered too', async () => {
    s.next.fail = { error: new TypeError('lost'), afterCommit: true };
    s.next.beforeWrite = () => { s.next.readsFail = 1; };
    await expect(createTransactionWithRecovery('a', { ...payload, receipt_image_path: null }, s.client)).rejects.toThrow('lost');
    await expect(save(DRAFT_2, 'photo-2')).rejects.toBeInstanceOf(TransactionDraftConflictError);
  });
  test('a refused or failed save stands in the way of nothing', async () => {
    s.next.fail = { error: { code: '23514', message: 'refused' } };
    await expect(save(DRAFT, 'photo-1')).rejects.toMatchObject({ message: 'refused' });
    await expect(saveReceiptTransaction('a', { ...payload, id: DRAFT }, { id: DRAFT, uploading: false, photo: 'photo-1' } as never, async () => { throw new Error('no file'); }, 'image/jpeg', s.client)).rejects.toThrow('no file');
    await expect(save(DRAFT_2, 'photo-2')).resolves.toMatchObject({ id: DRAFT });
    await forgetSave('a', DRAFT_2);
    await expect(save(DRAFT_3, 'photo-1')).resolves.toMatchObject({ id: DRAFT_3 });
    expect(s.rows.size).toBe(2);
  });
  test('after the user was told, a hanging first save does not block a real second purchase', async () => {
    void saveReceiptTransaction('a', { ...payload, id: DRAFT, amount: 33 }, { id: DRAFT, uploading: false, photo: 'photo-1' } as never, () => new Promise(() => {}), 'image/jpeg', s.client);
    await vi.waitFor(async () => expect(await unseenSaveOfPhoto('a', 'photo-1')).toBe(DRAFT));
    await save(DRAFT_2, 'photo-2', { amount: 33 });
    await forgetSave('a', DRAFT_2);
    await expect(save(DRAFT_3, 'photo-3', { amount: 33 })).resolves.toMatchObject({ id: DRAFT_3 });
  });
  test('when the earlier save cannot be checked, nothing new is added', async () => {
    await loseReply();
    const read = vi.fn(async (): Promise<never> => { throw new Error('offline'); });
    await expect(findUnseenSave('a', 'expense', { id: 'x', amount: 20, transaction_date: '2026-12-02' }, read)).rejects.toThrow('offline');
  });
  test.each([1, 24, 24 * 30])('it is still recognised %d hours later', async (hours) => {
    await loseReply();
    at(hours * 60);
    await fetchTransactions('a', s.client);
    const id = await unseenSaveOfPhoto('a', 'photo-1');
    expect(id).toBe(DRAFT);
    await expect(save(id!, 'photo-1')).resolves.toMatchObject({ id: DRAFT });
    await expect(save(DRAFT_2, 'photo-2')).rejects.toBeInstanceOf(TransactionDraftConflictError);
    expect(s.rows.size).toBe(1);
  });
  test('a save that never arrived is dropped a day later, not sooner', async () => {
    s.next.fail = { error: new TypeError('offline') };
    await expect(save(DRAFT, 'photo-1')).rejects.toThrow('offline');
    at(23 * 60);
    await fetchTransactions('a', s.client);
    expect(await unseenSaveOfPhoto('a', 'photo-1')).toBe(DRAFT);
    at(24 * 60);
    await fetchTransactions('a', s.client);
    expect(await unseenSaveOfPhoto('a', 'photo-1')).toBeNull();
  });
  test('seeing the transaction, by editing it, ends the wait', async () => {
    await loseReply();
    await editTransaction({ ...s.rows.get(DRAFT) }, { source: 'Corrected' }, 'a', s.client);
    expect(await unseenSaveOfPhoto('a', 'photo-1')).toBeNull();
  });

  describe('deleting it while its first request still travels', () => {
    const ids = async () => (await fetchTransactions('a', s.client)).map((row) => row.id);
    async function typedThenDeleted() {
      const arrive = await sendLate();
      const typed = await createTransactionWithRecovery('a', { ...payload, id: TYPED, description: null, receipt_image_path: null }, s.client, 'expense');
      await forgetSave('a', typed.id);
      const row = { ...s.rows.get(DRAFT) };
      expect(await deleteTransactionWithReceipt(row, 'a', s.client)).toBeNull();
      return { arrive, row };
    }
    test.each([false, true])('a late copy does not come back (app restarted: %s)', async (restart) => {
      const { arrive } = await typedThenDeleted();
      await arrive();
      expect(s.rows.size).toBe(1);
      if (restart) vi.resetModules();
      const app = restart ? await import('./transactions') : { fetchTransactions };
      expect(await app.fetchTransactions('a', s.client)).toEqual([]);
      expect(s.rows.size).toBe(0);
    });
    test('it stays hidden even while the removal fails, and goes on the next visit', async () => {
      const { arrive } = await typedThenDeleted();
      await arrive();
      s.next.fail = { error: new Error('offline') };
      expect(await ids()).toEqual([]);
      expect(s.rows.size).toBe(1);
      expect(await ids()).toEqual([]);
      expect(s.rows.size).toBe(0);
    });
    test('a row restored from a backup is left alone', async () => {
      const { row } = await typedThenDeleted();
      // The backup may round the time to milliseconds.
      s.rows.set(DRAFT, { ...row, created_at: new Date(Date.parse(row.created_at) + 1).toISOString() });
      expect(await ids()).toEqual([DRAFT]);
      expect(s.rows.size).toBe(1);
    });
    test('scanning the same photo again on purpose is kept', async () => {
      const { arrive } = await typedThenDeleted();
      expect(await unseenSaveOfPhoto('a', 'photo-1')).toBeNull();
      await save(DRAFT_2, 'photo-1');
      await arrive();
      expect(await ids()).toEqual([DRAFT_2]);
      // Even if a form still holds the old ID.
      await save(DRAFT, 'photo-9', { amount: 5 });
      expect((await ids()).sort()).toEqual([DRAFT, DRAFT_2]);
    });
    test('ordinary deletions are not watched', async () => {
      await save(PLAIN, 'photo-1');
      const row = { ...s.rows.get(PLAIN) };
      await deleteTransactionWithReceipt(row, 'a', s.client);
      s.rows.set(PLAIN, { ...row, created_at: '2027-01-01T00:00:00Z' });
      expect(await ids()).toEqual([PLAIN]);
    });
  });

  describe('while a late copy cannot be removed', () => {
    const selection = { startDate: '2026-12-01', endDate: '2026-12-31', categoryId: null, preset: 'current_month', reportType: 'monthly' } as const;
    /** Every place that counts transactions, read in the given order from the same stored rows. */
    async function everywhere(order: string[] = ['list', 'report', 'export'], user = 'a') {
      const [app, reports, domain, exporting] = [await import('./transactions'), await import('./reports'), await import('./report-domain'), await import('./export-backup')];
      const reader = { from: (table: string) => {
        const data = table === 'transactions' ? [...s.rows.values()].map((row) => ({ ...row })) : [];
        const query: any = { select: () => query, order: () => query, eq: () => query, gte: () => query, lte: () => query, range: async (from: number, to: number) => ({ data: data.slice(from, to + 1), count: data.length, error: null }) };
        return query;
      } } as any;
      const seen: Record<string, number> = {};
      for (const place of order) {
        if (place === 'list') seen.list = (await app.fetchTransactions(user, s.client)).length;
        if (place === 'report') seen.report = domain.compileFinancialReport(await reports.fetchReportSourceData(user, selection as any, reader), selection as any).totalExpenses;
        if (place === 'export') seen.export = (await exporting.fetchExportSourceData(user, { ...selection, format: 'csv', contents: ['transaction'] } as any, reader)).transactions.length;
      }
      return seen;
    }
    const nothing = { list: 0, report: 0, export: 0 };
    /** The first request, a typed retry with the same ID, its deletion, and then the late copy. */
    async function lateCopy({ hours = 0, arrives = true } = {}) {
      const arrive = await sendLate();
      const typed = await createTransactionWithRecovery('a', { ...payload, id: TYPED, description: null, receipt_image_path: null }, s.client, 'expense');
      await forgetSave('a', typed.id);
      const row = { ...s.rows.get(DRAFT), updated_at: 'v1' };
      s.rows.set(DRAFT, { ...row });
      await deleteTransactionWithReceipt(row, 'a', s.client);
      if (arrives) { await arrive(); s.rows.get(DRAFT).updated_at = s.rows.get(DRAFT).created_at; }
      at(hours * 60);
      // The pages below start from what the phone has stored.
      vi.resetModules();
      return { row, arrive };
    }
    const failNextDelete = () => { s.next.fail = { error: new Error('offline') }; };
    const remembered = () => JSON.parse(net.phone.get('fincoach:sent-saves:a') ?? '[]');

    test.each([0, 25, 24 * 40])('it is hidden everywhere and removed later (first opened after %d hours)', async (hours) => {
      await lateCopy({ hours });
      for (let failures = 0; failures < 3; failures += 1) {
        failNextDelete();
        expect(await everywhere()).toEqual(nothing);
        expect(s.rows.size).toBe(1);
        vi.resetModules();
      }
      expect(await everywhere()).toEqual(nothing);
      expect(s.rows.size).toBe(0);
      vi.resetModules();
      expect(await everywhere()).toEqual(nothing);
    });
    test.each([[['report', 'export', 'list']], [['export', 'list', 'report']]])('it does not matter which page is opened first: %s', async (order) => {
      await lateCopy({ hours: 25 });
      failNextDelete();
      vi.resetModules();
      expect(await everywhere(order)).toEqual(nothing);
    });
    test('reports and exports alone never forget or remove anything', async () => {
      await lateCopy({ hours: 25 });
      const before = remembered();
      await everywhere(['report', 'export']);
      expect(remembered()).toEqual(before);
      expect(s.rows.size).toBe(1);
    });
    test('the memory ends only when nothing is stored and nothing can still arrive', async () => {
      const { arrive } = await lateCopy({ arrives: false });
      await everywhere(['list']);
      expect(remembered()).toHaveLength(1);
      await arrive();
      s.rows.get(DRAFT).updated_at = s.rows.get(DRAFT).created_at;
      const first = remembered()[0].deleted;
      expect(await everywhere(['list'])).toEqual({ list: 0 });
      expect(s.rows.size).toBe(0);
      expect(remembered()[0].deleted).toBe(first);
      at(25 * 60);
      await everywhere(['list']);
      expect(remembered()).toEqual([]);
    });
    test.each([0, 25])('a restored backup is kept with its photo, also after a failed removal (%d hours)', async (hours) => {
      const { row } = await lateCopy({ hours });
      failNextDelete();
      await everywhere();
      s.rows.set(DRAFT, { ...row, updated_at: 'restored', receipt_image_path: 'a/kept.jpg' });
      s.files.add('a/kept.jpg');
      expect(await everywhere()).toEqual({ list: 1, report: 20, export: 1 });
      vi.resetModules();
      expect(await everywhere()).toEqual({ list: 1, report: 20, export: 1 });
      expect(s.files.has('a/kept.jpg')).toBe(true);
    });
    test('an edit on another phone wins, before or during the removal', async () => {
      await lateCopy();
      s.next.beforeWrite = () => Object.assign(s.rows.get(DRAFT), { amount: 25, updated_at: '2026-12-20T00:00:00Z' });
      const list = await fetchTransactions('a', s.client);
      expect(list).toMatchObject([{ id: DRAFT, amount: 25 }]);
      expect(s.files.has(`a/${DRAFT}.jpg`)).toBe(true);
      expect(await everywhere()).toEqual({ list: 1, report: 25, export: 1 });
      expect(s.rows.size).toBe(1);
    });
    test('another account and a separate purchase of the same amount are untouched', async () => {
      await lateCopy();
      s.rows.set(PLAIN, { ...s.rows.get(DRAFT), id: PLAIN });
      failNextDelete();
      expect(await everywhere()).toEqual({ list: 1, report: 20, export: 1 });
      expect(await everywhere(['report', 'export'], 'b')).toEqual({ report: 40, export: 2 });
    });
  });

  describe('phone data from an earlier version of the app', () => {
    const fresh = async (stored: unknown) => {
      vi.resetModules();
      net.phone.set('fincoach:unseen-saves:a', JSON.stringify(stored)).set('fincoach:sent-saves:a', JSON.stringify([null, 5, { id: 'x' }])).set('fincoach:receipt-image-cleanup:a', JSON.stringify([null, 'x', { path: 7 }, { path: `a/${DRAFT}.jpg` }]));
      return { ...await import('./transactions'), ...await import('./unseen-saves'), ...await import('./receipt-image-cleanup') };
    };
    test('its photo and ID still work, and nothing blocks a new entry', async () => {
      const app = await fresh([{ id: OLDER, photo: 'prior', since: Date.now() }, null, 'text', {}, { id: 3 }, { id: 'odd', drafts: 'x', photos: [1], money: null }, { id: 'odd', photo: 'prior', since: Date.now() }]);
      expect(await app.unseenSaveOfPhoto('a', 'prior')).toBe(OLDER);
      expect(await app.unseenSaveOfPhoto('a', 'another')).toBeNull();
      await expect(app.createTransactionWithRecovery('a', { ...payload, id: TYPED, amount: 7, receipt_image_path: null }, s.client, 'expense')).resolves.toMatchObject({ id: TYPED });
      await app.cleanUpReceiptImages('a', s.client);
    });
    test('an older record without an amount is compared with the stored transaction', async () => {
      const app = await fresh([{ id: OLDER, photo: 'prior', since: Date.now() }]);
      const read = async () => ({ id: OLDER, amount: 20, transaction_date: '2026-12-02', category: food }) as any;
      expect(await app.findUnseenSave('a', 'expense', { id: 'n', amount: 20, transaction_date: '2026-12-02' }, read)).toMatchObject({ id: OLDER });
      expect(await app.findUnseenSave('a', 'expense', { id: 'n', amount: 21, transaction_date: '2026-12-02' }, read)).toBeNull();
    });
  });
});

test.each([['22003', false], ['23514', false], ['23505', true], [undefined, true]])('after an insert error %s the new image is kept: %s', async (code, kept) => {
  const s = store();
  s.next.fail = { error: { code, message: 'no' } };
  await expect(saveReceiptTransaction('a', payload, { id: 'draft', uploading: false }, bytes, 'image/jpeg', s.client)).rejects.toMatchObject({ message: 'no' });
  expect(s.files.has('a/draft.jpg')).toBe(kept);
});
