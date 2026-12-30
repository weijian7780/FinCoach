import { fetchReminder, type AlertDataClient } from './alerts';
import { isAlreadySent, timingProblem, type TimingProblem } from './alerts-domain';
import { changedFields, compareReminder, holds, isEmpty, isSchedule, type ReminderAnswer } from './reminder-changes';
import { canStillChange, forgetOlderEdits, markFound, noteEdit, noteTry, openEdits, reserveAdd, type OpenEdit } from './reminder-memory';
import { supabase } from './supabase';
import type { BillReminder, BillReminderWriteInput } from './types';

// Every function here reports how a save ended and never throws. Four rules hold for every write:
// it goes only to a version that was read; the phone remembers it until it is answered; the account
// and the clock are checked right before it with nothing awaited in between; and a lost answer is
// never called a failure, nor a success while an older request can still change the result.

type NotSaved = {
  /** 'failed': this was certainly not saved. 'unconfirmed': the answer was lost, so it may be saved
   * already or still arrive. */
  status: 'failed' | 'unconfirmed';
};
/** Somebody changed the same things first, so nothing was written. `kept` is what the user changed. */
type Changed = { status: 'changed'; latest: BillReminder; kept: ReminderAnswer[] };
type Saved = { status: 'saved'; reminder: BillReminder };
/** Its time has passed already, so the user has to choose another one. Nothing was written. */
type Late = { status: 'late'; problem: TimingProblem };

export type ReminderSaveResult = Saved | { status: 'missing' } | Changed | Late | NotSaved;
export type ReminderDeleteResult = { status: 'deleted' | 'failed' | 'unconfirmed' } | { status: 'changed'; latest: BillReminder };
export type ReminderSwitchResult = Saved | { status: 'missing' | 'failed' | 'unconfirmed' } | { status: 'changed'; latest: BillReminder };

type Options = {
  client?: AlertDataClient;
  /** False once the user has left the screen or the account. Nothing more is written after that. */
  stillOpen?: () => boolean;
};

const defaultClient = supabase as unknown as AlertDataClient;
const always = () => true;

/** A code is an answer from the database. Without one the request may still have arrived. */
function errorCode(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
  return typeof code === 'string' ? code : '';
}

type Answer = { data: unknown; error: unknown };
async function send(request: PromiseLike<Answer>): Promise<Answer> {
  try { return await request; } catch (error) { return { data: null, error }; }
}

/** The saved reminder, null when there is none, or undefined when it could not be read. */
const lookUp = (id: string, userId: string, client: AlertDataClient) => fetchReminder(id, userId, client).catch(() => undefined);

// ---- Editing ----

/** Writes what the user asked for onto the saved reminder, unless somebody else changed the same
 * things. A change to something else, for example the date the scheduled job moved, is kept.
 * `versions` are what the form started from, and `open` the earlier requests that may have landed. */
async function bringUpToDate(
  saved: BillReminder,
  input: BillReminderWriteInput,
  versions: BillReminderWriteInput[],
  open: OpenEdit[],
  userId: string,
  { client = defaultClient, stillOpen = always }: Options,
): Promise<ReminderSaveResult> {
  let latest = saved;
  let kept: ReminderAnswer[] = [];
  const bases = [...versions, ...open.flatMap((edit) => edit.values ?? [])];
  const pending = [...open];
  const seen = (reminder: BillReminder) => { void forgetOlderEdits(userId, reminder); return reminder; };
  const changed = (reminder: BillReminder): ReminderSaveResult => ({ status: 'changed', latest: seen(reminder), kept });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { answers, clash, mine } = compareReminder(bases, latest, input);
    kept = answers;
    if (clash) return changed(latest);
    // An older request can still reach this version. Writing anything makes it too old for that.
    if (isEmpty(mine) && !canStillChange(pending, latest)) return { status: 'saved', reminder: seen(latest) };

    const { edit, takeBack } = await noteEdit(userId, latest, input);
    // Renaming or pausing plans nothing, so then the time does not matter.
    const planned = { ...latest, ...mine };
    const isOpen = stillOpen();
    const problem = planned.enabled && Object.keys(mine).some(isSchedule) ? timingProblem(planned) : null;
    if (!isOpen || problem) {
      await takeBack();
      return isOpen && problem ? { status: 'late', problem } : { status: 'failed' };
    }
    const { data, error } = await send(client.from('reminders').update(isEmpty(mine) ? { title: latest.title } : mine)
      .eq('id', latest.id).eq('user_id', userId).eq('updated_at', latest.updated_at).select('*').maybeSingle());
    const isLost = Boolean(error) && !errorCode(error);
    if (!isLost) void takeBack();
    if (data) return { status: 'saved', reminder: seen(data as BillReminder) };
    if (error && !isLost) return { status: 'failed' };
    if (isLost) {
      pending.push(edit);
      bases.push(input);
    }

    const next = await lookUp(latest.id, userId, client);
    if (next === undefined) return { status: pending.length ? 'unconfirmed' : 'failed' };
    if (next === null) return { status: 'missing' };
    if (isLost) {
      const after = compareReminder(bases, next, input);
      if (after.clash) return changed(next);
      return isEmpty(after.mine) && !canStillChange(pending, next) ? { status: 'saved', reminder: seen(next) } : { status: 'unconfirmed' };
    }
    latest = next;
  }
  return changed(latest);
}

