import { fetchAllRows } from '@/lib/pagination';
import {
  attemptStamp, evidenceOf, isLeaving, noteAttempt, openAttempts, reviewAttempts, settleAttempts,
  type ContributionAttempt, type DeletionAttempt, type EditAttempt, type GoalAttempt, type RemovalAttempt, type SavingsAttempt,
} from '@/lib/savings-attempts';
import { changedGoalFields, confirmedStep, holdsChanges, toSen, type GoalDetail, type GoalField, type SavingsStep } from '@/lib/savings-domain';
import { supabase } from '@/lib/supabase';
import type {
  SavingsContribution,
  SavingsContributionInput,
  SavingsGoal,
  SavingsGoalWriteInput,
} from '@/lib/types';

type QueryResult = { data: unknown; error: unknown; count?: number | null };

type SavingsQuery = PromiseLike<QueryResult> & {
  select: (...args: unknown[]) => SavingsQuery;
  eq: (column: string, value: unknown) => SavingsQuery;
  order: (column: string, options: Record<string, unknown>) => SavingsQuery;
  range: (from: number, to: number) => SavingsQuery;
  insert: (value: Record<string, unknown>) => SavingsQuery;
  update: (value: Record<string, unknown>) => SavingsQuery;
  delete: () => SavingsQuery;
  single: () => Promise<QueryResult>;
  maybeSingle: () => Promise<QueryResult>;
};

export type SavingsDataClient = {
  from: (table: string) => SavingsQuery;
};

const defaultClient = supabase as unknown as SavingsDataClient;

function throwIfError(error: unknown) {
  if (error) throw error;
}

// ---- Reading. These throw when the answer is not complete. ----

export async function fetchSavingsGoals(userId: string, client: SavingsDataClient = defaultClient) {
  return fetchAllRows<SavingsGoal>(() => client
    .from('savings_goals')
    .select('*', { count: 'exact' })
    .eq('user_id', userId)
    .order('deadline', { ascending: true, nullsFirst: false })
    .order('created_at', { ascending: true })
    .order('id', { ascending: true }));
}

export async function fetchSavingsGoal(
  goalId: string,
  userId: string,
  client: SavingsDataClient = defaultClient,
) {
  const { data, error } = await client
    .from('savings_goals')
    .select('*')
    .eq('id', goalId)
    .eq('user_id', userId)
    .maybeSingle();
  throwIfError(error);
  return data as SavingsGoal | null;
}

export async function fetchSavingsContributions(
  goalId: string,
  client: SavingsDataClient = defaultClient,
) {
  return fetchAllRows<SavingsContribution>(() => client
    .from('savings_contributions')
    .select('*', { count: 'exact' })
    .eq('goal_id', goalId)
    .order('contributed_on', { ascending: false })
    .order('created_at', { ascending: false })
    .order('id', { ascending: false }));
}

/** Counts what this phone does with each goal, so that a slow read can tell that it is out of date. */
const activity = new Map<string, number>();
function noteActivity(goalId: string) {
  const count = (activity.get(goalId) ?? 0) + 1;
  activity.set(goalId, count);
  return count;
}

/** The goal with its complete history, or null when it does not exist. The goal is read before and
 * after its history, and both once more if it changed in between. */
export async function fetchGoalDetail(
  goalId: string,
  userId: string,
  client: SavingsDataClient = defaultClient,
): Promise<GoalDetail | null> {
  noteActivity(goalId);
  async function read(): Promise<GoalDetail | null> {
    const before = await fetchSavingsGoal(goalId, userId, client);
    if (!before) return null;
    const contributions = await fetchSavingsContributions(goalId, client);
    const goal = await fetchSavingsGoal(goalId, userId, client);
    if (!goal) return null;
    const total = contributions.reduce((sum, { amount }) => sum + toSen(amount), 0);
    const isConsistent = goal.updated_at === before.updated_at
      && toSen(goal.target_amount) === toSen(before.target_amount)
      && toSen(goal.current_amount) === toSen(before.current_amount)
      && toSen(goal.current_amount) === total;
    return { goal, contributions, isConsistent };
  }
  const detail = await read();
  return detail?.isConsistent === false ? read() : detail;
}

