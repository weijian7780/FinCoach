import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AlertDataClient } from './alerts';
import type { BillReminder, BillReminderWriteInput } from './types';

// The screens are tested in components/notifications/reminder-screens.test.tsx. These are the
// cases a screen cannot show: a restart of the app, and exactly what is sent.

const phone = vi.hoisted(() => ({ kept: new Map<string, string>(), broken: false }));
vi.mock('./supabase', () => ({ supabase: {} }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => { if (phone.broken) throw new Error('storage'); return phone.kept.get(key) ?? null; },
    setItem: async (key: string, value: string) => { if (phone.broken) throw new Error('storage'); phone.kept.set(key, value); },
    removeItem: async (key: string) => { phone.kept.delete(key); },
  },
}));

/** A new start of the app: only what the phone has stored is still known. */
async function startApp() { vi.resetModules(); return { ...await import('./reminder-saves'), ...await import('./reminder-memory') }; }

const FIRST = '11111111-1111-4111-8111-111111111111';
const SECOND = '22222222-2222-4222-8222-222222222222';
const input: BillReminderWriteInput = {
  title: ' Rent ', amount: 500, due_at: '2099-02-28T01:00:00.000Z', lead_days: 3, recurrence: 'monthly', recurrence_anchor_day: 31, enabled: true,
};
const saved: BillReminder = {
  ...input, id: FIRST, user_id: 'ana', type: 'bill', title: 'Rent', due_at: '2099-02-28T01:00:00+00:00',
  next_trigger_at: null, last_triggered_at: null, created_at: 'then', updated_at: 'v1',
};

type Reply = { data?: unknown; error?: unknown } | Error;
const lost: Reply = { error: { message: 'Network request failed', code: '' } };

/** Answers the requests in order, and writes down each of them. */
function server(...replies: Reply[]) {
  const calls: { does: string; body?: Record<string, unknown>; where: Record<string, unknown> }[] = [];
  const client = {
    from: () => {
      const call: (typeof calls)[number] = { does: 'read', where: {} };
      calls.push(call);
      const reply = async () => {
        const next = replies.shift();
        if (!next) throw new Error('One request more than expected.');
        if (next instanceof Error) throw next;
        return { data: next.data ?? null, error: next.error ?? null };
      };
      const query: Record<string, unknown> = {
        select: () => query, single: reply, maybeSingle: reply,
        eq: (column: string, value: unknown) => { call.where[column] = value; return query; },
        then: (done: (answer: unknown) => unknown, failed: (error: unknown) => unknown) => reply().then(done, failed),
      };
      for (const does of ['insert', 'update', 'delete']) query[does] = (body?: Record<string, unknown>) => { Object.assign(call, { does, body }); return query; };
      return query;
    },
  };
  return { calls, options: { client: client as unknown as AlertDataClient } };
}

beforeEach(() => { phone.kept.clear(); phone.broken = false; });

describe('adding', () => {
  it('uses the ID of the first try after the app was closed', async () => {
    const before = await startApp();
    const first = server(lost, lost);
    expect(await before.addReminder('ana', FIRST, input, first.options)).toMatchObject({ id: FIRST, status: 'unconfirmed' });

    const after = await startApp();
    // It is not there yet, and arrives just before the second try.
    const second = server({}, { error: { code: '23505' } }, { data: saved });
    expect(await after.addReminder('ana', SECOND, input, second.options)).toEqual({ id: FIRST, status: 'saved', reminder: saved });
    expect(second.calls[1].body).toMatchObject({ id: FIRST, user_id: 'ana', type: 'bill', title: 'Rent' });
    // Only what the user has seen is forgotten.
    expect(phone.kept.size).toBe(1);
    await after.acknowledgeAdd('ana', FIRST);
    expect(phone.kept.size).toBe(0);
  });

  it('never shares an unanswered try with another reminder or another account', async () => {
    const app = await startApp();
    await app.addReminder('ana', FIRST, input, server(lost, lost).options);
    const other = server({ data: saved });
    await app.addReminder('ana', SECOND, { ...input, amount: 501 }, other.options);
    const ben = server({ data: saved });
    await app.addReminder('ben', SECOND, input, ben.options);
    expect([other.calls[0].body?.id, ben.calls[0].body?.id]).toEqual([SECOND, SECOND]);
  });

  it('forgets a try that the list has shown or that is a day old', async () => {
    const app = await startApp();
    await app.addReminder('ana', FIRST, input, server(lost, lost).options);
    await app.acknowledgeShown('ana', []);
    expect(phone.kept.size).toBe(1);
    await app.acknowledgeShown('ana', [saved]);
    expect(phone.kept.size).toBe(0);
    await app.addReminder('ana', FIRST, input, server(lost, lost).options);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 25 * 60 * 60_000 });
    await app.acknowledgeShown('ana', []);
    vi.useRealTimers();
    expect(phone.kept.size).toBe(0);
  });

  it('reports a refusal at once, and works while the phone cannot store anything', async () => {
    phone.broken = true;
    const app = await startApp();
    const refused = server({ error: { code: '42501' } });
    expect(await app.addReminder('ana', FIRST, input, refused.options)).toEqual({ id: FIRST, status: 'failed' });
    expect(refused.calls).toHaveLength(1);
    expect(await app.addReminder('ana', FIRST, input, server({ data: saved }).options)).toMatchObject({ status: 'saved' });
  });
});

