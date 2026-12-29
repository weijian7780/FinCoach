import { phoneList } from './phone-list';
import { changedFields, holds, isEmpty } from './reminder-changes';
import type { BillReminder, BillReminderWriteInput } from './types';

// What this phone remembers about reminders whose save was not answered. Such a request may still
// arrive, also after the page was left or the app was closed, so every later save asks here first.

// A request that failed on the phone cannot still arrive after this long.
const ARRIVE_MS = 24 * 60 * 60_000;
const isRecent = ({ since }: { since: number }) => Date.now() - since < ARRIVE_MS;

function withoutLast<T>(list: T[] = [], entry: T): T[] {
  const at = list.map((other) => JSON.stringify(other)).lastIndexOf(JSON.stringify(entry));
  return list.filter((_, index) => index !== at);
}

const isInput = (values: unknown): values is BillReminderWriteInput => {
  const { due_at, title } = (values ?? {}) as Partial<BillReminderWriteInput>;
  return typeof title === 'string' && typeof due_at === 'string';
};

// ---- Edits, switches and deletes ----

/** One of these was sent to this version of a reminder. It can only land while the reminder still
 * has that version, so anything else that is written first makes it harmless. */
export type OpenEdit = {
  id: string;
  version: string;
  /** What the reminder says after it. A delete has none. */
  values?: BillReminderWriteInput;
  since: number;
};

const edits = phoneList<OpenEdit>('unanswered-reminder-edits', (entry) => {
  const { id, since, values, version } = (entry ?? {}) as Partial<OpenEdit>;
  if (typeof id !== 'string' || typeof version !== 'string' || typeof since !== 'number') return null;
  return { id, version, since, ...(isInput(values) && { values }) };
});

export const canStillChange = (open: OpenEdit[], reminder: BillReminder) =>
  open.some((edit) => edit.id === reminder.id && edit.version === reminder.updated_at);

/** The database counts microseconds, which a Date drops. Within one millisecond the texts decide. */
function isNewer(version: string, other: string) {
  const [one, two] = [Date.parse(version), Date.parse(other)];
  return one === two || Number.isNaN(one) || Number.isNaN(two) ? version > other : one > two;
}

async function allOpenEdits(userId: string): Promise<OpenEdit[]> {
  // An earlier version of the app kept the edits of a new reminder together with it.
  const kept = (await adds.read(userId)).flatMap(({ id, since, edits: older = [] }) => older.map((edit) => ({ ...edit, id, since })));
  return [...kept, ...await edits.read(userId)].filter(isRecent);
}
export const openEdits = async (userId: string, id: string) => (await allOpenEdits(userId)).filter((edit) => edit.id === id);

/** Call before the request leaves. `takeBack` is for when it did not leave, or was answered. */
export async function noteEdit(userId: string, { id, updated_at }: BillReminder, values?: BillReminderWriteInput) {
  const edit: OpenEdit = { id, version: updated_at, since: Date.now(), ...(values && { values }) };
  await edits.change(userId, (list) => [...list, edit]);
  return { edit, takeBack: () => edits.change(userId, (list) => withoutLast(list, edit)) };
}

/** This version was read, so nothing that was sent to an older one can land any more. */
export async function forgetOlderEdits(userId: string, reminder: BillReminder) {
  const isOver = (edit: OpenEdit) => edit.id === reminder.id && isNewer(reminder.updated_at, edit.version);
  if ((await edits.read(userId)).some(isOver)) await edits.change(userId, (list) => list.filter((edit) => !isOver(edit)));
}

// ---- New reminders ----

/**
 * New reminders whose result the user has not seen. Trying one again, also from another form or
 * after the app was closed, uses the ID of its first try, and the database accepts an ID only
 * once. It is forgotten when the user has seen it: on the form that saved it, or on the list.
 */