/** Any of these can still take back what a milestone says: a removal, or a deletion or new target
 * that still fits this version of the goal. */
const canUndoStep = (attempt: SavingsAttempt, { id, updated_at }: SavingsGoal) => attempt.goalId === id
  && (attempt.kind === 'remove' || ((attempt.kind === 'delete' || (attempt.kind === 'edit' && 'target_amount' in attempt.changes)) && attempt.version === updated_at));

/** The goal as it is right now, or null when this contribution alone no longer explains its total.
 * Any later read or change of the goal on this phone makes this one start again. Throws when nobody
 * can tell yet: it could not be read, or a change of it is still unconfirmed. */
export async function readConfirmedStep(userId: string, step: SavingsStep, client: SavingsDataClient = defaultClient) {
  const goalId = step.before.id;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const reading = fetchGoalDetail(goalId, userId, client);
    const mine = activity.get(goalId);
    const detail = await reading;
    const { damaged, open } = await openAttempts(userId);
    if (mine !== activity.get(goalId)) continue;
    if (!detail || !confirmedStep(step, detail)) return null;
    if (damaged || open.some((attempt) => canUndoStep(attempt, detail.goal))) throw new Error('A change of this goal is not confirmed yet.');
    return detail.goal;
  }
  throw new Error('The goal is changing too fast to check it.');
}

type GoalRead = GoalDetail | { goal: SavingsGoal };
export type GoalReview = Awaited<ReturnType<typeof reviewAttempts>>;

/** What this read of the goal proves about one unconfirmed change of it. Null means that it is gone.
 * A read that does not add up can have missed a row, so it proves nothing. */
function isProvenBy(read: GoalRead | null, attempt: SavingsAttempt) {
  if (!read) return attempt.kind !== 'create' && attempt.kind !== 'add';
  const history = 'contributions' in read ? read : null;
  if (history && !history.isConsistent) return false;
  if (attempt.kind === 'create') return true;
  if (attempt.kind === 'remove') return history !== null && !history.contributions.some((row) => row.id === attempt.contributionId);
  // Edits and deletions only fit the version they were sent to.
  return (attempt.kind === 'edit' || attempt.kind === 'delete') && read.goal.updated_at !== attempt.version;
}

/**
 * Reads a goal, and settles the unconfirmed changes of it whose end this read proves. An answer can
 * be older than a change, so it only counts for what was noted before it was asked for. When
 * something newer was noted meanwhile, the goal is read again. Only a current read can settle
 * changes. It hands the last edit to the session before storage cleanup, so leaving during cleanup
 * preserves the draft. A closed page receives undefined. `review` is null when the phone could
 * not tell what is unconfirmed, or the goal could not be read.
 */
export async function readGoalAndReview<Read extends GoalRead>(
  userId: string,
  goalId: string,
  read: () => Promise<Read | null | undefined>,
  isCurrent: () => boolean,
  onEditSettled?: (userId: string, goal: SavingsGoal, edit: EditAttempt) => void,
): Promise<{ read: Read | null | undefined; review: GoalReview | null } | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    const known = await openAttempts(userId).then(({ open }) => open.map(({ id }) => id), () => null);
    const answer = await read();
    if (!isCurrent()) return undefined;
    if (!known || answer === undefined) return { read: answer, review: null };
    const isMine = (open: SavingsAttempt) => open.goalId === goalId;
    const review = await reviewAttempts(
      userId,
      (open) => isMine(open) && known.includes(open.id) && isCurrent() && isProvenBy(answer, open),
      (settled, remaining) => {
        const last = settled.findLast((attempt) => attempt.kind === 'edit');
        if (answer && last && !remaining.some((attempt) => isMine(attempt) && attempt.kind === 'edit')) {
          onEditSettled?.(userId, answer.goal, last);
        }
      },
    ).catch(() => null);
    if (!isCurrent()) return undefined;
    const open = review?.open.filter(isMine) ?? [];
    if (attempt < 3 && open.some(({ id }) => !known.includes(id))) continue;
    return { read: answer, review: review && { ...review, open } };
  }
}