describe('the memory of unanswered adds', () => {
  const key = 'fincoach:unanswered-reminders:ana';
  const text = (change: Partial<BillReminderWriteInput> = {}) => JSON.stringify({ type: 'bill', ...input, title: 'Rent', ...change });

  it('reads what an earlier version of the app stored, and skips what it cannot read', async () => {
    phone.kept.set(key, JSON.stringify([{ id: FIRST, values: text(), since: Date.now() }, { id: SECOND, values: 'broken', since: 1 }, { id: 'x' }, null]));
    const app = await startApp();
    const { calls, options } = server({ data: saved });
    expect(await app.addReminder('ana', '33333333-3333-4333-8333-333333333333', input, options)).toMatchObject({ id: FIRST, status: 'saved' });
    expect(calls.map((call) => call.does)).toEqual(['read']);
  });

  it('still knows a correction that an earlier version of the app kept with the new reminder', async () => {
    phone.kept.set(key, JSON.stringify([{ id: FIRST, values: text(), wanted: text(), since: Date.now(), edits: [{ values: { ...input, title: 'House' }, version: 'v1' }] }]));
    const app = await startApp();
    await app.acknowledgeShown('ana', [saved]);
    const { calls, options } = server({ data: saved }, { data: { ...saved, updated_at: 'v2' } });
    expect(await app.editReminder(saved, input, 'ana', options)).toMatchObject({ status: 'saved' });
    expect(calls[1]).toMatchObject({ does: 'update', body: { title: 'Rent' }, where: { updated_at: 'v1' } });
  });

  it('compares versions to the microsecond, and never lets an older list settle a newer edit', async () => {
    const at = (updated_at: string): BillReminder => ({ ...saved, updated_at });
    // The database leaves out zeros at the end, so this is .100000 against .100001.
    const [older, newer] = ['2027-02-01T00:00:00.1+00:00', '2027-02-01T00:00:00.100001+00:00'];
    const app = await startApp();
    await app.noteEdit('ana', at(newer));
    await app.acknowledgeShown('ana', [at(older)]);
    expect(await app.openEdits('ana', FIRST)).toHaveLength(1);
    await app.acknowledgeShown('ana', [at(newer)]);
    expect(await app.openEdits('ana', FIRST)).toHaveLength(1);
    await app.noteEdit('ana', at(older));
    await app.forgetOlderEdits('ana', at(newer));
    expect((await app.openEdits('ana', FIRST)).map((edit) => edit.version)).toEqual([newer]);
    await app.acknowledgeShown('ana', []);
    expect(await app.openEdits('ana', FIRST)).toEqual([]);
  });

  it('gives two saves at the same moment one ID', async () => {
    const app = await startApp();
    const one = server({ data: saved });
    const two = server({}, { error: { code: '23505' } }, { data: saved });
    const results = await Promise.all([app.addReminder('ana', FIRST, input, one.options), app.addReminder('ana', SECOND, input, two.options)]);
    expect(results.map((result) => result.id)).toEqual([FIRST, FIRST]);
  });

  it('keeps the first answers, so a correction is told apart from a change by somebody else', async () => {
    const app = await startApp();
    await app.addReminder('ana', FIRST, input, server(lost, lost).options);
    const corrected = { ...input, title: 'House' };
    // Nobody can read it, so the correction is not sent, but a new form still finds it.
    expect(await app.addReminder('ana', FIRST, corrected, server(lost).options)).toMatchObject({ status: 'unconfirmed' });
    expect(JSON.parse(phone.kept.get(key)!)[0]).toMatchObject({ values: text(), wanted: text({ title: 'House' }) });
    const restarted = await startApp();
    const { calls, options } = server({ data: { ...saved, amount: 550 } }, { data: { ...saved, amount: 550, title: 'House' } });
    expect(await restarted.addReminder('ana', SECOND, corrected, options)).toMatchObject({ id: FIRST, status: 'saved' });
    expect(calls[1].body).toEqual({ title: 'House' });
  });

  it('remembers after a restart that a correction may still arrive', async () => {
    const app = await startApp();
    await app.addReminder('ana', FIRST, input, server(lost, lost).options);
    await app.addReminder('ana', FIRST, { ...input, title: 'House' }, server({ data: saved }, lost, lost).options);
    const restarted = await startApp();
    // It still says "Rent" in version v1, which the correction can reach. So it is written once more.
    const { calls, options } = server({ data: saved }, { data: { ...saved, updated_at: 'v2' } });
    expect(await restarted.addReminder('ana', SECOND, input, options)).toMatchObject({ id: FIRST, status: 'saved' });
    expect(calls[1]).toMatchObject({ does: 'update', body: { title: 'Rent' }, where: { updated_at: 'v1' } });
  });

  it('forgets a correction that was refused', async () => {
    const app = await startApp();
    await app.addReminder('ana', FIRST, input, server(lost, lost).options);
    await app.addReminder('ana', FIRST, { ...input, title: 'House' }, server({ data: saved }, { error: { code: '42501' } }).options);
    expect(phone.kept.has('fincoach:unanswered-reminder-edits:ana')).toBe(false);
    expect(await app.addReminder('ana', FIRST, input, server({ data: saved }).options)).toMatchObject({ status: 'saved' });
  });

  it('keeps the ID of a save that is still running when another one with it was refused', async () => {
    const app = await startApp();
    const two = server({}, lost, lost);
    const [refused] = await Promise.all([
      app.addReminder('ana', FIRST, input, server({ error: { code: '42501' } }).options),
      app.addReminder('ana', SECOND, input, two.options),
    ]);
    expect(refused.status).toBe('failed');
    expect(JSON.parse(phone.kept.get(key)!)[0]).toMatchObject({ id: FIRST });
    const again = server({ data: saved });
    await app.addReminder('ana', SECOND, input, again.options);
    expect(again.calls.map((call) => call.does)).toEqual(['read']);
  });

  it('forgets a first try that was refused', async () => {
    const app = await startApp();
    await app.addReminder('ana', FIRST, input, server({ error: { code: '42501' } }).options);
    expect(phone.kept.size).toBe(0);
    const again = server({ data: saved });
    await app.addReminder('ana', FIRST, input, again.options);
    expect(again.calls.map((call) => call.does)).toEqual(['insert']);
  });

  it('stays protected when a later try is refused', async () => {
    const app = await startApp();
    await app.addReminder('ana', FIRST, input, server(lost, lost).options);
    expect(await app.addReminder('ana', FIRST, input, server({}, { error: { code: 'PGRST301' } }).options)).toMatchObject({ status: 'failed' });
    expect(phone.kept.size).toBe(1);
  });
});

