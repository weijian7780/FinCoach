import { phoneList } from './phone-list';
import type { TransactionWithCategory, TransactionWriteInput } from './types';

/**
 * New transactions whose result the user has not seen: still saving, or reported as failed
 * although the database may have kept them, or may still receive them. Trying the same
 * purchase again uses the ID of that first save. The database accepts an ID only once, so
 * whichever of the two arrives first, and however late the other is, there is one record.
 * A save is forgotten once the user has seen its result, so real repeat purchases still work.
 * There is no time limit: only a save that never arrived is dropped, a day later.
 */
type UnseenSave = {
  id: string;
  /** The forms that use this ID, and the photos and amounts they were saved with. */
  drafts: string[];
  photos: string[];
  money: string[];
  since: number;
};
type EntryType = 'expense' | 'income';
type Purchase = Pick<TransactionWriteInput, 'id' | 'amount' | 'transaction_date'>;
type RunningSave = { userId: string; money: string; id: Promise<string>; decidedId?: string };

// A request that failed on the phone cannot still arrive after this long.
const ARRIVE_MS = 24 * 60 * 60_000;

// A stored ID is sent to the database, which refuses anything else and would block every new save.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isTransactionId = (id: unknown): id is string => typeof id === 'string' && UUID.test(id);

const texts = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
const together = (list: string[], value: string | null | undefined) => (value ? [...new Set([...list, value])] : list);

const saves = phoneList<UnseenSave>('unseen-saves', (entry) => {
  // The first version stored one `photo` and no amounts.
  const { id, since, photo, drafts, photos, money } = (entry ?? {}) as Record<string, unknown>;
  if (!isTransactionId(id)) return null;
  return { id, drafts: texts(drafts).filter(isTransactionId), photos: together(texts(photos), typeof photo === 'string' ? photo : null), money: texts(money), since: typeof since === 'number' ? since : Date.now() };
});
// In the order they started. Kept outside the phone's list so that a save is known from its first moment.
const running = new Set<RunningSave>();

/** The same amount on the same date is the same purchase until the user has seen how it ended.
 * The shop's name is left out, because a scanned and a typed name are seldom equal. */
const moneyOf = (type: EntryType | undefined, purchase: Purchase) =>
  `${type ?? 'any'}|${Number(purchase.amount).toFixed(2)}|${purchase.transaction_date}`;

function isSameMoney(one: string, other: string) {
  const [oneType, ...oneRest] = one.split('|');
  const [otherType, ...otherRest] = other.split('|');
  return oneRest.join() === otherRest.join() && (oneType === otherType || oneType === 'any' || otherType === 'any');
}

/**
 * Call before the first wait of adding a transaction, and `close` when it has stopped.
 * `id` is the one to save with. `sure` is false when only the amount and date say that it
 * is the same purchase as an earlier save, so the user has to confirm it.
 */
export function openSave(userId: string, purchase: Purchase, { type, photo }: { type?: EntryType; photo?: string | null } = {}) {
  const money = moneyOf(type, purchase);
  // Only earlier saves count, so two saves can never take each other's ID.
  const earlier = [...running].filter((save) => save.userId === userId && isSameMoney(save.money, money)).at(-1);

  async function decide() {
    const known = await saves.read(userId);
    const own = known.find((save) => save.id === purchase.id || save.drafts.includes(purchase.id))
      ?? (photo ? known.filter((save) => save.photos.includes(photo)).at(-1) : undefined);
    const similar = own ? undefined : known.filter((save) => save.money.some((other) => isSameMoney(other, money))).at(-1);
    const id = own?.id ?? (earlier ? await earlier.id : similar?.id) ?? purchase.id;
    await saves.change(userId, (list) => {
      const before = list.find((save) => save.id === id);
      return [...list.filter((save) => save.id !== id), {
        id,
        drafts: together(before?.drafts ?? [], purchase.id),
        photos: together(before?.photos ?? [], photo),
        money: together(before?.money ?? [], money),
        since: Date.now(),
      }];
    });
    return { id, sure: id === purchase.id || Boolean(own) };
  }

  // Trouble with this memory must never stop the purchase itself from being saved.
  const decision = decide().catch(() => ({ id: purchase.id, sure: true }));
  const save: RunningSave = { userId, money, id: decision.then(({ id }) => { save.decidedId = id; return id; }) };
  running.add(save);
  return { decision, close: () => { running.delete(save); } };
}

/** The user has seen how this save ended. */
export function forgetSave(userId: string, id: string) {
  return saves.change(userId, (list) => {
    const seen = list.filter((save) => save.id === id || save.drafts.includes(id));
    // A first try that is still hanging must not claim the next real purchase.
    for (const save of running) if (save.userId === userId && seen.some((known) => known.id === save.decidedId)) running.delete(save);
    return list.filter((save) => !seen.includes(save));
  });
}

/** The ID an unseen save of this same photo already uses. */
export async function unseenSaveOfPhoto(userId: string, photo: string) {
  return (await saves.read(userId)).filter((save) => save.photos.includes(photo)).at(-1)?.id ?? null;
}

