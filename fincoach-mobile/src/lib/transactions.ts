import { fetchAllRows } from '@/lib/pagination';
import { holdReceiptImage, releaseReceiptImage, removeUnusedReceiptImage, settleReceiptImage, watchReceiptImage } from '@/lib/receipt-image-cleanup';
import { supabase } from '@/lib/supabase';
import { transactionMatchesInput } from '@/lib/transaction-domain';
import type { Category, TransactionWithCategory, TransactionWriteInput } from '@/lib/types';
import { findUnseenSave, forgetSave, keepLateCopy, lateCopies, openSave, saveAnswered, saveDeleted, saveSent, settleSaves, withoutLateCopies } from '@/lib/unseen-saves';

type QueryResult = { data: unknown; error: unknown; count?: number | null };

type TransactionQuery = PromiseLike<QueryResult> & {
  range: (from: number, to: number) => TransactionQuery;
  delete: () => TransactionQuery;
  eq: (column: string, value: unknown) => TransactionQuery;
  gte: (column: string, value: unknown) => TransactionQuery;
  lte: (column: string, value: unknown) => TransactionQuery;
  limit: (value: number) => TransactionQuery;
  insert: (value: Record<string, unknown>) => TransactionQuery;
  maybeSingle: () => Promise<QueryResult>;
  order: (column: string, options: Record<string, unknown>) => TransactionQuery;
  or: (filters: string) => TransactionQuery;
  select: (...args: unknown[]) => TransactionQuery;
  single: () => Promise<QueryResult>;
  update: (value: Record<string, unknown>) => TransactionQuery;
};

type StorageBucket = {
  upload: (
    path: string,
    body: ArrayBuffer,
    options: { contentType: string; upsert: boolean },
  ) => Promise<QueryResult>;
  remove: (paths: string[]) => Promise<QueryResult>;
  createSignedUrl: (path: string, expiresIn: number) => Promise<QueryResult>;
};

export type TransactionDataClient = {
  from: (table: string) => TransactionQuery;
  storage: { from: (bucket: string) => StorageBucket };
};

const defaultClient = supabase as unknown as TransactionDataClient;
const transactionSelection = '*, category:categories(*)';

export class TransactionDraftConflictError extends Error {
  constructor(public readonly existing: TransactionWithCategory) {
    super('This draft was already saved with different values. Review the saved transaction.');
    this.name = 'TransactionDraftConflictError';
  }
}

/** Bound duplicate candidates by owner and calendar month, with an overflow sentinel. */
export async function fetchIncomeCandidates(userId: string, input: Pick<TransactionWriteInput, 'category_id' | 'amount' | 'transaction_date'>, client: TransactionDataClient = defaultClient) {
  const [year, month] = input.transaction_date.split('-').map(Number);
  const endDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const prefix = input.transaction_date.slice(0, 7);
  const { data, error } = await client.from('transactions').select(transactionSelection)
    .eq('user_id', userId).eq('category_id', input.category_id).eq('amount', input.amount)
    .gte('transaction_date', `${prefix}-01`).lte('transaction_date', `${prefix}-${endDay}`)
    .order('transaction_date', { ascending: false }).limit(51);
  throwIfError(error);
  const entries = (data ?? []) as TransactionWithCategory[];
  return { entries: await withoutLateCopies(userId, entries.slice(0, 50)), truncated: entries.length > 50 };
}

/** Adds a transaction once. If an earlier save of the same purchase may still arrive, this one
 * uses its ID, so only one of them can be stored; the returned row says which ID that was.
 * The caller forgets the save once the user has been shown its result. */
export async function createTransactionWithRecovery(userId: string, input: TransactionWriteInput, client: TransactionDataClient = defaultClient, type?: 'expense' | 'income') {
  const save = openSave(userId, input, { type });
  try {
    const { id } = await save.decision;
    await saveSent(userId, id);
    return await insertWithRecovery(userId, { ...input, id }, client);
  } finally { save.close(); }
}

/** Insert once; recover a lost response using the same UUID without retrying the write.
 * Call saveSent before it. */