describe('editing', () => {
  it('sends only the changes, to the version of this owner that was read', async () => {
    const { editReminder } = await startApp();
    const { calls, options } = server({ data: { ...saved, amount: 550 } });
    await editReminder(saved, { ...input, amount: 550 }, 'ana', options);
    expect(calls).toEqual([{ does: 'update', body: { amount: 550 }, where: { id: FIRST, user_id: 'ana', updated_at: 'v1' } }]);
  });

  it('tries once more on the newest version, and then stops', async () => {
    const { editReminder } = await startApp();
    const newer = (updated_at: string) => ({ ...saved, due_at: '2099-03-31T01:00:00+00:00', updated_at });
    const { calls, options } = server({}, { data: newer('v2') }, {}, { data: newer('v3') });
    expect(await editReminder(saved, { ...input, title: 'House' }, 'ana', options)).toEqual({ status: 'changed', latest: newer('v3'), kept: ['title'] });
    expect(calls.filter((call) => call.does === 'update').map((call) => call.where.updated_at)).toEqual(['v1', 'v2']);
  });

  it('reads the reminder before it writes again after an unanswered edit', async () => {
    const before = await startApp();
    const house = { ...input, title: 'House' };
    expect(await before.editReminder(saved, house, 'ana', server(lost, lost).options)).toEqual({ status: 'unconfirmed' });
    const { editReminder } = await startApp();
    const { calls, options } = server({ data: { ...saved, title: 'House', updated_at: 'v2' } }, { data: { ...saved, updated_at: 'v3' } });
    expect(await editReminder(saved, input, 'ana', options)).toMatchObject({ status: 'saved' });
    expect(calls.map(({ does, body, where }) => [does, body, where.updated_at])).toEqual([['read', undefined, undefined], ['update', { title: 'Rent' }, 'v2']]);
    // Version v3 was read, so nothing that was sent to an older one is worth remembering.
    await vi.waitFor(() => expect(phone.kept.size).toBe(0));
  });

  it('knows an unanswered edit only for its own account and for a day', async () => {
    const app = await startApp();
    await app.editReminder(saved, { ...input, title: 'House' }, 'ana', server(lost, lost).options);
    const ben = server();
    expect(await app.editReminder(saved, input, 'ben', ben.options)).toMatchObject({ status: 'saved' });
    expect(ben.calls).toEqual([]);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 25 * 60 * 60_000 });
    const later = server();
    expect(await app.editReminder(saved, input, 'ana', later.options)).toMatchObject({ status: 'saved' });
    vi.useRealTimers();
    expect(later.calls).toEqual([]);
  });

  it('treats a request that broke off like a lost answer', async () => {
    const { editReminder, switchReminder } = await startApp();
    expect(await editReminder(saved, { ...input, title: 'House' }, 'ana', server(new Error('aborted'), { data: saved }).options)).toMatchObject({ status: 'unconfirmed' });
    expect(await switchReminder(saved, { enabled: false }, 'ana', server(new Error('aborted'), new Error('aborted')).options)).toEqual({ status: 'unconfirmed' });
  });
});

