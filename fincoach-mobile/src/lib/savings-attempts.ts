import AsyncStorage from '@react-native-async-storage/async-storage';

import { isoDateToLocalDate, parseAmount, toSen } from './savings-domain';
import type { SavingsContribution, SavingsGoalWriteInput } from './types';

/**
 * Savings changes whose answer never came back: each may be done already, still arrive, or be lost.
 * They are written down before they are sent and stay until a read proves how they ended, or the
 * user decides. Nothing on the phone may guess, because two equal payments can both be meant.
 *
 * Unlike the other lists on this phone, this one never hides a storage problem. Reading and noting
 * throw, so that no money is sent that a restart would forget, and an unreadable list is never
 * taken for an empty one. A damaged list is left exactly as it is until the user decides.
 */
type Attempt<Kind extends string, Values> = Values & {
  kind: Kind;
  id: string;
  goalId: string;
  since: number;
  /** A backup may have been restored since, so old entries may be back. */
  restored?: boolean;
};
export type GoalAttempt = Attempt<'create', SavingsGoalWriteInput>;
export type ContributionAttempt = Attempt<'add', Pick<SavingsContribution, 'amount' | 'contributed_on' | 'note'> & {
  /** The newest contribution right before this one was sent. IDs only go up, so no older one is it. */
  newestId: number;
}>;
export type RemovalAttempt = Attempt<'remove', Pick<SavingsContribution, 'amount' | 'contributed_on' | 'note'> & { contributionId: number }>;
/** Edits and deletions can only land while the goal still has this version. */
export type EditAttempt = Attempt<'edit', { version: string; changes: Partial<SavingsGoalWriteInput> }>;
export type DeletionAttempt = Attempt<'delete', { version: string }>;
export type SavingsAttempt = GoalAttempt | EditAttempt | ContributionAttempt | RemovalAttempt | DeletionAttempt;

/** A removal or deletion that can still arrive. Until it is settled, nothing else may change its goal. */
export const isLeaving = (attempt: SavingsAttempt): attempt is RemovalAttempt | DeletionAttempt => attempt.kind === 'remove' || attempt.kind === 'delete';

/** How removals and deletions ended that a read has settled. */
export const describeLeavingEnd = (settled: SavingsAttempt[]) => [
  settled.some(({ kind }) => kind === 'remove') && 'The contribution was removed.',
  settled.some(({ kind }) => kind === 'delete') && 'This goal was changed meanwhile, so it was not deleted.',
].filter(Boolean).join(' ');

export const attemptStamp = () => ({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, since: Date.now() });

// What is stored here is shown and sent again, so every value has to follow the rules of the forms.
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isTextOrNull = (value: unknown) => value === null || typeof value === 'string';
const isId = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
const isMoney = (value: unknown) => typeof value === 'number' && (parseAmount(String(value)) ?? 0) > 0;
// Also a day that has passed: a goal may keep its old deadline.
const isDay = (value: unknown) => typeof value === 'string' && isoDateToLocalDate(value) !== null;

const GOAL_FIELDS: Record<keyof SavingsGoalWriteInput, (value: unknown) => boolean> = {
  name: (value) => typeof value === 'string' && value.trim() !== '' && value.trim().length <= 100,
  target_amount: isMoney,
  deadline: (value) => value === null || isDay(value),
};
const isGoalField = (field: string): field is keyof SavingsGoalWriteInput => Object.hasOwn(GOAL_FIELDS, field);

function areChanges(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([field, answer]) => isGoalField(field) && GOAL_FIELDS[field](answer));
}

function isAttempt(entry: unknown): entry is SavingsAttempt {
  const values = (entry ?? {}) as Record<string, unknown>;
  if (!isText(values.id) || !isText(values.goalId) || typeof values.since !== 'number' || Number.isNaN(new Date(values.since).getTime())) return false;
  switch (values.kind) {
    case 'create': return Object.keys(GOAL_FIELDS).every((field) => isGoalField(field) && GOAL_FIELDS[field](values[field]));
    case 'edit': return isText(values.version) && areChanges(values.changes);
    case 'delete': return isText(values.version);
    case 'add':
    case 'remove': return isMoney(values.amount) && isDay(values.contributed_on) && isTextOrNull(values.note)
      && isId(values.kind === 'add' ? values.newestId : values.contributionId);
    default: return false;
  }
}

/** What is settled although the phone could not store that yet. It is tried again with the next use. */
const settled = new Map<string, Set<string>>();
let turn: Promise<unknown> = Promise.resolve();
const storageKey = (userId: string) => `fincoach:unconfirmed-savings:${userId}`;

/** One at a time, so that no change is lost to another one. */
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const next = turn.then(job);
  turn = next.catch(() => {});
  return next;
}

async function read(userId: string) {
  const text = await AsyncStorage.getItem(storageKey(userId));
  let entries: unknown = [];
  try { if (text !== null) entries = JSON.parse(text); } catch { entries = null; }
  const stored = Array.isArray(entries) ? entries.filter(isAttempt) : [];
  // Something was noted here that can no longer be read, so a change may be missing from the list.
  const damaged = !Array.isArray(entries) || stored.length < entries.length;
  return { stored, damaged, open: stored.filter(({ id }) => !settled.get(userId)?.has(id)) };
}