async function insertWithRecovery(userId: string, input: TransactionWriteInput, client: TransactionDataClient) {
  try {
    const created = await createTransaction(userId, input, client);
    await saveAnswered(userId, input.id);
    return created;
  } catch (originalError) {
    // An error code is an answer from the database. Without one the request may still arrive.
    if (errorCode(originalError)) await saveAnswered(userId, input.id);
    let existing: TransactionWithCategory | null;
    try { existing = await fetchTransaction(input.id, userId, client); }
    catch { throw originalError; }
    if (!existing || existing.user_id !== userId) throw originalError;
    if (!transactionMatchesInput(existing, input)) throw new TransactionDraftConflictError(existing);
    return existing;
  }
}

function throwIfError(error: unknown) {
  if (error) throw error;
}

function requireRow<T>(data: unknown, message: string) {
  if (!data) throw new Error(message);
  return data as T;
}

export async function fetchTransactions(
  userId: string,
  client: TransactionDataClient = defaultClient,
) {
  const rows = await fetchAllRows<TransactionWithCategory>(() => client
    .from('transactions')
    .select(transactionSelection, { count: 'exact' })
    .eq('user_id', userId)
    .order('transaction_date', { ascending: false })
    .order('created_at', { ascending: false })
    .order('id', { ascending: false }));
  // The user deleted these already; a request that was still travelling added them again.
  const late = await lateCopies(userId, rows);
  await settleSaves(userId, rows);
  if (!late.length) return rows;
  const wanted = new Map<string, TransactionWithCategory>();
  for (const row of late) {
    try {
      const newer = await deleteTransactionWithReceipt(row, userId, client);
      // Edited in this very moment, for example on another phone: it stays, with its photo.
      if (newer) { await keepLateCopy(userId, row.id); wanted.set(row.id, newer); }
    } catch { /* It stays hidden, and the next load tries again. */ }
  }
  return rows.flatMap((row) => (late.includes(row) ? wanted.get(row.id) ?? [] : row));
}

export async function fetchTransactionCategories(
  userId: string,
  client: TransactionDataClient = defaultClient,
) {
  const { data, error } = await client
    .from('categories')
    .select('*')
    .or(`user_id.is.null,user_id.eq.${userId}`)
    .order('type', { ascending: true })
    .order('name', { ascending: true });
  throwIfError(error);
  return (data ?? []) as Category[];
}

export async function fetchTransaction(
  transactionId: string,
  userId: string,
  client: TransactionDataClient = defaultClient,
) {
  const { data, error } = await client
    .from('transactions')
    .select(transactionSelection)
    .eq('id', transactionId)
    .eq('user_id', userId)
    .maybeSingle();
  throwIfError(error);
  return data as TransactionWithCategory | null;
}

export async function createTransaction(
  userId: string,
  input: TransactionWriteInput,
  client: TransactionDataClient = defaultClient,
) {
  const { data, error } = await client
    .from('transactions')
    .insert({ user_id: userId, ...input })
    .select(transactionSelection)
    .single();
  throwIfError(error);
  return requireRow<TransactionWithCategory>(data, 'Transaction was created but no row was returned.');
}

export async function updateTransaction(
  transactionId: string,
  userId: string,
  input: Partial<Omit<TransactionWriteInput, 'id'>>,
  client: TransactionDataClient = defaultClient,
  /** When given, the update applies only if the row has not changed since it was read. */
  readVersion?: string,
) {
  let query = client
    .from('transactions')
    .update({ ...input, updated_at: new Date().toISOString() })
    .eq('id', transactionId)
    .eq('user_id', userId);
  if (readVersion) query = query.eq('updated_at', readVersion);
  const { data, error } = await query.select(transactionSelection).single();
  throwIfError(error);
  return requireRow<TransactionWithCategory>(data, 'Transaction was updated but no row was returned.');
}

type EditableFields = Partial<Pick<TransactionWriteInput, 'category_id' | 'amount' | 'transaction_date' | 'description' | 'source'>>;

