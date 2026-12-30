import {
  addSavingsContribution,
  createSavingsGoal,
  deleteSavingsContribution,
  deleteSavingsGoal,
  fetchGoalDetail,
  fetchSavingsContributions,
  fetchSavingsGoal,
  fetchSavingsGoals,
  readGoalAndReview,
  updateSavingsGoal,
  type SavingsDataClient,
} from '@/lib/savings';
import type { ContributionAttempt } from '@/lib/savings-attempts';
import type { SavingsGoal } from '@/lib/types';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const phone = vi.hoisted(() => new Map<string, string>());
/** The next reads or writes of the phone's own storage fail. */
const broken = vi.hoisted(() => ({ reads: 0, writes: 0 }));
vi.mock('@/lib/supabase', () => ({ supabase: {} }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => { if (broken.reads-- > 0) throw new Error('unreadable'); return phone.get(key) ?? null; },
    setItem: async (key: string, value: string) => { if (broken.writes-- > 0) throw new Error('storage full'); phone.set(key, value); },
    removeItem: async (key: string) => { if (broken.writes-- > 0) throw new Error('storage full'); phone.delete(key); },
  },
}));

// Complete journeys with lost answers and two phones are tested on the real screens, in
// components/savings/savings-screens.test.tsx. These tests are about the requests themselves.

const goalId = '89b5e0f2-9e3e-4a20-9d78-f0d5c3de4e84';

const goal: SavingsGoal = {
  id: goalId,
  user_id: 'user-1',
  name: 'Laptop',
  target_amount: 3000,
  current_amount: 500,
  deadline: '2026-12-01',
  created_at: '2026-07-01T00:00:00Z',
  updated_at: '2026-07-01T00:00:00Z',
};
const contribution = { id: 3, goal_id: goalId, amount: 500, contributed_on: '2026-07-12', note: null, created_at: '2026-07-12T10:00:00Z' };

type Answer = { data?: unknown; error?: unknown; count?: number };
const offline = { data: null, error: { message: 'TypeError: Network request failed', code: '' } };
const refused = { data: null, error: { message: 'permission denied', code: '42501' } };

/** Gives the answers in order, and the last one again after that. */
function createClient(...answers: Answer[]) {
  const next = () => { const { count, data = null, error = null } = (answers.length > 1 ? answers.shift() : answers[0]) ?? {}; return { data, error, count: count ?? (Array.isArray(data) ? data.length : null) }; };
  const builder: Record<string, ReturnType<typeof vi.fn>> & {
    then?: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => Promise<unknown>;
  } = {};
  for (const method of ['select', 'eq', 'order', 'range', 'insert', 'update', 'delete']) builder[method] = vi.fn(() => builder);
  for (const method of ['single', 'maybeSingle']) builder[method] = vi.fn(async () => next());
  builder.then = (resolve, reject) => Promise.resolve(next()).then(resolve, reject);
  const from = vi.fn(() => builder);
  return { builder, from, client: { from } as unknown as SavingsDataClient };
}

beforeEach(() => { vi.useRealTimers(); phone.clear(); broken.reads = broken.writes = 0; });