/** Saves what the user changed since `seen`, the reminder they were looking at. When an earlier
 * request for it was not answered, the saved reminder is read first: it may have landed, and saving
 * the form unchanged then still means that the reminder should say what the form says. */
export async function editReminder(
  seen: BillReminder,
  input: BillReminderWriteInput,
  userId: string,
  options: Options = {},
): Promise<ReminderSaveResult> {
  const open = await openEdits(userId, seen.id);
  const saved = open.length ? await lookUp(seen.id, userId, options.client ?? defaultClient) : seen;
  if (saved === undefined) return { status: 'unconfirmed' };
  if (saved === null) return { status: 'missing' };
  return bringUpToDate(saved, input, [seen], open, userId, options);
}

// ---- Adding ----

/** Adds a reminder once. `id` in the result is the one to use when the same form tries again. Call
 * acknowledgeAdd when the user has seen the result. */
export async function addReminder(
  userId: string,
  draftId: string,
  input: BillReminderWriteInput,
  options: Options = {},
): Promise<ReminderSaveResult & { id: string }> {
  const { client = defaultClient, stillOpen = always } = options;
  const values = { type: 'bill', ...input, title: input.title.trim() };
  const text = JSON.stringify(values);
  const { found, id, tries } = await reserveAdd(userId, draftId, text);

  /** An earlier try did arrive. Only what the user corrected since then is written onto it. */
  const continueWith = async (saved: BillReminder, sentTries: BillReminderWriteInput[]): Promise<ReminderSaveResult & { id: string }> => {
    if (!found) await markFound(userId, id);
    const open = await openEdits(userId, id);
    const { answers, clash, mine, theirs } = compareReminder([...sentTries, ...open.flatMap((edit) => edit.values ?? [])], saved, input);
    // The scheduled job has sent it since, which changes nothing about what the user asked for.
    const wasSent = theirs.join() === 'enabled' && isAlreadySent(saved);
    if (clash || (isEmpty(mine) && theirs.length && !wasSent)) return { id, status: 'changed', latest: saved, kept: answers };
    return { id, ...await bringUpToDate(saved, input, sentTries, open, userId, options) };
  };

  if (tries.length || found) {
    const saved = await lookUp(id, userId, client);
    if (saved === undefined) return { id, status: 'unconfirmed' };
    if (saved) return continueWith(saved, tries);
    // It was there before, so somebody has deleted it. Adding it again would undo that.
    if (found) return { id, status: 'missing' };
  }
  const takeBack = await noteTry(userId, id, text);
  const isOpen = stillOpen();
  const problem = input.enabled ? timingProblem(input) : null;
  if (!isOpen || problem) {
    await takeBack();
    return isOpen && problem ? { id, status: 'late', problem } : { id, status: 'failed' };
  }
  const { data, error } = await send(client.from('reminders').insert({ id, user_id: userId, ...values }).select('*').single());
  if (data) {
    // Nobody is there to see the result, so a later try has to know that it was stored.
    if (!stillOpen()) await markFound(userId, id);
    return { id, status: 'saved', reminder: data as BillReminder };
  }
  const code = errorCode(error);
  if (code) await takeBack();
  // 23505: this ID is taken, so an earlier try has arrived after all.
  const isTaken = code === '23505';
  if (code && !isTaken) return { id, status: 'failed' };
  if (isTaken) await markFound(userId, id);
  const saved = await lookUp(id, userId, client);
  if (saved) return continueWith(saved, isTaken && tries.length ? tries : [...tries, values as BillReminderWriteInput]);
  return { id, status: saved === null && isTaken ? 'missing' : 'unconfirmed' };
}