/** What the user changed, compared with the transaction they were looking at. */
export function changedFields(seen: TransactionWithCategory, edited: Required<EditableFields>): EditableFields {
  return {
    ...(edited.category_id !== seen.category_id && { category_id: edited.category_id }),
    ...(edited.amount !== Number(seen.amount) && { amount: edited.amount }),
    ...(edited.transaction_date !== seen.transaction_date && { transaction_date: edited.transaction_date }),
    ...((edited.description ?? '') !== (seen.description ?? '') && { description: edited.description }),
    ...(edited.source !== seen.source && { source: edited.source }),
  };
}

/** Saves only the changed fields, and only onto the version the user was looking at, so an old
 * screen cannot undo a newer change. Returns the newer version when there is one. */
export async function editTransaction(
  seen: TransactionWithCategory,
  changes: EditableFields,
  userId: string,
  client: TransactionDataClient = defaultClient,
): Promise<{ saved: TransactionWithCategory } | { newer: TransactionWithCategory | null }> {
  if (!Object.keys(changes).length) return { saved: seen };
  // Editing it means the user has seen that it is stored.
  await forgetSave(userId, seen.id);
  try { return { saved: await updateTransaction(seen.id, userId, changes, client, seen.updated_at) }; }
  catch (error) {
    if (errorCode(error) !== 'PGRST116') throw error;
    const newer = await fetchTransaction(seen.id, userId, client);
    // An earlier try may have saved these same changes although its reply was lost.
    if (newer && !Object.keys(changedFields(newer, { ...newer, amount: Number(newer.amount), ...changes })).length) return { saved: newer };
    return { newer };
  }
}

export async function deleteTransaction(
  transactionId: string,
  userId: string,
  client: TransactionDataClient = defaultClient,
) {
  const { error } = await client
    .from('transactions')
    .delete()
    .eq('id', transactionId)
    .eq('user_id', userId);
  throwIfError(error);
}

export async function uploadReceiptImage(
  path: string,
  bytes: ArrayBuffer,
  contentType: string,
  client: TransactionDataClient = defaultClient,
) {
  const { data, error } = await client.storage
    .from('receipts')
    .upload(path, bytes, { contentType, upsert: false });
  throwIfError(error);
  return requireRow<{ path: string }>(data, 'Receipt image was uploaded but no path was returned.');
}

export async function deleteReceiptImage(
  path: string,
  client: TransactionDataClient = defaultClient,
) {
  const { error } = await client.storage.from('receipts').remove([path]);
  throwIfError(error);
}

export async function createReceiptSignedUrl(
  path: string,
  expiresIn = 300,
  client: TransactionDataClient = defaultClient,
) {
  const { data, error } = await client.storage.from('receipts').createSignedUrl(path, expiresIn);
  throwIfError(error);
  return requireRow<{ signedUrl: string }>(data, 'Receipt URL could not be created.').signedUrl;
}

type ReceiptSaveState = {
  id: string;
  uploading: boolean;
  /** Recognises the same photo when it is picked again. */
  photo?: string | null;
  uploadedPath?: string | null;
  /** The write has left the phone, so it can no longer be called back. */
  sent?: boolean;
  /** The user left the screen before the write was sent, so it must not be sent any more. */
  cancelled?: boolean;
  /** The version of the edited transaction that the user was looking at. */
  version?: string | null;
  previous?: TransactionWithCategory;
};

async function isReceiptImageStored(path: string, client: TransactionDataClient) {
  try { await createReceiptSignedUrl(path, 300, client); return true; }
  catch { return false; }
}

async function uploadReceiptOnce(path: string, state: ReceiptSaveState, readBytes: () => Promise<ArrayBuffer>, contentType: string, client: TransactionDataClient) {
  // An earlier upload may have been removed since, for example together with its transaction.
  if (state.uploadedPath === path && await isReceiptImageStored(path, client)) return;
  state.uploadedPath = null;
  const bytes = await readBytes();
  try { await uploadReceiptImage(path, bytes, contentType, client); }
  // The upload may have committed despite a lost response. Verify before continuing.
  catch (uploadError) { if (!await isReceiptImageStored(path, client)) throw uploadError; }
  state.uploadedPath = path;
}