// ---- Writing. These never throw and never send a request twice: the result says how it ended. ----

/** 'failed': certainly not saved. 'storage': the phone could not write it down first, so it was not
 * sent. 'missing': the goal is gone. */
type NotSaved = { status: 'failed' | 'storage' | 'missing' };
/** The answer was lost: it may be saved already or still arrive. */
type Unconfirmed<Kind> = { status: 'unconfirmed'; attempt: Kind };
/** A removal or deletion of this goal is not confirmed yet, so nothing was sent. */
type Blocked = { status: 'blocked'; by: RemovalAttempt | DeletionAttempt };
/** Somebody saved something else first, so nothing was written. */
type Changed = { status: 'changed'; latest: SavingsGoal };

export type GoalCreate =
  | { status: 'saved'; goal: SavingsGoal }
  /** The earlier goal, which this one should be separate from, was saved after all. Nothing was sent. */
  | { status: 'arrived'; goal: SavingsGoal }
  | (Changed & { mine?: undefined }) | NotSaved | Unconfirmed<GoalAttempt>;
export type GoalUpdate = { status: 'saved'; goal: SavingsGoal }
  /** `mine` is what the user asked to change, now or in a try that was not confirmed. */
  | (Changed & { mine: GoalField[] })
  | NotSaved | Blocked | Unconfirmed<EditAttempt>;
export type GoalDelete = { status: 'deleted' | 'absent' | 'failed' | 'storage' } | Changed | Blocked | Unconfirmed<DeletionAttempt>;
export type ContributionSave =
  /** `before` is the goal as it was read right before this was added. */
  | { status: 'saved'; contribution: SavingsContribution; before: SavingsGoal }
  /** 'refused': it does not fit the goal as it is now. 'review': an unconfirmed one, or what may be
   * it, is not what the user decided about. Nothing was sent. */
  | { status: 'refused' | 'review' }
  | NotSaved | Blocked
  | Unconfirmed<ContributionAttempt>;
export type ContributionDelete = { status: 'deleted' | 'absent' | 'failed' | 'storage' } | Blocked | Unconfirmed<RemovalAttempt>;

type Options = {
  client?: SavingsDataClient;
  /** False once the user has left the page or the account. Nothing is sent after that. */
  stillOpen?: () => boolean;
};
const always = () => true;

/** A code is an answer from the database. Without one the request may still have arrived. */
function errorCode(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
  return typeof code === 'string' ? code : '';
}

async function send(request: PromiseLike<QueryResult>) {
  let answer: QueryResult;
  try { answer = await request; } catch (error) { answer = { data: null, error }; }
  const code = errorCode(answer.error);
  return { data: answer.data ?? null, code, isLost: answer.data == null && !code };
}

/** The saved goal, null when there is none, or undefined when it could not be read. */
export const lookUpGoal = (goalId: string, userId: string, client: SavingsDataClient = defaultClient) =>
  fetchSavingsGoal(goalId, userId, client).catch(() => undefined);

const isEmpty = (changes: object) => !Object.keys(changes).length;
const idsOf = (attempts: SavingsAttempt[]) => attempts.map(({ id }) => id);
const leavingOf = (attempts: SavingsAttempt[], goalId: string) => attempts.filter(isLeaving).findLast((open) => open.goalId === goalId);
/** Notes a change of a goal that exists. Null when the phone could not, `by` when it has to wait. */
async function noteChange(userId: string, attempt: SavingsAttempt, followsUp?: string[]) {
  const noted = await noteAttempt(userId, attempt, followsUp).catch(() => null);
  return noted && { open: noted.open, blockedBy: noted.blockedBy, by: noted.blockedBy && isLeaving(noted.blockedBy) ? noted.blockedBy : undefined };
}

