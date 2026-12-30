import { beforeEach, expect, test, vi } from 'vitest';

import { dropDraft, keepDraft, keepNews, keepStep, openDraft, replaceDraft, takeNews, takeSteps } from './savings-session';

const signIn = vi.hoisted(() => ({ count: 0 }));
vi.mock('./export-files', () => ({ currentSignIn: () => signIn.count }));
beforeEach(() => { signIn.count += 1; });

const goal = (id: string, target_amount = 150) => ({ id, user_id: 'me', name: 'Laptop', target_amount, current_amount: 0, deadline: null, created_at: '', updated_at: '' });
const step = (goalId: string, id: number) => ({ before: goal(goalId), contribution: { id, goal_id: goalId, amount: 100, contributed_on: '2026-12-29', note: null, created_at: '' } });
const stepIds = (userId: string, goalId: string) => takeSteps(userId, goalId).map(({ contribution }) => contribution.id);

test('hands a waiting milestone out once, to its own goal', () => {
  keepStep('me', step('one', 1)); keepStep('me', step('two', 2)); keepStep('me', step('one', 3));
  expect(stepIds('me', 'one')).toEqual([1, 3]);
  expect(stepIds('me', 'one')).toEqual([]);
  expect(stepIds('me', 'two')).toEqual([2]);
});

test('keeps a change until it is replaced, discarded or true', () => {
  keepDraft('me', 'one', { target_amount: 200 });
  expect(openDraft('me', goal('one'))).toEqual({ target_amount: 200 });
  expect(openDraft('me', goal('one'))).toEqual({ target_amount: 200 });
  expect(openDraft('me', goal('two'))).toBeNull();
  keepDraft('me', 'one', { name: 'Trip' });
  expect(openDraft('me', goal('one'))).toEqual({ name: 'Trip' });
  dropDraft('me', 'one');
  expect(openDraft('me', goal('one'))).toBeNull();
  keepDraft('me', 'one', { target_amount: 200 });
  expect(openDraft('me', goal('one', 200))).toBeNull();
  // It was true once, so it is not asked again when the goal changes later.
  expect(openDraft('me', goal('one', 300))).toBeNull();
  keepDraft('me', 'one', {});
  expect(openDraft('me', goal('one'))).toBeNull();
});

test('a late result never replaces what the user asked for since', () => {
  const first = replaceDraft('me', 'one');
  const second = replaceDraft('me', 'one');
  second({ target_amount: 200 });
  first({ target_amount: 120 });
  expect(openDraft('me', goal('one'))).toEqual({ target_amount: 200 });
  replaceDraft('me', 'one');
  expect(openDraft('me', goal('one'))).toBeNull();
});

test('a late refusal cannot recreate a draft after discard or a new sign-in', () => {
  const discarded = replaceDraft('me', 'one');
  dropDraft('me', 'one');
  discarded({ name: 'Trip' });
  expect(openDraft('me', goal('one'))).toBeNull();
  const old = replaceDraft('me', 'one');
  signIn.count += 1;
  old({ target_amount: 200 });
  expect(openDraft('me', goal('one'))).toBeNull();
});

test('once a field matches it stays out of the draft on later versions', () => {
  keepDraft('me', 'one', { name: 'Trip', target_amount: 200, deadline: null });
  const saved = { ...goal('one'), deadline: '2027-02-01' };
  expect(openDraft('me', saved)).toEqual({ name: 'Trip', target_amount: 200, deadline: null });
  expect(openDraft('me', { ...saved, updated_at: '2', name: 'Trip', deadline: null })).toEqual({ target_amount: 200 });
  expect(openDraft('me', { ...saved, updated_at: '3' })).toEqual({ target_amount: 200 });
});

test('tells news once', () => {
  keepNews('me', 'one', 'First.'); keepNews('me', 'one', ''); keepNews('me', 'one', 'Second.');
  expect(takeNews('me', 'two')).toBe('');
  expect(takeNews('me', 'one')).toBe('First. Second.');
  expect(takeNews('me', 'one')).toBe('');
});

test.each(['somebody else', 'me'])('gives nothing to %s after another sign-in', (userId) => {
  keepStep('me', step('one', 1)); keepDraft('me', 'one', { target_amount: 200 }); keepNews('me', 'one', 'News.');
  signIn.count += 1;
  expect([stepIds(userId, 'one'), openDraft(userId, goal('one')), takeNews(userId, 'one')]).toEqual([[], null, '']);
  expect([stepIds('me', 'one'), openDraft('me', goal('one')), takeNews('me', 'one')]).toEqual([[], null, '']);
});