function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
}

/** True only when the database itself refused the values, so nothing was saved. A
 * duplicate ID (23505) is left out: it can mean an earlier attempt did save. */
function databaseRefused(error: unknown) {
  return /^(?:22\d{3}|23502|23503|23514|42501)$/.test(errorCode(error));
}

function stopIfCancelled(state: ReceiptSaveState) {
  if (state.cancelled) throw new Error('Could not save this receipt. Please try again.');
}

/** Last step before a write. Nothing may be awaited between this and the write. */
function markSent(state: ReceiptSaveState) {
  stopIfCancelled(state);
  state.sent = true;
}

/** After a definite "not saved", the new photo is taken back, unless a transaction uses it. */
async function takeBackPhoto(userId: string, path: string, state: ReceiptSaveState, client: TransactionDataClient) {
  releaseReceiptImage(path);
  if (state.uploadedPath !== path) return;
  state.uploadedPath = null;
  await removeUnusedReceiptImage(userId, path, client);
}

/** Edit then Scan: puts the new receipt on the expense being edited. It applies only to the
 * version the user was looking at, so neither a retry nor a new scan can undo a newer edit. */
export async function replaceTransactionReceipt(
  userId: string,
  transactionId: string,
  input: TransactionWriteInput,
  state: ReceiptSaveState,
  readBytes: () => Promise<ArrayBuffer>,
  contentType: string,
  client: TransactionDataClient = defaultClient,
) {
  if (state.uploading) throw new Error('This receipt is already being saved.');
  const path = input.receipt_image_path;
  if (input.id !== state.id || !path) throw new Error('Invalid receipt draft.');
  state.uploading = true;
  state.sent = false;
  let notSaved = false;
  try {
    const existing = await fetchTransaction(transactionId, userId, client);
    const alreadySaved = existing?.receipt_image_path === path;
    const seenVersion = state.version ?? state.previous?.updated_at;
    // A receipt is an expense, so it may never take the place of an income entry.
    if (existing?.category.type !== 'expense') { notSaved = true; throw new Error('Transaction not found.'); }
    if (!alreadySaved && seenVersion && existing.updated_at !== seenVersion) { notSaved = true; throw new TransactionDraftConflictError(existing); }
    state.previous ??= existing;
    const previous = state.previous;
    const values = {
      category_id: input.category_id, amount: input.amount, transaction_date: input.transaction_date, source: input.source,
      // The user's own note stays; the edited transaction keeps its own ID.
      description: previous.description ?? input.description, receipt_image_path: path, receipt_items: input.receipt_items,
    };
    let saved = existing;
    if (!alreadySaved) {
      stopIfCancelled(state);
      if (previous.receipt_image_path) await watchReceiptImage(userId, previous.receipt_image_path);
      await holdReceiptImage(userId, path);
      await uploadReceiptOnce(path, state, readBytes, contentType, client);
      try {
        markSent(state);
        saved = await updateTransaction(transactionId, userId, values, client, existing.updated_at);
      } catch (error) {
        notSaved = databaseRefused(error) || Boolean(state.cancelled);
        // No row had the version read above: it changed or was deleted during the upload.
        if (errorCode(error) !== 'PGRST116') throw error;
        notSaved = true;
        const latest = await fetchTransaction(transactionId, userId, client);
        throw latest ? new TransactionDraftConflictError(latest) : new Error('Transaction not found.');
      }
    }
    await settleReceiptImage(userId, path);
    // Replacing its receipt means the user has seen that it is stored.
    await forgetSave(userId, transactionId);
    if (previous.receipt_image_path && previous.receipt_image_path !== path) await removeUnusedReceiptImage(userId, previous.receipt_image_path, client);
    // An earlier attempt saved, but its reply was lost. Anything different now is a newer edit.
    if (alreadySaved && !transactionMatchesInput(saved, { id: transactionId, ...values })) throw new TransactionDraftConflictError(saved);
    return { previous, saved };
  } catch (error) {
    if (notSaved) await takeBackPhoto(userId, path, state, client);
    throw error;
  } finally {
    releaseReceiptImage(path);
    state.uploading = false;
  }
}