/** Adds the goal under the ID its form has chosen, once per call. The database accepts an ID only
 * once, so a second try under the same ID can never add a second goal. A goal under a new ID can,
 * so the unconfirmed one that it should be separate from is looked up first. */
export async function createSavingsGoal(
  userId: string,
  goalId: string,
  { deadline, name, target_amount }: SavingsGoalWriteInput,
  { client = defaultClient, separateFrom, stillOpen = always }: Options & { separateFrom?: GoalAttempt } = {},
): Promise<GoalCreate> {
  if (separateFrom) {
    const first = await lookUpGoal(separateFrom.goalId, userId, client);
    if (first === undefined || !stillOpen()) return { status: 'failed' };
    if (first) {
      await settleAttempts(userId, [separateFrom.id]);
      return { status: 'arrived', goal: first };
    }
  }
  const values = { deadline, name, target_amount };
  const attempt: GoalAttempt = { kind: 'create', ...attemptStamp(), goalId, ...values };
  const noted = await noteAttempt(userId, attempt, separateFrom ? [separateFrom.id] : []).catch(() => null);
  if (!noted) return { status: 'storage' };
  if (noted.blockedBy) return { status: 'unconfirmed', attempt: noted.blockedBy as GoalAttempt };
  if (!stillOpen()) {
    await settleAttempts(userId, [attempt.id]);
    return { status: 'failed' };
  }

  const tries = idsOf(noted.open.filter((open) => open.kind === 'create' && open.goalId === goalId));
  const { code, data, isLost } = await send(client.from('savings_goals')
    .insert({ id: goalId, user_id: userId, ...values }).select('*').single());
  // 23505: this ID is taken, so an earlier try has arrived after all.
  const isTaken = code === '23505';
  if (!data && !isLost && !isTaken) {
    // An earlier try under this ID is still open.
    await settleAttempts(userId, [attempt.id]);
    return { status: 'failed' };
  }
  if (separateFrom) await settleAttempts(userId, [separateFrom.id]);
  const saved = data ? data as SavingsGoal : await lookUpGoal(goalId, userId, client);
  if (saved || (saved === null && isTaken)) await settleAttempts(userId, tries);
  if (saved) return isEmpty(changedGoalFields(saved, values)) ? { status: 'saved', goal: saved } : { status: 'changed', latest: saved };
  // Taken and gone again: somebody has deleted it. It is not added again.
  if (saved === null && isTaken) return { status: 'missing' };
  await settleAttempts(userId, tries.filter((id) => id !== attempt.id));
  return { status: 'unconfirmed', attempt };
}

/** Saves what the user changed, and only onto the version they were looking at. So of two tries onto
 * the same version at most one can land. What an unconfirmed try asked for is always written again,
 * also when it says the same as the goal: that makes this version too old for the earlier try. */