describe('reading', () => {
  test('lists goals for the signed-in owner by deadline and creation order, with a tie-breaker', async () => {
    const { builder, client, from } = createClient({ data: [goal] });

    await expect(fetchSavingsGoals('user-1', client)).resolves.toEqual([goal]);

    expect(from).toHaveBeenCalledWith('savings_goals');
    expect(builder.select).toHaveBeenCalledWith('*', { count: 'exact' });
    expect(builder.eq).toHaveBeenCalledWith('user_id', 'user-1');
    expect(builder.order.mock.calls).toEqual([
      ['deadline', { ascending: true, nullsFirst: false }],
      ['created_at', { ascending: true }],
      ['id', { ascending: true }],
    ]);
  });

  test('fetches one goal by both goal id and owner id', async () => {
    const { builder, client } = createClient({ data: goal });

    await expect(fetchSavingsGoal(goalId, 'user-1', client)).resolves.toEqual(goal);

    expect(builder.eq.mock.calls).toEqual([['id', goalId], ['user_id', 'user-1']]);
    expect(builder.maybeSingle).toHaveBeenCalledOnce();
  });

  test('lists the contribution history newest first, with a tie-breaker', async () => {
    const { builder, client } = createClient({ data: [contribution] });

    await expect(fetchSavingsContributions(goalId, client)).resolves.toEqual([contribution]);

    expect(builder.eq).toHaveBeenCalledWith('goal_id', goalId);
    expect(builder.order.mock.calls).toEqual([
      ['contributed_on', { ascending: false }],
      ['created_at', { ascending: false }],
      ['id', { ascending: false }],
    ]);
  });

  test('never returns a part of the history as if it were all of it', async () => {
    const page = { data: [contribution], count: 2 };
    await expect(fetchSavingsContributions(goalId, createClient(page, { data: [], count: 2 }).client)).rejects.toThrow('incomplete');
    await expect(fetchSavingsContributions(goalId, createClient(page, { data: [{ ...contribution, id: 2 }], count: 3 }).client)).rejects.toThrow('changed while loading');
    await expect(fetchSavingsContributions(goalId, createClient(page, refused).client)).rejects.toBe(refused.error);
  });

  test('passes an error on instead of returning an empty list', async () => {
    const error = new Error('RLS denied');
    await expect(fetchSavingsGoals('user-1', createClient({ error }).client)).rejects.toBe(error);
  });

  test('reads a goal once more when it changed around its history, and says when it still does not add up', async () => {
    const newer = { ...goal, updated_at: '2026-07-02T00:00:00Z' };
    const history = { data: [contribution] };
    const settled = createClient({ data: goal }, history, { data: newer }, { data: newer }, history, { data: newer });
    await expect(fetchGoalDetail(goalId, 'user-1', settled.client)).resolves.toMatchObject({ goal: newer, isConsistent: true });
    const wrong = createClient({ data: goal }, { data: [] }, { data: goal }, { data: goal }, { data: [] }, { data: goal });
    await expect(fetchGoalDetail(goalId, 'user-1', wrong.client)).resolves.toMatchObject({ isConsistent: false });
    expect(wrong.from).toHaveBeenCalledTimes(6);
  });

  test('adds the history up in whole sen', async () => {
    const parts = [0.1, 0.2].map((amount, id) => ({ ...contribution, id, amount }));
    const { client } = createClient({ data: { ...goal, current_amount: 0.3 } }, { data: parts }, { data: { ...goal, current_amount: 0.3 } });
    await expect(fetchGoalDetail(goalId, 'user-1', client)).resolves.toMatchObject({ isConsistent: true });
  });
});

