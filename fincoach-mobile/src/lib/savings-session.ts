import { currentSignIn } from './export-files';
import type { EditAttempt } from './savings-attempts';
import { lostChanges, type SavingsStep } from './savings-domain';
import type { SavingsGoal, SavingsGoalWriteInput } from './types';

/**
 * What the savings pages remember while the app is open, so that closing one page and opening
 * another loses nothing. Only for the person who is signed in: after a sign-out, also of the same
 * person, nothing of it is used. Unconfirmed requests are not here, but in savings-attempts.
 */
type Entry = { userId: string; signIn: number; goalId: string };
export type GoalChanges = Partial<SavingsGoalWriteInput>;
type Draft = Entry & { changes: GoalChanges | null };

let steps: (Entry & { step: SavingsStep })[] = [];
let drafts: Draft[] = [];
let news: (Entry & { text: string })[] = [];

const entry = (userId: string, goalId: string): Entry => ({ userId, goalId, signIn: currentSignIn() });
const isOurs = (userId: string) => (other: Entry) => other.userId === userId && other.signIn === currentSignIn();
const isOf = (userId: string, goalId: string) => (other: Entry) => isOurs(userId)(other) && other.goalId === goalId;

// ---- Saved contributions whose milestone could not be checked yet. A restart may miss an alert,
// but never sends a wrong one. ----

export function keepStep(userId: string, step: SavingsStep) {
  steps.push({ ...entry(userId, step.before.id), step });
}

/** Hands each waiting step of this goal out once. */
export function takeSteps(userId: string, goalId: string): SavingsStep[] {
  const mine = steps.filter(isOf(userId, goalId));
  steps = steps.filter(isOurs(userId)).filter((other) => !mine.includes(other));
  return mine.map(({ step }) => step);
}

// ---- What the user last asked to change in a goal, when it was not saved. It is kept until they
// save again or discard it, and is never sent by itself. ----

export function keepDraft(userId: string, goalId: string, changes: GoalChanges) {
  dropDraft(userId, goalId);
  if (Object.keys(changes).length) drafts.push({ ...entry(userId, goalId), changes });
}

/** Each Save replaces the previous draft. If a draft already exists when a pending edit
 * settles, it came from a later Save that was refused and has no pending record of its own. */
export function rememberSettledEdit(userId: string, goal: SavingsGoal, edit: EditAttempt) {
  if (drafts.find(isOf(userId, goal.id))?.changes) return;
  const remaining = lostChanges(goal, [edit.changes]);
  if (remaining) keepDraft(userId, goal.id, remaining);
  else dropDraft(userId, goal.id);
}

/** Recheck against each version. Once a field matches, a later change to it belongs to the
 * saved goal and must not be undone by restoring the remaining fields. */
export function openDraft(userId: string, goal: SavingsGoal, pending: EditAttempt[] = []) {
  const kept = drafts.find(isOf(userId, goal.id));
  if (!kept?.changes) return null;
  // Keeping today's value is still a decision while an older edit can replace it.
  if (pending.some((edit) => edit.goalId === goal.id && edit.version === goal.updated_at)) return kept.changes;
  const lost = lostChanges(goal, [kept.changes]);
  if (lost) kept.changes = lost;
  else dropDraft(userId, goal.id);
  return lost;
}

export function dropDraft(userId: string, goalId: string) {
  drafts = drafts.filter((other) => other.signIn === currentSignIn() && (other.userId !== userId || other.goalId !== goalId));
}

/** Reserve this draft until the request ends. Discard, deletion and replacement all remove
 * that exact entry, so a late refusal cannot put it back, even for the same account. */
export function replaceDraft(userId: string, goalId: string) {
  dropDraft(userId, goalId);
  const request: Draft = { ...entry(userId, goalId), changes: null };
  drafts.push(request);
  return (changes: GoalChanges | null) => {
    if (!isOurs(userId)(request) || !drafts.includes(request)) return;
    if (changes) keepDraft(userId, goalId, changes);
    else dropDraft(userId, goalId);
  };
}

// ---- How something ended after its page was closed. The next page of this goal tells it once. ----

export function keepNews(userId: string, goalId: string, text: string) {
  if (text) news.push({ ...entry(userId, goalId), text });
}

export function takeNews(userId: string, goalId: string) {
  const mine = news.filter(isOf(userId, goalId));
  news = news.filter(isOurs(userId)).filter((other) => !mine.includes(other));
  return mine.map(({ text }) => text).join(' ');
}