// ---- Switching and deleting ----

export type ReminderSwitch = { enabled: boolean; lead_days?: number };

const inputFrom = ({ amount, due_at, enabled, lead_days, recurrence, recurrence_anchor_day, title }: BillReminder): BillReminderWriteInput =>
  ({ amount, due_at, enabled, lead_days, recurrence, recurrence_anchor_day, title });

/** Turns the reminder the user was looking at on or off, and returns it as it is saved. When its
 * schedule was changed meanwhile, or its time has passed, nothing is written and the user decides. */
export async function switchReminder(
  seen: BillReminder,
  wanted: ReminderSwitch,
  userId: string,
  { client = defaultClient, stillOpen = always }: Options = {},
): Promise<ReminderSwitchResult> {
  const open = await openEdits(userId, seen.id);
  let latest = seen;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { takeBack } = await noteEdit(userId, latest, inputFrom({ ...latest, ...wanted }));
    const isOpen = stillOpen();
    if (!isOpen || (wanted.enabled && timingProblem({ ...latest, ...wanted }))) {
      await takeBack();
      if (!isOpen) return { status: 'failed' };
      break;
    }
    const { data, error } = await send(client.from('reminders').update(wanted)
      .eq('id', seen.id).eq('user_id', userId).eq('updated_at', latest.updated_at).select('*').maybeSingle());
    const isLost = Boolean(error) && !errorCode(error);
    if (!isLost) void takeBack();
    if (data) {
      void forgetOlderEdits(userId, data as BillReminder);
      return { status: 'saved', reminder: data as BillReminder };
    }
    if (error && !isLost) return { status: 'failed' };
    const saved = await lookUp(seen.id, userId, client);
    if (saved === undefined) return { status: isLost ? 'unconfirmed' : 'failed' };
    if (saved === null) return { status: 'missing' };
    // The same version: this request or an older one may still arrive, whatever it says now.
    if (isLost && saved.updated_at === latest.updated_at) return { status: 'unconfirmed' };
    if (holds(saved, wanted) && !canStillChange(open, saved)) return { status: 'saved', reminder: saved };
    latest = saved;
    if (isLost || Object.keys(changedFields(seen, saved)).some((field) => field !== 'enabled' && isSchedule(field))) break;
  }
  return { status: 'changed', latest };
}

/** Deletes exactly the version the user confirmed. A newer one is never deleted, because nobody
 * can tell from the reminder whether the scheduled job or a person has moved it. */
export async function removeReminder(
  seen: BillReminder,
  userId: string,
  { client = defaultClient, stillOpen = always }: Options = {},
): Promise<ReminderDeleteResult> {
  const { takeBack } = await noteEdit(userId, seen);
  if (!stillOpen()) {
    await takeBack();
    return { status: 'failed' };
  }
  const { data, error } = await send(client.from('reminders').delete()
    .eq('id', seen.id).eq('user_id', userId).eq('updated_at', seen.updated_at).select('id'));
  const isLost = Boolean(error) && !errorCode(error);
  if (!isLost) void takeBack();
  if (Array.isArray(data) && data.length) return { status: 'deleted' };
  if (error && !isLost) return { status: 'failed' };
  const saved = await lookUp(seen.id, userId, client);
  if (saved === undefined) return { status: 'unconfirmed' };
  if (saved === null) return { status: 'deleted' };
  // The same version: the request may still arrive.
  return saved.updated_at === seen.updated_at ? { status: 'unconfirmed' } : { status: 'changed', latest: saved };
}

// ---- Saves that finish after the user has left the screen ----

const listeners = new Set<{ userId: string; refresh: () => void }>();

/** Runs `refresh` when a save of this account finished although its screen was closed already. */
export function onLateSave(userId: string, refresh: () => void) {
  const listener = { userId, refresh };
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const announceLateSave = (userId: string) => listeners.forEach((listener) => { if (listener.userId === userId) listener.refresh(); });
