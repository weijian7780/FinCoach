import { phoneList } from './phone-list';
import { supabase } from './supabase';
import type { TransactionDataClient } from './transactions';

/**
 * Receipt photos that may end up without a transaction: a failed removal, a lost reply or a
 * scan that was given up. A photo is removed only after the database says no transaction
 * uses it, both right away and on a later visit.
 */
type WatchedImage = { path: string; since: number };

// Long enough for a save that was still travelling when it was given up.
const SETTLE_MS = 10 * 60_000;
const watched = phoneList<WatchedImage>('receipt-image-cleanup', (entry) => {
  const { path, since } = (entry ?? {}) as Partial<WatchedImage>;
  return typeof path === 'string' && path ? { path, since: typeof since === 'number' ? since : 0 } : null;
});
// Photos of a save that is running now, and removals that are still on their way.
const inUse = new Set<string>();
const removing = new Map<string, Promise<unknown>>();

/** Call before a step that could leave this photo without a transaction. */
export function watchReceiptImage(userId: string, path: string) {
  return watched.change(userId, (images) => [...images.filter((image) => image.path !== path), { path, since: Date.now() }]);
}

/** Keeps the photo while a save works with it. Always pair with releaseReceiptImage. */
export async function holdReceiptImage(userId: string, path: string) {
  inUse.add(path);
  await removing.get(path);
  await watchReceiptImage(userId, path);
}

export function releaseReceiptImage(path: string) {
  inUse.delete(path);
}

/** A saved transaction uses this photo, or the photo is gone. */
export function settleReceiptImage(userId: string, path: string) {
  return watched.change(userId, (images) => images.filter((image) => image.path !== path));
}

/** Removes the photo if no transaction uses it. When that is unknown or fails, it stays on
 * the list for a later visit. Never throws. */
export async function removeUnusedReceiptImage(userId: string, path: string, client: TransactionDataClient) {
  try {
    const { data, error } = await client.from('transactions').select('id').eq('user_id', userId).eq('receipt_image_path', path).limit(1);
    if (error || !Array.isArray(data) || inUse.has(path)) return;
    if (!data.length) {
      const removal = client.storage.from('receipts').remove([path]);
      removing.set(path, removal.catch(() => {}));
      const { error: removalError } = await removal;
      if (removalError) return;
    }
    await settleReceiptImage(userId, path);
  } catch { /* Kept on the list. */ } finally { removing.delete(path); }
}

/** Tries the leftovers again. */
export async function cleanUpReceiptImages(userId: string, client = supabase as unknown as TransactionDataClient) {
  for (const { path, since } of await watched.read(userId)) {
    if (!inUse.has(path) && Date.now() - since >= SETTLE_MS) await removeUnusedReceiptImage(userId, path, client);
  }
}