/** `list` never contains what is settled, so once it is stored there is nothing left to tidy up. */
async function write(userId: string, list: SavingsAttempt[]) {
  if (list.length) await AsyncStorage.setItem(storageKey(userId), JSON.stringify(list));
  else await AsyncStorage.removeItem(storageKey(userId));
  settled.delete(userId);
}

/** `damaged`: a part of the list cannot be read. Nothing is written over it, and nothing new can be
 * noted, until the user has decided with forgetDamaged. */
export type OpenAttempts = { open: SavingsAttempt[]; damaged: boolean };

/** Everything that is still unconfirmed, oldest first. Throws when the phone cannot tell. */
export function openAttempts(userId: string): Promise<OpenAttempts> {
  return inTurn(async () => {
    const { damaged, open, stored } = await read(userId);
    if (!damaged && open.length !== stored.length) await write(userId, open).catch(() => { /* Tried again next time. */ });
    return { damaged, open };
  });
}

/** Call before the request leaves. `open` is everything that was open at that moment, this one
 * included. `blockedBy` is another one that has to be settled first, except the ones the user
 * decided to follow up; then nothing was noted. Throws when it could not be stored. */
export function noteAttempt(userId: string, attempt: SavingsAttempt, followsUp: string[] = []): Promise<{ open: SavingsAttempt[]; blockedBy?: SavingsAttempt }> {
  return inTurn(async () => {
    const { damaged, open } = await read(userId);
    if (damaged) throw new Error('A part of the unconfirmed savings changes cannot be read.');
    const blocks = (other: SavingsAttempt) => {
      if (attempt.kind === 'create') return other.kind === 'create' && other.goalId !== attempt.goalId;
      return other.goalId === attempt.goalId && (isLeaving(other) || (attempt.kind === 'add' && other.kind === 'add'));
    };
    const blockedBy = open.findLast((other) => blocks(other) && !followsUp.includes(other.id));
    if (blockedBy) return { open, blockedBy };
    await write(userId, [...open, attempt]);
    return { open: [...open, attempt] };
  });
}

/** Settles the open ones that `isProven`, in one step with looking at the list. Throws when the
 * phone cannot tell what is open. When it only cannot store the result, just that is tried again. */
export function reviewAttempts(
  userId: string,
  isProven: (attempt: SavingsAttempt) => boolean,
  beforeRemoval?: (proven: SavingsAttempt[], remaining: SavingsAttempt[]) => void,
) {
  return inTurn(async () => {
    const { damaged, open } = await read(userId);
    const proven = open.filter(isProven);
    const rest = open.filter((attempt) => !proven.includes(attempt));
    if (proven.length) {
      // The page can close while storage is being updated. Hand off the result in this same turn.
      beforeRemoval?.(proven, rest);
      settled.set(userId, new Set([...settled.get(userId) ?? [], ...proven.map(({ id }) => id)]));
      if (!damaged) await write(userId, rest).catch(() => { /* Tried again next time. */ });
    }
    return { damaged, settled: proven, open: rest };
  });
}

/** The end of exactly these is known, or the user decided. Never by a description: something newer
 * that looks the same may have been noted since. Never throws, and is tried again when it has to be. */
export async function settleAttempts(userId: string, ids: string[]) {
  settled.set(userId, new Set([...settled.get(userId) ?? [], ...ids]));
  await openAttempts(userId).catch(() => {});
}

/** The user has checked their savings and goes on without what cannot be read. What can be read
 * stays. Throws when it could not be stored. */
export function forgetDamaged(userId: string) {
  return inTurn(async () => { await write(userId, (await read(userId)).open); });
}

/** A restored backup can bring back entries that look like an unconfirmed one. */
export async function markRestored(userId: string) {
  await inTurn(async () => {
    const { damaged, open } = await read(userId);
    if (open.length && !damaged) await write(userId, open.map((attempt) => ({ ...attempt, restored: true })));
  }).catch(() => {});
}

/** Contributions that may be this one. Only the user can say whether one really is. */
export function possibleMatches(attempt: ContributionAttempt, contributions: SavingsContribution[]) {
  return contributions.filter((row) => row.id > attempt.newestId
    && toSen(row.amount) === toSen(attempt.amount)
    && row.contributed_on === attempt.contributed_on
    && (row.note?.trim() || null) === attempt.note);
}

/**
 * What the user sees when they decide about unconfirmed contributions: which tries are open, and
 * which entries may be them. When this is not the same any more, the decision is no longer about
 * what is there, so it has to be made again. Empty when nothing is open.
 */
export function evidenceOf(attempts: ContributionAttempt[], contributions: SavingsContribution[]) {
  return attempts.map((attempt) => [
    attempt.id, attempt.restored ? 'restored' : '',
    ...possibleMatches(attempt, contributions).map(({ created_at, id }) => `${id} ${created_at}`).sort(),
  ].join('|')).join('\n');
}