/** A stored transaction from another unseen save with the same type, amount and date. */
export async function findUnseenSave(
  userId: string,
  type: EntryType,
  purchase: Purchase,
  fetchSaved: (id: string) => Promise<TransactionWithCategory | null>,
) {
  const money = moneyOf(type, purchase);
  for (const save of await saves.read(userId)) {
    if (save.id === purchase.id || save.drafts.includes(purchase.id)) continue;
    const knownMoney = save.money.length > 0;
    if (knownMoney && !save.money.some((other) => isSameMoney(other, money))) continue;
    const saved = await fetchSaved(save.id);
    // Without a remembered amount, the stored transaction tells whether it is the same one.
    if (saved && saved.category.type === type && (knownMoney || isSameMoney(moneyOf(type, saved), money))) return saved;
  }
  return null;
}

/**
 * Adds that have left the phone and were not answered yet. If the user deletes such a
 * transaction, a copy of the request that is still travelling could add it again, because
 * the deletion frees its ID. `deleted` is the creation time of the row the user deleted. It is
 * kept, without a time limit, until the database shows that no late copy is left or can come.
 */
type SentSave = { id: string; waiting: number; since: number; deleted?: string };
type StoredRow = { id: string; created_at: string; updated_at?: string };

const sent = phoneList<SentSave>('sent-saves', (entry) => {
  const { id, waiting, since, deleted } = (entry ?? {}) as Partial<SentSave>;
  return isTransactionId(id) && typeof waiting === 'number' && typeof since === 'number' ? { id, waiting, since, ...(typeof deleted === 'string' && { deleted }) } : null;
});

/** Call before the request leaves. Saving under this ID again also ends an earlier deletion of it. */
export function saveSent(userId: string, id: string) {
  return sent.change(userId, (list) => [...list.filter((save) => save.id !== id),
    { id, waiting: (list.find((save) => save.id === id)?.waiting ?? 0) + 1, since: Date.now() }]);
}

/** The database answered this request, or it never left. */
export function saveAnswered(userId: string, id: string) {
  return sent.change(userId, (list) => list
    .map((save) => (save.id === id ? { ...save, waiting: save.waiting - 1 } : save))
    .filter((save) => save.waiting > 0 || save.deleted !== undefined));
}

/** The user deleted this transaction, or a late copy of it was removed. The first time counts. */
export async function saveDeleted(userId: string, id: string, createdAt: string) {
  await forgetSave(userId, id);
  await sent.change(userId, (list) => list.map((save) => (save.id === id ? { ...save, deleted: save.deleted ?? createdAt } : save)));
}

/** This row is wanted again, for example because it was edited on another phone. */
export function keepLateCopy(userId: string, id: string) {
  return sent.change(userId, (list) => list.filter((save) => save.id !== id));
}

/** By more than a rounding of the same moment. */
const isLater = (time: string, other: string) => Date.parse(time) - Date.parse(other) > 1000;

/** Added by a late request after the user deleted it. Such a row is created after the deleted
 * one, while a row restored from a backup keeps its old time. A copy that somebody has edited
 * since is wanted. Amount, shop and date never decide this. */
const isLateCopy = (row: StoredRow, travelling: SentSave[]) =>
  travelling.some((save) => save.id === row.id && save.deleted !== undefined && isLater(row.created_at, save.deleted))
  && !(row.updated_at && isLater(row.updated_at, row.created_at));

/** The late copies among these rows. Only reads, so any part of the transactions may be given. */
export async function lateCopies<T extends StoredRow>(userId: string, rows: T[]): Promise<T[]> {
  const travelling = await sent.read(userId);
  return travelling.length ? rows.filter((row) => isLateCopy(row, travelling)) : [];
}

/** The rows that count for the user. Every reader of transactions uses this, so that lists,
 * reports and exports agree even while a late copy could not be removed yet. */
export async function withoutLateCopies<T extends StoredRow>(userId: string, rows: T[]): Promise<T[]> {
  const late = await lateCopies(userId, rows);
  return late.length ? rows.filter((row) => !late.includes(row)) : rows;
}

/**
 * Forgets what is settled. Needs all stored transactions of this account, because a missing
 * row is taken as proof: a save that never arrived is dropped a day later, and a deletion once
 * no late copy is stored and none can still arrive.
 */
export async function settleSaves(userId: string, stored: StoredRow[]) {
  const [unseen, travelling] = [await saves.read(userId), await sent.read(userId)];
  if (!unseen.length && !travelling.length) return;
  const rows = new Map(stored.map((row) => [row.id, row]));
  const isOver = (since: number) => Date.now() - since >= ARRIVE_MS;
  const isOpen = (save: SentSave) => {
    const row = rows.get(save.id);
    if (save.deleted !== undefined && row && isLateCopy(row, [save])) return true;
    return save.waiting > 0 && !isOver(save.since);
  };
  if (unseen.some((save) => isOver(save.since) && !rows.has(save.id))) await saves.change(userId, (list) => list.filter((save) => !isOver(save.since) || rows.has(save.id)));
  if (!travelling.every(isOpen)) await sent.change(userId, (list) => list.filter(isOpen));
}