describe('after the user has left', () => {
  it('does not write a second time', async () => {
    const { editReminder, switchReminder } = await startApp();
    let open = true;
    const stillOpen = () => open;
    const newer = { ...saved, title: 'Flat', updated_at: 'v2' };
    const leaving = (reply: Reply) => { const made = server({}, reply); const from = made.options.client.from; made.options.client.from = (table) => { if (made.calls.length) open = false; return from(table); }; return made; };
    const edit = leaving({ data: newer });
    expect(await editReminder(saved, { ...input, amount: 1 }, 'ana', { ...edit.options, stillOpen })).toMatchObject({ status: 'failed' });
    open = true;
    const flip = leaving({ data: newer });
    expect(await switchReminder(saved, { enabled: false }, 'ana', { ...flip.options, stillOpen })).toEqual({ status: 'failed' });
    expect([...edit.calls, ...flip.calls].filter((call) => call.does === 'update')).toHaveLength(2);
  });

  it('tells the list about a late save only while it listens', async () => {
    const { announceLateSave, onLateSave } = await startApp();
    const refresh = vi.fn();
    const stop = onLateSave('ana', refresh);
    announceLateSave('ben');
    expect(refresh).not.toHaveBeenCalled();
    announceLateSave('ana');
    stop();
    announceLateSave('ana');
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('deleting', () => {
  it('asks only for the version of this owner that was read', async () => {
    const { removeReminder } = await startApp();
    const { calls, options } = server({ data: [{ id: FIRST }] });
    expect(await removeReminder(saved, 'ana', options)).toEqual({ status: 'deleted' });
    expect(calls[0]).toMatchObject({ does: 'delete', where: { id: FIRST, user_id: 'ana', updated_at: 'v1' } });
  });

  it('does not call a refusal or an unread reminder deleted', async () => {
    const { removeReminder } = await startApp();
    expect(await removeReminder(saved, 'ana', server({ error: { code: '42501' } }).options)).toEqual({ status: 'failed' });
    expect(await removeReminder(saved, 'ana', server(lost, lost).options)).toEqual({ status: 'unconfirmed' });
  });
});