export async function updateSavingsGoal(
  seen: SavingsGoal,
  userId: string,
  input: SavingsGoalWriteInput,
  { client = defaultClient, asked: shown = [], stillOpen = always }: Options & {
    /** Fields of the unconfirmed tries that the user saw while deciding. Their notes can be gone by
     * now, because one of them was answered, and that does not take the decision back. */
    asked?: GoalField[];
  } = {},
): Promise<GoalUpdate> {
  const notes = await openAttempts(userId).catch(() => null);
  if (!notes || notes.damaged) return { status: 'storage' };
  const leaving = leavingOf(notes.open, seen.id);
  if (leaving) return { status: 'blocked', by: leaving };
  const isOpen = (open: SavingsAttempt): open is EditAttempt => open.kind === 'edit' && open.goalId === seen.id && open.version === seen.updated_at;
  const asked = notes.open.filter(isOpen).flatMap(({ changes }) => Object.keys(changes) as GoalField[]);
  const changes = changedGoalFields(seen, input, [...shown, ...asked]);
  if (isEmpty(changes)) return { status: 'saved', goal: seen };

  const attempt: EditAttempt = { kind: 'edit', ...attemptStamp(), goalId: seen.id, version: seen.updated_at, changes };
  const noted = await noteChange(userId, attempt);
  if (!noted) return { status: 'storage' };
  if (noted.by) return { status: 'blocked', by: noted.by };
  if (!stillOpen()) {
    await settleAttempts(userId, [attempt.id]);
    return { status: 'failed' };
  }
  noteActivity(seen.id);
  const { data, isLost } = await send(client.from('savings_goals')
    .update({ ...changes, updated_at: new Date().toISOString() })
    .eq('id', seen.id).eq('user_id', userId).eq('updated_at', seen.updated_at).select('*'));
  noteActivity(seen.id);
  if (!data && !isLost) {
    // Refused. That says nothing about an earlier try.
    await settleAttempts(userId, [attempt.id]);
    return { status: 'failed' };
  }
  const [saved] = (data ?? []) as SavingsGoal[];
  const latest = saved ?? await lookUpGoal(seen.id, userId, client);
  if (!saved && (latest === undefined || latest?.updated_at === seen.updated_at)) {
    // What was asked for stays noted until a read shows what the goal says now.
    return isLost ? { status: 'unconfirmed', attempt } : { status: 'failed' };
  }
  // The goal no longer has this version, so nothing that was sent to it can land any more.
  await settleAttempts(userId, idsOf(noted.open.filter(isOpen)));
  if (!latest) return { status: 'missing' };
  return saved || holdsChanges(latest, changes) ? { status: 'saved', goal: latest } : { status: 'changed', latest, mine: Object.keys(changes) as GoalField[] };
}

/** Deletes exactly the version the user confirmed, with its history. */
export async function deleteSavingsGoal(
  seen: SavingsGoal,
  userId: string,
  { client = defaultClient, stillOpen = always }: Options = {},
): Promise<GoalDelete> {
  const attempt: DeletionAttempt = { kind: 'delete', ...attemptStamp(), goalId: seen.id, version: seen.updated_at };
  const noted = await noteChange(userId, attempt);
  if (!noted) return { status: 'storage' };
  if (noted.by) return { status: 'blocked', by: noted.by };
  if (!stillOpen()) {
    await settleAttempts(userId, [attempt.id]);
    return { status: 'failed' };
  }
  noteActivity(seen.id);
  const { data, isLost } = await send(client.from('savings_goals').delete()
    .eq('id', seen.id).eq('user_id', userId).eq('updated_at', seen.updated_at).select('id'));
  noteActivity(seen.id);
  const isDeleted = Array.isArray(data) && data.length > 0;
  const isRefused = !data && !isLost;
  const latest = isDeleted ? null : isRefused ? undefined : await lookUpGoal(seen.id, userId, client);
  if (latest === null) {
    // Nothing that was on its way to this goal matters any more.
    await settleAttempts(userId, idsOf(noted.open.filter((open) => open.goalId === seen.id)));
    return { status: isDeleted || isLost ? 'deleted' : 'absent' };
  }
  const isNewer = latest !== undefined && latest.updated_at !== seen.updated_at;
  if (isLost && !isNewer) return { status: 'unconfirmed', attempt };
  await settleAttempts(userId, [attempt.id]);
  return isNewer ? { status: 'changed', latest } : { status: 'failed' };
}

/** Adds one contribution to the goal as it is right now. It is sent once, and only after the phone
 * has written it down. While one is unconfirmed no other one is sent, unless the user `decided` so,
 * and the last read shows exactly what they decided about. */