describe('saving a goal', () => {
  const input = { name: 'Laptop', target_amount: 3000, deadline: '2026-12-01' };

  test('creates it without a balance, also when a wider object is passed', async () => {
    const { builder, client } = createClient({ data: goal });
    const copied = { ...goal, current_amount: 20 };

    await createSavingsGoal('user-1', goalId, copied, { client });

    expect(builder.insert).toHaveBeenCalledWith({ id: goalId, user_id: 'user-1', ...input });
  });

  test('does not add a goal again that was saved and then deleted', async () => {
    const taken = { data: null, error: { code: '23505' } };
    await expect(createSavingsGoal('user-1', goalId, input, { client: createClient(taken, { data: null }).client })).resolves.toEqual({ status: 'missing' });
  });

  test('remembers a goal that is not confirmed, and adds no other one before it is settled', async () => {
    await expect(createSavingsGoal('user-1', goalId, input, { client: createClient(offline).client })).resolves.toMatchObject({
      status: 'unconfirmed', attempt: { kind: 'create', goalId, ...input },
    });
    const other = createClient({ data: goal });
    await expect(createSavingsGoal('user-1', 'another-id', input, { client: other.client })).resolves.toMatchObject({ status: 'unconfirmed', attempt: { goalId } });
    expect(other.builder.insert).not.toHaveBeenCalled();
    await expect(createSavingsGoal('user-2', 'another-id', input, { client: other.client })).resolves.toMatchObject({ status: 'saved' });
    // A refusal of the second try says nothing about the first one.
    await expect(createSavingsGoal('user-1', goalId, input, { client: createClient(refused).client })).resolves.toEqual({ status: 'failed' });
    expect(phone.size).toBe(1);
    // The first one arrived after all, so the second try finds its ID taken.
    const taken = { data: null, error: { code: '23505' } };
    await expect(createSavingsGoal('user-1', goalId, input, { client: createClient(taken, { data: goal }).client })).resolves.toEqual({ status: 'saved', goal });
    expect(phone.size).toBe(0);
  });

  test('updates only the changed fields, and only the version that was read', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-12T10:00:00Z'));
    const { builder, client } = createClient({ data: [{ ...goal, name: 'New laptop' }] });

    await expect(updateSavingsGoal(goal, 'user-1', { ...goal, name: 'New laptop' }, { client })).resolves.toMatchObject({ status: 'saved' });

    expect(builder.update).toHaveBeenCalledWith({ name: 'New laptop', updated_at: '2026-07-12T10:00:00.000Z' });
    expect(builder.eq.mock.calls).toEqual([['id', goalId], ['user_id', 'user-1'], ['updated_at', goal.updated_at]]);
  });

  test('writes nothing when nothing was changed', async () => {
    const { client, from } = createClient();
    await expect(updateSavingsGoal(goal, 'user-1', goal, { client })).resolves.toEqual({ status: 'saved', goal });
    expect(from).not.toHaveBeenCalled();
  });

  test.each([
    ['refused', [refused], 'failed'],
    ['lost, and it still has the same version', [offline, { data: goal }], 'unconfirmed'],
    ['lost, and it cannot be read', [offline, offline], 'unconfirmed'],
    ['lost, and it is gone', [offline, { data: null }], 'missing'],
    ['too late for this version', [{ data: [] }, { data: { ...goal, target_amount: 1, updated_at: 'newer' } }], 'changed'],
  ] as [string, Answer[], string][])('an update that was %s', async (_, answers, status) => {
    await expect(updateSavingsGoal(goal, 'user-1', { ...goal, name: 'Trip' }, { client: createClient(...answers).client })).resolves.toMatchObject({ status });
    expect(phone.size).toBe(status === 'unconfirmed' ? 1 : 0);
  });

  test('writes again what an unconfirmed update asked for, so that it can never land later', async () => {
    const same = { data: goal };
    await updateSavingsGoal(goal, 'user-1', { ...goal, target_amount: 3500 }, { client: createClient(offline, same).client });
    // The next try is not confirmed either, and asks for something else.
    await expect(updateSavingsGoal(goal, 'user-1', { ...goal, name: 'Trip' }, { client: createClient(offline, same).client })).resolves.toMatchObject({
      status: 'unconfirmed', attempt: { changes: { name: 'Trip', target_amount: 3000 } },
    });
    // A refusal says nothing about the first two.
    await expect(updateSavingsGoal(goal, 'user-1', goal, { client: createClient(refused).client })).resolves.toEqual({ status: 'failed' });
    // Nothing matched, but nobody knows what the goal says now, so nothing is forgotten.
    await expect(updateSavingsGoal(goal, 'user-1', goal, { client: createClient({ data: [] }, offline).client })).resolves.toEqual({ status: 'failed' });
    const { builder, client } = createClient({ data: [{ ...goal, updated_at: 'newer' }] });
    await expect(updateSavingsGoal(goal, 'user-1', goal, { client })).resolves.toMatchObject({ status: 'saved' });
    expect(builder.update).toHaveBeenCalledWith({ name: 'Laptop', target_amount: 3000, updated_at: expect.any(String) });
    expect(phone.size).toBe(0);
  });

  test('says what the user asked for when another change was first', async () => {
    const newer = { ...goal, target_amount: 3500, updated_at: 'newer' };
    await updateSavingsGoal(goal, 'user-1', { ...goal, target_amount: 3500 }, { client: createClient(offline, { data: goal }).client });
    // It landed after all, but the user has changed their mind since.
    await expect(updateSavingsGoal(goal, 'user-1', goal, { client: createClient({ data: [] }, { data: newer }).client })).resolves.toEqual({
      status: 'changed', latest: newer, mine: ['target_amount'],
    });
    expect(phone.size).toBe(0);
  });

  test('sends no update that the phone could not write down first', async () => {
    broken.writes = 1;
    const { client, from } = createClient({ data: [goal] });
    await expect(updateSavingsGoal(goal, 'user-1', { ...goal, name: 'Trip' }, { client })).resolves.toEqual({ status: 'storage' });
    broken.reads = 1;
    await expect(updateSavingsGoal(goal, 'user-1', goal, { client })).resolves.toEqual({ status: 'storage' });
    expect(from).not.toHaveBeenCalled();
  });

  test('looks up the first goal right before a separate one is sent', async () => {
    const first = { kind: 'create' as const, id: 'first', goalId, since: 1, ...input };
    phone.set('fincoach:unconfirmed-savings:user-1', JSON.stringify([first]));
    const unknown = createClient(offline);
    await expect(createSavingsGoal('user-1', 'second-id', input, { client: unknown.client, separateFrom: first })).resolves.toEqual({ status: 'failed' });
    expect(unknown.builder.insert).not.toHaveBeenCalled();
    expect(phone.size).toBe(1);
    const arrived = createClient({ data: goal });
    await expect(createSavingsGoal('user-1', 'second-id', input, { client: arrived.client, separateFrom: first })).resolves.toEqual({ status: 'arrived', goal });
    expect(arrived.builder.insert).not.toHaveBeenCalled();
    expect(phone.size).toBe(0);
  });

  test('deletes only the version the user confirmed', async () => {
    const { builder, client } = createClient({ data: [{ id: goalId }] });
    await expect(deleteSavingsGoal(goal, 'user-1', { client })).resolves.toEqual({ status: 'deleted' });
    expect(builder.eq.mock.calls).toEqual([['id', goalId], ['user_id', 'user-1'], ['updated_at', goal.updated_at]]);
  });

  test.each([
    ['refused', [refused], 'failed'],
    ['too late, because it was gone', [{ data: [] }, { data: null }], 'absent'],
    ['too late, because it changed', [{ data: [] }, { data: { ...goal, updated_at: 'newer' } }], 'changed'],
    ['lost, and it is still there', [offline, { data: goal }], 'unconfirmed'],
    ['lost, and it is gone', [offline, { data: null }], 'deleted'],
  ] as [string, Answer[], string][])('a deletion that was %s', async (_, answers, status) => {
    await expect(deleteSavingsGoal(goal, 'user-1', { client: createClient(...answers).client })).resolves.toMatchObject({ status });
  });
});