/** Deletes the version the user was looking at, then the photos it used. If there is a newer
 * version, nothing is deleted and that version is returned. A photo that cannot be removed
 * now is retried later. */
export async function deleteTransactionWithReceipt(
  seen: Pick<TransactionWithCategory, 'id' | 'receipt_image_path' | 'updated_at' | 'created_at'>,
  userId: string,
  client: TransactionDataClient = defaultClient,
): Promise<TransactionWithCategory | null> {
  if (seen.receipt_image_path) await watchReceiptImage(userId, seen.receipt_image_path);
  const { data, error } = await client.from('transactions').delete()
    .eq('id', seen.id).eq('user_id', userId).eq('updated_at', seen.updated_at)
    .select('id, receipt_image_path, created_at');
  throwIfError(error);
  const deleted = (data ?? []) as Pick<TransactionWithCategory, 'id' | 'receipt_image_path' | 'created_at'>[];
  if (!deleted.length) {
    const newer = await fetchTransaction(seen.id, userId, client);
    if (newer) return newer;
    // Already gone: an earlier try deleted it although its reply was lost.
  }
  await saveDeleted(userId, seen.id, deleted[0]?.created_at ?? seen.created_at);
  for (const path of new Set([seen, ...deleted].map((row) => row.receipt_image_path))) {
    if (path) await removeUnusedReceiptImage(userId, path, client);
  }
  return null;
}

/** Adds the scanned receipt once. See unseen-saves for how a retry finds its first save. */
export async function saveReceiptTransaction(
  userId: string,
  input: TransactionWriteInput,
  state: ReceiptSaveState,
  readBytes: () => Promise<ArrayBuffer>,
  contentType: string,
  client: TransactionDataClient = defaultClient,
) {
  if (state.uploading) throw new Error('This receipt is already being saved.');
  const path = input.receipt_image_path;
  if (input.id !== state.id || !path) throw new Error('Invalid receipt draft.');
  state.uploading = true;
  state.sent = false;
  // Known from here on, before anything is awaited, so no other entry can miss it.
  const save = openSave(userId, input, { type: 'expense', photo: state.photo });
  try {
    const { id, sure } = await save.decision;
    const own = { ...input, id };
    /** The same receipt is already stored, perhaps with the photo of an earlier try. */
    const isThisReceipt = (row: TransactionWithCategory) => sure && transactionMatchesInput(row, { ...own, receipt_image_path: row.receipt_image_path });
    let saved = await fetchTransaction(id, userId, client);
    if (saved && !isThisReceipt(saved)) throw new TransactionDraftConflictError(saved);
    if (!saved) {
      const unseen = await findUnseenSave(userId, 'expense', input, (other) => fetchTransaction(other, userId, client));
      if (unseen) throw new TransactionDraftConflictError(unseen);
      stopIfCancelled(state);
      await holdReceiptImage(userId, path);
      try {
        await uploadReceiptOnce(path, state, readBytes, contentType, client);
        stopIfCancelled(state);
        await saveSent(userId, id);
        if (state.cancelled) await saveAnswered(userId, id);
        markSent(state);
        saved = await insertWithRecovery(userId, own, client);
      } catch (error) {
        const conflict = error instanceof TransactionDraftConflictError ? error : null;
        // In each of these cases this photo's own insert was certainly not stored.
        if (conflict || databaseRefused(error) || state.cancelled) await takeBackPhoto(userId, path, state, client);
        if (!conflict || !isThisReceipt(conflict.existing)) throw error;
        saved = conflict.existing;
      }
    }
    if (saved.receipt_image_path === path) await settleReceiptImage(userId, path);
    return saved;
  } finally {
    // The image must survive unknown database outcomes; a retry resolves by ID.
    save.close();
    releaseReceiptImage(path);
    state.uploading = false;
  }
}