type UnseenAdd = {
  id: string;
  /** The answers of the first try. */
  values: string;
  /** The first try has not left the phone yet. */
  unsent?: boolean;
  /** Answers of later tries that were sent under the same ID. */
  later?: string[];
  /** The newest answers, also when they could not be sent yet. */
  wanted?: string;
  /** It was stored at some time. When it is gone now, somebody has deleted it. */
  found?: boolean;
  /** Only written by an earlier version of the app. */
  edits?: Omit<OpenEdit, 'id' | 'since'>[];
  since: number;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isReadable(values: unknown): values is string {
  if (typeof values !== 'string') return false;
  try { return isInput(JSON.parse(values)); } catch { return false; }
}
const answersOf = (values: string) => JSON.parse(values) as BillReminderWriteInput;

const adds = phoneList<UnseenAdd>('unanswered-reminders', (entry) => {
  const { edits: older, found, id, later, since, unsent, values, wanted } = (entry ?? {}) as Partial<UnseenAdd>;
  if (typeof id !== 'string' || !UUID.test(id) || !isReadable(values) || typeof since !== 'number') return null;
  return {
    id, values, since,
    ...(unsent === true && { unsent }),
    ...(found === true && { found }),
    ...(isReadable(wanted) && { wanted }),
    ...(Array.isArray(later) && { later: later.filter(isReadable) }),
    ...(Array.isArray(older) && { edits: older.filter((edit) => typeof edit?.version === 'string') }),
  };
});

const changeAdd = (userId: string, id: string, change: (add: UnseenAdd) => UnseenAdd) =>
  adds.change(userId, (list) => list.map((add) => (add.id === id ? change(add) : add)));

/** Finds the earlier try of this reminder, or reserves an ID for a new one. In one step, so that two
 * saves at the same moment cannot both start one. */
export async function reserveAdd(userId: string, draftId: string, values: string) {
  let add: UnseenAdd = { id: draftId, values, unsent: true, since: Date.now() };
  await adds.change(userId, (list) => {
    const known = list.find((entry) => entry.id === draftId)
      ?? list.find((entry) => [entry.values, entry.wanted, ...(entry.later ?? [])].includes(values));
    if (known) add = { ...known, wanted: values, since: Date.now() };
    return [...list.filter((entry) => entry.id !== add.id), add];
  }).catch(() => { /* Trouble with this memory must not stop the reminder itself from being saved. */ });
  const tries = [...(add.unsent && !add.found ? [] : [add.values]), ...(add.later ?? [])];
  return { id: add.id, found: add.found === true, tries: tries.map(answersOf) };
}

/** Notes that these answers are about to leave the phone. The result takes that back, for when they
 * did not leave after all or were refused. */
export async function noteTry(userId: string, id: string, values: string) {
  let isFirst = true;
  await adds.change(userId, (list) => {
    const known = list.find((add) => add.id === id);
    isFirst = !known || Boolean(known.unsent);
    const noted: UnseenAdd = isFirst ? { ...known, id, values, unsent: undefined, since: Date.now() } : { ...known!, later: [...(known!.later ?? []), values] };
    return [...list.filter((add) => add.id !== id), noted];
  });
  return async () => {
    await changeAdd(userId, id, (add) => (isFirst ? { ...add, unsent: true } : { ...add, later: withoutLast(add.later, values) }));
    // Nothing else has left the phone under this ID, so it can be let go.
    await adds.change(userId, (list) => list.filter((add) => add.id !== id || !add.unsent || add.later?.length));
  };
}

/** Remember that it was stored, before anything else can go wrong: it must never be added again. */
export const markFound = (userId: string, id: string) => changeAdd(userId, id, (add) => ({ ...add, found: true }));

/** The user has seen how this reminder is saved, or that it is gone. */
export const acknowledgeAdd = (userId: string, id: string) => adds.change(userId, (list) => list.filter((add) => add.id !== id));

/**
 * The list in front of the user shows these reminders, and there are no others. What is settled by
 * that is forgotten, so adding the same one again means a second one. A reminder that still waits
 * for a correction is not settled by showing it without that correction.
 */
export async function acknowledgeShown(userId: string, shown: BillReminder[]) {
  const [open, waiting] = [await allOpenEdits(userId), await adds.read(userId)];
  if (!open.length && !waiting.length) return;
  const rows = new Map(shown.map((reminder) => [reminder.id, reminder]));
  await edits.change(userId, (list) => list.filter((edit) => {
    const row = rows.get(edit.id);
    return isRecent(edit) && row && !isNewer(row.updated_at, edit.version);
  }));
  await adds.change(userId, (list) => list.filter(isRecent).flatMap((add) => {
    const row = rows.get(add.id);
    if (!row) return add.found ? [] : add;
    const correction = add.wanted ? changedFields(answersOf(add.values), answersOf(add.wanted)) : {};
    const isSettled = (isEmpty(correction) || holds(row, correction)) && !canStillChange(open, row);
    return isSettled ? [] : { ...add, found: true };
  }));
}