describe('saving a contribution', () => {
  const read = [{ data: goal }, { data: [contribution] }, { data: goal }];
  const input = { amount: 50, contributed_on: '2026-07-12', note: ' Part-time pay ' };

  test('adds its own fields without duplicating user ownership', async () => {
    const { builder, client } = createClient(...read, { data: { id: 4 } });

    await expect(addSavingsContribution('user-1', goalId, input, { client })).resolves.toEqual({ status: 'saved', contribution: { id: 4 }, before: goal });

    expect(builder.insert).toHaveBeenCalledWith({ goal_id: goalId, amount: 50, contributed_on: '2026-07-12', note: 'Part-time pay' });
    expect(phone.size).toBe(0);
  });

  test('sends nothing once the user has left', async () => {
    const { builder, client } = createClient(...read);
    await expect(addSavingsContribution('user-1', goalId, input, { client, stillOpen: () => false })).resolves.toEqual({ status: 'failed' });
    expect(builder.insert).not.toHaveBeenCalled();
    expect(phone.size).toBe(0);
  });

  /** The app starts again and only has what the phone has stored. */
  async function restart() {
    vi.resetModules();
    const notes = await import('@/lib/savings-attempts');
    return { ...await import('@/lib/savings'), ...notes, openAttempts: async (userId: string) => (await notes.openAttempts(userId)).open };
  }

  test('sends no other one while the last is not confirmed, also not after a restart, and per account', async () => {
    const first = createClient(...read, offline);
    await expect(addSavingsContribution('user-1', goalId, input, { client: first.client })).resolves.toMatchObject({
      status: 'unconfirmed', attempt: { kind: 'add', goalId, amount: 50, note: 'Part-time pay', newestId: 3 },
    });
    const app = await restart();
    const second = createClient(...read, { data: { id: 5 } });
    await expect(app.addSavingsContribution('user-1', goalId, { ...input, amount: 70 }, { client: second.client })).resolves.toEqual({ status: 'review' });
    expect(second.builder.insert).not.toHaveBeenCalled();
    expect(await app.openAttempts('user-2')).toEqual([]);
    const [attempt] = await app.openAttempts('user-1') as ContributionAttempt[];
    const decided = app.evidenceOf([attempt], [contribution]);
    // The user decided to add it again. While that is refused, the first one stays open.
    await expect(app.addSavingsContribution('user-1', goalId, input, { client: createClient(...read, refused).client, decided })).resolves.toEqual({ status: 'refused' });
    expect(await app.openAttempts('user-1')).toEqual([attempt]);
    await expect(app.addSavingsContribution('user-1', goalId, input, { client: createClient(...read, { data: { id: 6 } }).client, decided })).resolves.toMatchObject({ status: 'saved' });
    expect(phone.size).toBe(0);
  });

  test('sends no money that the phone could not write down first', async () => {
    broken.writes = 1;
    const { builder, client } = createClient(...read, offline);
    await expect(addSavingsContribution('user-1', goalId, input, { client })).resolves.toEqual({ status: 'storage' });
    expect(builder.insert).not.toHaveBeenCalled();
    const again = createClient(...read, { data: { id: 4 } });
    await expect(addSavingsContribution('user-1', goalId, input, { client: again.client })).resolves.toMatchObject({ status: 'saved' });
    expect(again.builder.insert).toHaveBeenCalledOnce();
  });

  test('never takes a list it could not read for an empty one', async () => {
    await addSavingsContribution('user-1', goalId, input, { client: createClient(...read, offline).client });
    const app = await restart();
    broken.reads = 2;
    await expect(app.openAttempts('user-1')).rejects.toThrow('unreadable');
    const blocked = createClient(...read, { data: { id: 5 } });
    await expect(app.addSavingsContribution('user-1', goalId, input, { client: blocked.client })).resolves.toEqual({ status: 'storage' });
    expect(blocked.builder.insert).not.toHaveBeenCalled();
    // Once the storage works again, the entry is still there.
    expect(await app.openAttempts('user-1')).toMatchObject([{ kind: 'add', amount: 50 }]);
  });

  test('tries only the tidying again when that failed after a confirmed save', async () => {
    const app = await restart();
    const { builder, client } = createClient(...read, { data: { id: 4 } });
    builder.single.mockImplementationOnce(async () => { broken.writes = 2; return { data: { id: 4 }, error: null }; });
    await expect(app.addSavingsContribution('user-1', goalId, input, { client })).resolves.toMatchObject({ status: 'saved' });
    expect(phone.size).toBe(1);
    // Settled already, although the phone still has it.
    expect(await app.openAttempts('user-1')).toEqual([]);
    expect(phone.size).toBe(1);
    expect(await app.openAttempts('user-1')).toEqual([]);
    expect(phone.size).toBe(0);
    expect(builder.insert).toHaveBeenCalledOnce();
  });

  test('adds one again only while there is exactly what the user decided about', async () => {
    const { evidenceOf, openAttempts, markRestored } = await import('@/lib/savings-attempts');
    await addSavingsContribution('user-1', goalId, input, { client: createClient(...read, offline).client });
    const adds = async () => (await openAttempts('user-1')).open as ContributionAttempt[];
    const match = { ...contribution, id: 4, amount: 50, note: 'Part-time pay' };
    const full = { ...goal, current_amount: 550 };
    const now = [{ data: full }, { data: [match, contribution] }, { data: full }];
    const send = (decided: string, answers: Answer[]) => {
      const { builder, client } = createClient(...answers);
      return addSavingsContribution('user-1', goalId, input, { client, decided }).then(({ status }) => ({ status, sent: builder.insert.mock.calls.length }));
    };
    const nothingThere = evidenceOf(await adds(), [contribution]);
    // It arrived since. The same amount alone never says that this is it, so the user looks again.
    expect(await send(nothingThere, now)).toEqual({ status: 'review', sent: 0 });
    const seen = evidenceOf(await adds(), [match, contribution]);
    // A restore, or another entry in its place, is something new to look at too.
    expect(evidenceOf(await adds(), [{ ...match, created_at: 'later' }])).not.toBe(seen);
    await markRestored('user-1');
    expect(await send(seen, now)).toEqual({ status: 'review', sent: 0 });
    expect(await send(evidenceOf(await adds(), [match]), [...now, { data: { id: 5 } }])).toEqual({ status: 'saved', sent: 1 });
    // The first try is settled now, so the old decision is about nothing any more.
    expect(await send(seen, now)).toEqual({ status: 'review', sent: 0 });
  });

  describe('a damaged list on the phone', () => {
    const key = 'fincoach:unconfirmed-savings:user-1';
    const add = { kind: 'add', id: 'good', goalId, since: 1, amount: 50, contributed_on: '2026-07-12', note: null, newestId: 3 };
    test.each([
      ['cut short', JSON.stringify([add]).slice(0, -1), []],
      ['no list', '{}', []],
      ['partly readable', JSON.stringify([add, { ...add, id: 'bad', newestId: undefined }]), ['good']],
      ['from an unknown version', JSON.stringify([add, { ...add, kind: 'other' }]), ['good']],
      ['without a changed field', JSON.stringify([{ kind: 'edit', id: 'x', goalId, since: 1, version: 'v', changes: {} }]), []],
      ['partly an edit that breaks a rule', JSON.stringify([{ kind: 'edit', id: 'x', goalId, since: 1, version: 'v', changes: { name: null } }, add]), ['good']],
    ])('that is %s is kept, and blocks every save until the user decides', async (_, text, kept) => {
      phone.set(key, text);
      const notes = await import('@/lib/savings-attempts');
      const ids = async () => { const { damaged, open } = await notes.openAttempts('user-1'); return { damaged, ids: open.map(({ id }) => id) }; };
      expect(await ids()).toEqual({ damaged: true, ids: kept });
      const { builder, client } = createClient(...read, { data: { id: 4 } });
      await expect(addSavingsContribution('user-1', goalId, input, { client })).resolves.toEqual({ status: 'storage' });
      await expect(updateSavingsGoal(goal, 'user-1', { ...goal, name: 'Trip' }, { client })).resolves.toEqual({ status: 'storage' });
      await expect(createSavingsGoal('user-1', 'new-id', { name: 'Trip', target_amount: 1, deadline: null }, { client })).resolves.toEqual({ status: 'storage' });
      await expect(deleteSavingsContribution('user-1', contribution, { client })).resolves.toEqual({ status: 'storage' });
      await expect(deleteSavingsGoal(goal, 'user-1', { client })).resolves.toEqual({ status: 'storage' });
      for (const method of ['insert', 'update', 'delete']) expect(builder[method]).not.toHaveBeenCalled();
      await notes.markRestored('user-1');
      expect(phone.get(key)).toBe(text);
      // The phone has to store the decision too.
      broken.writes = 1;
      await expect(notes.forgetDamaged('user-1')).rejects.toThrow('storage full');
      expect(phone.get(key)).toBe(text);
      await notes.forgetDamaged('user-1');
      expect(await ids()).toEqual({ damaged: false, ids: kept });
    });

    const edit = { kind: 'edit', id: 'x', goalId, since: 1, version: 'v' };
    const create = { kind: 'create', id: 'x', goalId, since: 1, name: 'Trip', target_amount: 100, deadline: null };
    test.each([
      ...[null, 5, '', '   ', 'a'.repeat(101)].map((name) => ({ ...edit, changes: { name } })),
      ...['150', null, 0, -5, 1.234, 1e21].map((target_amount) => ({ ...edit, changes: { target_amount } })),
      ...['tomorrow', '2026-02-30', '', 5].map((deadline) => ({ ...edit, changes: { deadline } })),
      { ...edit, changes: { name: 'Trip', current_amount: 5 } }, { ...edit, changes: { toString: 'x' } }, { ...edit, changes: ['name'] }, { ...edit, changes: 'name' }, { ...edit, version: '' },
      { ...create, name: '' }, { ...create, target_amount: '100' }, { ...create, deadline: undefined }, { ...create, since: 1e300 }, { ...create, id: '' },
      { ...add, amount: 0 }, { ...add, contributed_on: '2026-13-01' }, { ...add, note: 5 }, { ...add, newestId: 1.5 }, { ...add, kind: 'remove' }, null, 'add', [],
    ])('sees that %j is damaged', async (entry) => {
      phone.set(key, JSON.stringify([entry]));
      expect(await (await import('@/lib/savings-attempts')).openAttempts('user-1')).toEqual({ damaged: true, open: [] });
    });
    test.each([
      { ...edit, changes: { deadline: '2020-01-01' } }, { ...edit, changes: { deadline: null } }, { ...edit, changes: { name: 'Trip', target_amount: 9_999_999_999.99 } },
      create, { ...create, deadline: '2020-02-29' }, { ...add, restored: true }, { ...add, kind: 'remove', contributionId: 3 }, { ...add, newestId: 0, note: '' }, { kind: 'delete', id: 'x', goalId, since: 1, version: 'v' },
    ])('accepts %j', async (entry) => {
      phone.set(key, JSON.stringify([entry]));
      expect(await (await import('@/lib/savings-attempts')).openAttempts('user-1')).toEqual({ damaged: false, open: [entry] });
    });

    test('keeps what was settled meanwhile settled', async () => {
      const text = JSON.stringify([add, { ...add, id: 'bad', amount: 'x' }]);
      phone.set(key, text);
      const notes = await import('@/lib/savings-attempts');
      await notes.settleAttempts('user-1', ['good']);
      expect(phone.get(key)).toBe(text);
      await notes.forgetDamaged('user-1');
      expect(phone.size).toBe(0);
    });
  });

  describe('what a read of the goal proves', () => {
    const key = 'fincoach:unconfirmed-savings:user-1';
    const stamp = { goalId, since: 1 };
    const removal = { kind: 'remove', id: 'removal', ...stamp, contributionId: 3, amount: 500, contributed_on: '2026-07-12', note: null };
    const deletion = { kind: 'delete', id: 'deletion', ...stamp, version: 'old' };
    const edit = { kind: 'edit', id: 'edit', ...stamp, version: 'old', changes: { name: 'Trip' } };
    const all = [removal, deletion, edit];
    type Answer = Awaited<ReturnType<Parameters<typeof readGoalAndReview>[2]>>;
    const stored = () => (JSON.parse(phone.get(key) ?? '[]') as { id: string }[]).map(({ id }) => id);
    const note = (...entries: object[]) => phone.set(key, JSON.stringify(entries));

    test.each([
      ['a read that does not add up', { goal, contributions: [], isConsistent: false }, []],
      ['a newer goal without the contribution', { goal, contributions: [], isConsistent: true }, ['removal', 'deletion', 'edit']],
      ['the same goal', { goal: { ...goal, updated_at: 'old' }, contributions: [contribution], isConsistent: true }, []],
      // Without the history nobody can tell about a removal.
      ['a newer goal without its history', { goal }, ['deletion', 'edit']],
      ['no goal', null, ['removal', 'deletion', 'edit']],
      ['no answer', undefined, []],
    ] as [string, Answer, string[]][])('%s', async (_, answer, settled) => {
      note(...all);
      const result = await readGoalAndReview('user-1', goalId, async () => answer, () => true);
      expect(result!.review?.settled.map(({ id }) => id) ?? []).toEqual(settled);
      expect(stored()).toEqual(all.map(({ id }) => id).filter((id) => !settled.includes(id)));
    });

    test('nothing about a change that was noted after the read began', async () => {
      note(edit);
      const { noteAttempt } = await import('@/lib/savings-attempts');
      const answers = [{ goal: { ...goal, updated_at: 'older still' } }, { goal: { ...goal, updated_at: 'new' } }];
      let reads = 0;
      const result = await readGoalAndReview('user-1', goalId, async () => {
        if (!reads) await noteAttempt('user-1', { ...edit, kind: 'edit', id: 'newer', version: 'new' });
        reads += 1;
        return answers.shift();
      }, () => true);
      // It is read once more, because the first answer says nothing about the newer change.
      expect(reads).toBe(2);
      expect(result).toMatchObject({ read: { goal: { updated_at: 'new' } }, review: { open: [{ id: 'newer' }] } });
      expect(stored()).toEqual(['newer']);
    });

    test('nothing at all once nobody waits for it', async () => {
      note(...all);
      await expect(readGoalAndReview('user-1', goalId, async () => null, () => false)).resolves.toBeUndefined();
      let isCurrent = true;
      const reading = readGoalAndReview('user-1', goalId, async () => { isCurrent = false; return null; }, () => isCurrent);
      await expect(reading).resolves.toBeUndefined();
      expect(stored()).toEqual(['removal', 'deletion', 'edit']);
    });

    test('nothing while the phone cannot tell what is unconfirmed', async () => {
      note(...all);
      broken.reads = 1;
      await expect(readGoalAndReview('user-1', goalId, async () => null, () => true)).resolves.toEqual({ read: null, review: null });
      expect(stored()).toHaveLength(3);
    });
  });

  describe('while a removal or deletion is not confirmed', () => {
    const key = 'fincoach:unconfirmed-savings:user-1';
    const removal = { kind: 'remove', id: 'open', goalId, since: 1, contributionId: 9, amount: 5, contributed_on: '2026-07-12', note: null };
    const deletion = { kind: 'delete', id: 'open', goalId, since: 1, version: goal.updated_at };
    const writes: [string, (client: SavingsDataClient) => Promise<{ status: string }>][] = [
      ['an edit', (client) => updateSavingsGoal(goal, 'user-1', { ...goal, name: 'Trip' }, { client })],
      // Also one that changes nothing, because the goal may be gone in a moment.
      ['an edit without changes', (client) => updateSavingsGoal(goal, 'user-1', goal, { client })],
      ['a deletion', (client) => deleteSavingsGoal(goal, 'user-1', { client })],
      ['a contribution', (client) => addSavingsContribution('user-1', goalId, input, { client })],
      ['a removal', (client) => deleteSavingsContribution('user-1', contribution, { client })],
    ];

    test.each([['removal', removal], ['deletion', deletion]].flatMap(([name, open]) => writes.map(([write, run]) => [write, name, open, run] as const)))('sends no %s after a %s', async (_write, _name, open, run) => {
      const text = JSON.stringify([open]);
      phone.set(key, text);
      const { builder, client } = createClient(...read, { data: { id: 4 } });
      await expect(run(client)).resolves.toMatchObject({ status: 'blocked', by: { id: 'open' } });
      for (const method of ['insert', 'update', 'delete']) expect(builder[method]).not.toHaveBeenCalled();
      expect(phone.get(key)).toBe(text);
    });

    test.each(writes)('does not hold up %s of another goal', async (name, run) => {
      phone.set(key, JSON.stringify([{ ...deletion, goalId: 'another goal' }]));
      const answers = name === 'a contribution' ? [...read, { data: { id: 4 } }] : [{ data: [goal] }];
      expect((await run(createClient(...answers).client)).status).toMatch(/^(saved|deleted)$/);
    });

    test('blocks a request that was prepared just before', async () => {
      const { noteAttempt } = await import('@/lib/savings-attempts');
      const open = { ...deletion, kind: 'delete' as const };
      const results = await Promise.all([
        noteAttempt('user-1', open),
        noteAttempt('user-1', { kind: 'edit', id: 'edit', goalId, since: 1, version: goal.updated_at, changes: { name: 'Trip' } }),
        noteAttempt('user-1', { kind: 'create', id: 'new', goalId: 'new', since: 1, name: 'Trip', target_amount: 5, deadline: null }),
      ]);
      expect(results.map(({ blockedBy }) => blockedBy?.id)).toEqual([undefined, 'open', undefined]);
    });
  });

  test('writes again what the user saw as unconfirmed, also when its note is gone by now', async () => {
    const { builder, client } = createClient({ data: [] }, { data: { ...goal, target_amount: 3500, updated_at: 'newer' } });
    await expect(updateSavingsGoal(goal, 'user-1', goal, { client, asked: ['target_amount'] })).resolves.toMatchObject({ status: 'changed', mine: ['target_amount'], latest: { target_amount: 3500 } });
    expect(builder.update).toHaveBeenCalledWith({ target_amount: 3000, updated_at: expect.any(String) });
  });

  test('sends nothing after the user has left, and forgets only that try', async () => {
    const key = 'fincoach:unconfirmed-savings:user-1';
    const earlier = [
      { kind: 'edit', id: 'edit', goalId, since: 1, version: goal.updated_at, changes: { target_amount: 3500 } },
      { kind: 'create', id: 'create', goalId: 'first', since: 1, name: 'Trip', target_amount: 5, deadline: null },
    ];
    phone.set(key, JSON.stringify(earlier));
    const { builder, client } = createClient({ data: null });
    const options = { client, stillOpen: () => false };
    const values = { name: 'Trip', target_amount: 5, deadline: null };
    await expect(createSavingsGoal('user-1', 'first', values, options)).resolves.toEqual({ status: 'failed' });
    await expect(createSavingsGoal('user-1', 'second', values, { ...options, separateFrom: { ...earlier[1], kind: 'create', ...values } })).resolves.toEqual({ status: 'failed' });
    await expect(updateSavingsGoal(goal, 'user-1', { ...goal, name: 'Trip' }, options)).resolves.toEqual({ status: 'failed' });
    await expect(deleteSavingsGoal(goal, 'user-1', options)).resolves.toEqual({ status: 'failed' });
    await expect(deleteSavingsContribution('user-1', contribution, options)).resolves.toEqual({ status: 'failed' });
    for (const method of ['insert', 'update', 'delete']) expect(builder[method]).not.toHaveBeenCalled();
    expect(JSON.parse(phone.get(key)!)).toEqual(earlier);
  });

  test('offers entries that look the same as possible matches, except those that were there before', async () => {
    const { possibleMatches } = await import('@/lib/savings-attempts');
    const attempt: ContributionAttempt = { kind: 'add', id: 'x', goalId, amount: 50, contributed_on: '2026-07-12', note: null, newestId: 3, since: 0 };
    const same = { ...contribution, amount: 50, id: 4 };
    const history = [same, { ...same, id: 2 }, { ...same, id: 5, amount: 50.01 }, { ...same, id: 6, contributed_on: '2026-07-11' }, { ...same, id: 7, note: 'pay' }, { ...same, id: 8, note: ' ' }];
    expect(possibleMatches(attempt, history).map(({ id }) => id)).toEqual([4, 8]);
  });

  test('notes a restore on what is unconfirmed', async () => {
    const app = await restart();
    await app.addSavingsContribution('user-1', goalId, input, { client: createClient(...read, offline).client });
    await app.markRestored('user-2');
    expect(await app.openAttempts('user-1')).toMatchObject([{ amount: 50 }]);
    expect((await app.openAttempts('user-1'))[0].restored).toBeUndefined();
    broken.writes = 1;
    await expect(app.markRestored('user-1')).resolves.toBeUndefined();
    await app.markRestored('user-1');
    expect(await app.openAttempts('user-1')).toMatchObject([{ amount: 50, restored: true }]);
  });

  test('removes a contribution of this goal only', async () => {
    const { builder, client } = createClient({ data: [{ id: 3 }] });
    await expect(deleteSavingsContribution('user-1', contribution, { client })).resolves.toEqual({ status: 'deleted' });
    expect(builder.eq.mock.calls).toEqual([['id', 3], ['goal_id', goalId]]);
    expect(phone.size).toBe(0);
  });

  test.each([
    ['too late', [{ data: [] }], 'absent', 0],
    ['refused', [refused], 'failed', 0],
    ['lost, and it is gone', [offline, { data: [] }], 'deleted', 0],
    ['lost, and it is still there', [offline, { data: [{ id: 3 }] }], 'unconfirmed', 1],
    ['lost, and it cannot be read', [offline, offline], 'unconfirmed', 1],
  ] as [string, Answer[], string, number][])('a removal that was %s', async (_, answers, status, remembered) => {
    await expect(deleteSavingsContribution('user-1', contribution, { client: createClient(...answers).client })).resolves.toMatchObject({ status });
    expect(phone.size).toBe(remembered);
  });

  test('deletes nothing that the phone could not write down first', async () => {
    broken.writes = 2;
    const { client, from } = createClient({ data: [{ id: 3 }] });
    await expect(deleteSavingsContribution('user-1', contribution, { client })).resolves.toEqual({ status: 'storage' });
    await expect(deleteSavingsGoal(goal, 'user-1', { client })).resolves.toEqual({ status: 'storage' });
    expect(from).not.toHaveBeenCalled();
  });
});