export async function addSavingsContribution(
  userId: string,
  goalId: string,
  input: SavingsContributionInput,
  { client = defaultClient, decided = '', stillOpen = always }: Options & {
    /** The evidence that the user saw when they decided to add this one as well. */
    decided?: string;
  } = {},
): Promise<ContributionSave> {
  const detail = await fetchGoalDetail(goalId, userId, client).catch(() => undefined);
  if (detail === null) return { status: 'missing' };
  if (!detail) return { status: 'failed' };
  const before = detail.goal;
  const left = toSen(before.target_amount) - toSen(before.current_amount);
  if (!detail.isConsistent) return { status: 'refused' };
  const notes = await openAttempts(userId).catch(() => null);
  if (!notes || notes.damaged) return { status: 'storage' };
  const leaving = leavingOf(notes.open, goalId);
  if (leaving) return { status: 'blocked', by: leaving };
  const earlier = notes.open.filter((open) => open.kind === 'add').filter((open) => open.goalId === goalId);
  if (evidenceOf(earlier, detail.contributions) !== decided) return { status: 'review' };
  if (toSen(input.amount) > left) return { status: 'refused' };

  const values = { amount: input.amount, contributed_on: input.contributed_on, note: input.note?.trim() || null };
  const attempt: ContributionAttempt = {
    kind: 'add', ...attemptStamp(), goalId, ...values, newestId: Math.max(0, ...detail.contributions.map(({ id }) => id)),
  };
  const followsUp = idsOf(earlier);
  const noted = await noteChange(userId, attempt, followsUp);
  if (!noted) return { status: 'storage' };
  if (noted.by) return { status: 'blocked', by: noted.by };
  if (noted.blockedBy) return { status: 'review' };
  if (!stillOpen()) {
    await settleAttempts(userId, [attempt.id]);
    return { status: 'failed' };
  }
  noteActivity(goalId);
  const { data, isLost } = await send(client.from('savings_contributions')
    .insert({ goal_id: goalId, ...values }).select('*').single());
  noteActivity(goalId);
  if (isLost) {
    await settleAttempts(userId, followsUp);
    return { status: 'unconfirmed', attempt };
  }
  // A refused one changes nothing about the earlier ones.
  await settleAttempts(userId, [attempt.id, ...(data ? followsUp : [])]);
  return data ? { status: 'saved', contribution: data as SavingsContribution, before } : { status: 'refused' };
}

export async function deleteSavingsContribution(
  userId: string,
  { amount, contributed_on, goal_id: goalId, id, note }: SavingsContribution,
  { client = defaultClient, stillOpen = always }: Options = {},
): Promise<ContributionDelete> {
  const attempt: RemovalAttempt = { kind: 'remove', ...attemptStamp(), goalId, contributionId: id, amount, contributed_on, note };
  const noted = await noteChange(userId, attempt);
  if (!noted) return { status: 'storage' };
  if (noted.by) return { status: 'blocked', by: noted.by };
  if (!stillOpen()) {
    await settleAttempts(userId, [attempt.id]);
    return { status: 'failed' };
  }
  noteActivity(goalId);
  const { data, isLost } = await send(client.from('savings_contributions').delete()
    .eq('id', id).eq('goal_id', goalId).select('id'));
  noteActivity(goalId);
  if (isLost) {
    const saved = await send(client.from('savings_contributions').select('id').eq('id', id).eq('goal_id', goalId));
    // One that is still there can still be removed by the request that was not answered.
    if (!Array.isArray(saved.data) || saved.data.length) return { status: 'unconfirmed', attempt };
  }
  await settleAttempts(userId, [attempt.id]);
  if (isLost) return { status: 'deleted' };
  return { status: !Array.isArray(data) ? 'failed' : data.length ? 'deleted' : 'absent' };
}
