import type { ReactElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import BudgetScreen from '@/app/(app)/budget';
import HomeScreen from '@/app/(app)/index';
import ManageCategoriesScreen from '@/app/budget/categories';
import ManageBudgetScreen from '@/app/budget/manage';
import { budgetChanged } from '@/lib/budget-changes';

const m = vi.hoisted(() => ({
  params: {} as Record<string, string | undefined>, focus: [] as (() => void)[],
  push: vi.fn(), back: vi.fn(), setParams: vi.fn(), dialog: vi.fn(), pick: vi.fn(),
  month: vi.fn(), parent: vi.fn(), save: vi.fn(), remove: vi.fn(), tx: vi.fn(), sync: vi.fn(),
  cats: vi.fn(), add: vi.fn(), edit: vi.fn(), drop: vi.fn(), upload: vi.fn(), erase: vi.fn(),
}));
vi.mock('react-native', () => ({ View: 'View', ScrollView: 'ScrollView', Pressable: 'Pressable', ActivityIndicator: 'Loading', RefreshControl: 'Refresh' }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { useLocalSearchParams: () => m.params, router: { push: m.push, back: m.back, setParams: m.setParams },
    useFocusEffect: (effect: () => void) => useEffect(() => { m.focus.push(effect); return effect(); }, [effect]) };
});
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('expo-image-picker', () => ({ default: undefined, requestMediaLibraryPermissionsAsync: async () => ({ granted: true }), launchImageLibraryAsync: m.pick }));
vi.mock('@expo/vector-icons', () => ({ MaterialIcons: Object.assign(() => null, { glyphMap: { restaurant: 1 } }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/components/ui/app-dialog', () => ({ appDialog: { open: m.dialog } }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text', AppTextInput: 'Input' }));
vi.mock('@/components/categories/category-icon', () => ({ CategoryIcon: 'Icon' }));
vi.mock('@/components/notifications/notification-bell', () => ({ NotificationBell: 'Bell' }));
vi.mock('@/components/transactions/transaction-row', () => ({ TransactionRow: 'Row' }));
vi.mock('@/lib/savings', () => ({ fetchSavingsGoals: async () => [] }));
vi.mock('@/lib/alert-events', () => ({ emitBudgetAlertsAfterBudgetChange: m.sync }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ session: { user: { id: 'me' } } }) }));
vi.mock('@/lib/transactions', () => ({ fetchTransactions: m.tx }));
vi.mock('@/lib/category-icons', () => ({ uploadCategoryIcon: m.upload, deleteCategoryIcon: m.erase }));
vi.mock('@/lib/budget', () => ({ fetchBudgetMonth: m.month, fetchMonthlyBudget: m.parent, fetchBudgetCategories: m.cats, saveBudgetMonth: m.save,
  deleteMonthlyBudget: m.remove, createCustomCategory: m.add, updateCustomCategory: m.edit, deleteCustomCategory: m.drop }));

const july = '2026-07-01';
const august = '2026-08-01';
const food = { id: 1, type: 'expense', name: 'Food', user_id: null, icon: 'restaurant', color: '#E45C3A', icon_image_path: null };
const taxi = { id: 2, type: 'expense', name: 'Taxi', user_id: 'me', icon: 'directions-car', color: '#3C78D8', icon_image_path: null as string | null };
type Limit = { id: number; category_id: number; amount: number };
const foodLimit: Limit = { id: 8, category_id: 1, amount: 60 };
const taxiLimit: Limit = { id: 9, category_id: 2, amount: 25 };
const month = (limit = 100, period = july, limits = [foodLimit]) => ({ monthlyBudget: { id: 'p', month: period, limit_amount: limit }, categoryLimits: limits, categories: [food, taxi] });
const spend = (amount: number, category: typeof food | typeof taxi = food, date = july) => ({ amount, category, category_id: category.id, transaction_date: date });
// What supabase-js really rejects with: plain objects. Only a database refusal has a code.
const offline = { message: 'TypeError: Network request failed', details: '', hint: '', code: '' };
const refused = (code: string) => ({ message: 'refused by the database', details: null, hint: null, code });

// The categories on the fake server.
let stored: { id: number; name: string; icon_image_path: string | null }[] = [];
let tree: ReactTestRenderer | undefined;
const all = (type: string) => tree!.root.findAllByType(type as never);
const texts = () => all('Text').map((node) => node.children.filter((child) => typeof child !== 'object').join(''));
const button = (label: string) => all('Pressable').find((node) => node.props.accessibilityLabel === label
  || node.findAllByType('Text' as never).some((text) => text.children.join('') === label));
const input = (label: string) => all('Input').find((node) => node.props.accessibilityLabel === label)!;
const type = (label: string, value: string) => act(async () => { input(label).props.onChangeText(value); });
const press = (label: string) => act(async () => { expect(button(label), label).toBeDefined(); expect(button(label)!.props.disabled).not.toBe(true); button(label)!.props.onPress(); });
const show = async (screen: ReactElement) => {
  await act(async () => { tree = create(screen); });
  // Categories starts its first read on the next timer tick.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
};
const leave = () => act(async () => { tree!.unmount(); tree = undefined; });
const confirm = (label: string) => act(async () => { m.dialog.mock.calls.at(-1)![2].find((item: { text: string }) => item.text === label).onPress(); });
const chooseImage = async () => { await press('Use a personal image'); await press('Upload personal category image'); await act(async () => { await vi.dynamicImportSettled(); }); };
// Like the real server, an update changes only the fields it was sent.
const store = (id: number, owner: string, value: object) => { const row = { ...stored.find((item) => item.id === id), id, type: 'expense', user_id: owner, ...value } as never as (typeof stored)[number]; stored = [...stored.filter((item) => item.id !== id), row]; return row; };
// The save reaches the server, but its answer does not come back.
const lostReply = (save: (...args: never[]) => unknown) => async (...args: never[]) => { save(...args); throw offline; };
function later<T>() { let done!: (value: T) => void; let fail!: (reason: unknown) => void; const promise = new Promise<T>((resolve, reject) => { done = resolve; fail = reject; }); return { promise, done, fail }; }

const LOAD_BUDGET = 'Could not load this budget month. Check your connection and try again.';
const SAVE_BUDGET = 'Could not save the budget. Check your connection and try again.';
const CHANGED = 'This budget was changed after you opened it. Check the amounts, then save again.';
const SAVE_CATEGORY = 'Could not save the category. Check your connection and try again.';

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 6, 12, 12));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  m.params = {}; m.focus = [];
  m.month.mockResolvedValue(month()); m.parent.mockResolvedValue(month().monthlyBudget); m.tx.mockResolvedValue([]);
  m.save.mockResolvedValue(undefined); m.remove.mockResolvedValue(undefined); m.sync.mockResolvedValue([]); m.dialog.mockResolvedValue(true);
  stored = [food, taxi]; m.cats.mockImplementation(async () => [...stored]); m.drop.mockImplementation(async (id: number) => { stored = stored.filter((row) => row.id !== id); }); m.erase.mockResolvedValue(undefined); m.upload.mockResolvedValue('me/new.jpg');
  m.add.mockImplementation(async (owner: string, value: object) => store(50 + stored.length, owner, value));
  m.edit.mockImplementation(async (id: number, owner: string, value: object) => store(id, owner, value));
  m.pick.mockResolvedValue({ canceled: false, assets: [{ uri: 'file:///new.jpg', base64: 'YQ==', mimeType: 'image/jpeg' }] });
});
afterEach(async () => { if (tree) await leave(); vi.useRealTimers(); });

// ---- Budget tab ----
test('each category card shows what is left, or how far it is over', async () => {
  m.month.mockResolvedValue(month(100, july, [foodLimit, taxiLimit]));
  m.tx.mockResolvedValue([spend(35), spend(28, taxi)]);
  await show(<BudgetScreen />);
  expect(texts()).toEqual(expect.arrayContaining(['RM 25.00 left', 'RM 3.00 over limit', 'RM 37.00 remaining']));
});
test('a limit that is exactly used up has RM 0.00 left', async () => {
  m.tx.mockResolvedValue([spend(60)]);
  await show(<BudgetScreen />);
  expect(texts()).toEqual(expect.arrayContaining(['RM 0.00 left', 'Limit Reached']));
});
test('the top card says how far the month is over budget', async () => {
  m.month.mockResolvedValue(month(100, july, []));
  m.tx.mockResolvedValue([spend(103)]);
  await show(<BudgetScreen />);
  expect(texts()).toContain('RM 3.00 over limit');
  expect(texts().join(' ')).not.toContain('remaining');
});
test('the 80% badge shows at exactly 80%', async () => {
  m.month.mockResolvedValue(month(200, july, [{ ...foodLimit, amount: 100.2 }]));
  m.tx.mockResolvedValue([spend(80.16)]);
  await show(<BudgetScreen />);
  expect(texts()).toContain('Approaching Limit');
});
test('a late answer for the previous month never replaces the month on screen', async () => {
  const slow = later<unknown>();
  m.month.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(month(200, august));
  m.tx.mockResolvedValue([spend(9), spend(40, food, august)]);
  await show(<BudgetScreen />);
  await press('Next month');
  await act(async () => slow.done(month(100, july)));
  expect(texts()).toEqual(expect.arrayContaining(['August 2026', 'RM 160.00 remaining']));
});
test('a late failure for the previous month does not hide the month on screen', async () => {
  const slow = later<unknown>();
  m.month.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(month(200, august));
  await show(<BudgetScreen />);
  await press('Next month');
  await act(async () => slow.fail(offline));
  expect(texts()).toContain('RM 200.00 remaining');
  expect(texts()).not.toContain(LOAD_BUDGET);
});
test('the spinner stays until the newest month has loaded', async () => {
  const [first, second] = [later<unknown>(), later<unknown>()];
  m.month.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await show(<BudgetScreen />);
  await press('Next month');
  await act(async () => first.done(month()));
  expect(texts()).toContain('Loading budget…');
  await act(async () => second.done(month(200, august)));
  expect(texts()).toContain('RM 200.00 remaining');
});
test('an alert opens its own month, and the arrows still work', async () => {
  m.params = { month: '2026-04-01' };
  m.setParams.mockImplementation((next: Record<string, undefined>) => { m.params = { ...m.params, ...next }; });
  await show(<BudgetScreen />);
  expect(texts()).toContain('April 2026');
  expect(m.month).toHaveBeenLastCalledWith('me', '2026-04-01');
  await press('Next month');
  expect(texts()).toContain('May 2026');
  // The same alert again, with the tab still open.
  m.params = { month: '2026-04-01' };
  await act(async () => { tree!.update(<BudgetScreen />); });
  expect(texts()).toContain('April 2026');
});
test.each(['', 'abc', '2026-13-01', '2026-04-15'])('a link with the unusable month "%s" opens the current month', async (value) => {
  m.params = { month: value };
  await show(<BudgetScreen />);
  expect(texts()).toContain('July 2026');
});

const pull = () => act(async () => { all('ScrollView')[0].props.refreshControl.props.onRefresh(); });
test('pulling after a failed month change never shows the other month', async () => {
  const slow = later<unknown>();
  m.month.mockResolvedValueOnce(month(100)).mockRejectedValueOnce(offline).mockReturnValueOnce(slow.promise);
  m.tx.mockResolvedValue([spend(40, food, august)]);
  await show(<BudgetScreen />);
  await press('Next month'); await pull();
  expect(texts()).toEqual(expect.arrayContaining(['August 2026', 'Loading budget…']));
  expect(texts().join(' ')).not.toContain('remaining');
  expect(button('Edit monthly budget')).toBeUndefined();
  await act(async () => slow.done(month(200, august)));
  expect(texts()).toContain('RM 160.00 remaining');
});
test('pulling after a failed first load does not offer a new budget', async () => {
  const slow = later<unknown>();
  m.month.mockRejectedValueOnce(offline).mockReturnValueOnce(slow.promise);
  await show(<BudgetScreen />); await pull();
  expect(button('Set up budget')).toBeUndefined();
  await act(async () => slow.done(month()));
  expect(texts()).toContain('RM 100.00 remaining');
});
test('a normal pull keeps the figures on screen', async () => {
  const slow = later<unknown>();
  m.month.mockResolvedValueOnce(month()).mockReturnValueOnce(slow.promise);
  await show(<BudgetScreen />); await pull();
  expect(texts()).toContain('RM 100.00 remaining');
  await act(async () => slow.done(month(240)));
  expect(texts()).toContain('RM 240.00 remaining');
});
test('the Budget tab follows a change of its own month and account only', async () => {
  await show(<BudgetScreen />);
  m.month.mockResolvedValue(month(240));
  await act(async () => { budgetChanged('someone else', july); budgetChanged('me', august); });
  expect(texts()).toContain('RM 100.00 remaining');
  await act(async () => { budgetChanged('me', july); });
  expect(texts()).toContain('RM 240.00 remaining');
  await leave(); m.month.mockClear();
  budgetChanged('me', july);
  expect(m.month).not.toHaveBeenCalled();
});
test.each([1, 2, 3, 4])('the Budget tab never mixes months, whatever order the answers come in (series %i)', async (series) => {
  let state = series * 104_729;
  const pick = <T,>(items: readonly T[]): T => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return items[(state >> 8) % items.length]; };
  const keys = ['2026-06-01', july, august];
  const spentIn = (key: string) => keys.indexOf(key) + 1;
  m.tx.mockResolvedValue(keys.map((key) => spend(spentIn(key), food, key)));
  const problems: string[] = [];
  for (let round = 0; round < 15; round += 1) {
    // Every value a month ever had. No two are the same, and null means no budget.
    let next = 100;
    const history: Record<string, (number | null)[]> = Object.fromEntries(keys.map((key) => [key, [next += 10]]));
    let waiting: { answer: unknown; request: ReturnType<typeof later<unknown>> }[] = [];
    m.focus = [];
    m.month.mockImplementation((_user: string, key: string) => {
      const limit = (history[key] ?? [null]).at(-1)!;
      const request = later<unknown>();
      waiting.push({ request, answer: limit === null ? { monthlyBudget: null, categoryLimits: [], categories: [food] } : month(limit, key, []) });
      return request.promise;
    });
    await show(<BudgetScreen />);
    let shown = 1; const log: string[] = [];
    const answer = (fails: boolean) => act(async () => { const entry = pick(waiting); if (!entry) return; waiting = waiting.filter((other) => other !== entry); if (fails) entry.request.fail(offline); else entry.request.done(entry.answer); });
    const visible = () => {
      const remaining = texts().find((text) => text.endsWith(' remaining'));
      if (remaining) return Number(remaining.replace(/[^\d.]/g, '')) + spentIn(keys[shown]);
      return texts().includes('No budget for this month') ? null : undefined;
    };
    const actions: Record<string, () => Promise<unknown>> = {
      next: async () => { if (shown < 2) { shown += 1; await press('Next month'); } },
      previous: async () => { if (shown > 0) { shown -= 1; await press('Previous month'); } },
      pull, retry: async () => { if (button('Retry')) await press('Retry'); },
      answer: () => answer(false), 'answer 2': () => answer(false), fail: () => answer(true),
      'late write': async () => { const key = pick(keys); history[key].push(pick([true, true, false]) ? next += 10 : null); await act(async () => { budgetChanged('me', key); }); },
      // Leaving a screen always ends its listener, so end this extra one too.
      'come back': () => act(async () => { (m.focus.at(-1) as () => (() => void) | undefined)()?.(); }),
    };
    for (let step = 0; step < 14; step += 1) {
      const name = pick(Object.keys(actions)); log.push(name); await actions[name]();
      const value = visible();
      if (value !== undefined && !history[keys[shown]].includes(value)) problems.push(`${keys[shown]} showed ${value}: ${log.join(', ')}`);
    }
    if (button('Retry')) await press('Retry');
    while (waiting.length) await answer(false);
    if (visible() !== history[keys[shown]].at(-1)) problems.push(`${keys[shown]} ended with ${visible()}: ${log.join(', ')}`);
    await leave();
  }
  expect(problems).toEqual([]);
});

// ---- Home ----
test.each([[16.2, [10.3, 5.9], 'RM 0'], [16.2, [10.3, 6.2], 'RM -0.30'], [100, [150], 'RM -50'], [100, [40.4], 'RM 60']])('Home shows what is left of RM %d after %j as %s', async (limit, amounts, expected) => {
  m.parent.mockResolvedValue(month(limit).monthlyBudget); m.tx.mockResolvedValue(amounts.map((amount) => spend(amount)));
  await show(<HomeScreen />);
  expect(texts()).toContain(expected);
  expect(texts()).not.toContain('RM -0');
});
test('Home catches up when a budget is saved after its editor was closed', async () => {
  await show(<HomeScreen />);
  m.parent.mockResolvedValue(month(240).monthlyBudget);
  await act(async () => { budgetChanged('me', july); });
  expect(texts()).toContain('RM 240');
});
test('Home does not show a full budget when the expenses cannot be loaded', async () => {
  m.tx.mockRejectedValueOnce(offline);
  await show(<HomeScreen />);
  expect(texts()).toContain(LOAD_BUDGET);
  expect(texts()).not.toContain('100% left');
  m.tx.mockResolvedValue([spend(40)]);
  await press('Retry');
  expect(texts()).toEqual(expect.arrayContaining(['RM 60', 'Spent: RM 40', '60% left']));
});
test('Home does not ask for a new budget when the saved one cannot be loaded', async () => {
  m.parent.mockRejectedValueOnce(offline);
  await show(<HomeScreen />);
  expect(texts()).toContain(LOAD_BUDGET);
  expect(texts()).not.toContain('Set your monthly budget');
});
const STALE = 'Could not refresh. These figures may be out of date.';
test.each(['budget', 'expenses'])('when only the %s cannot be refreshed, Home keeps the last complete figures and says so', async (part) => {
  m.tx.mockResolvedValue([spend(40)]);
  await show(<HomeScreen />);
  expect(texts()).not.toContain(STALE);
  m.tx.mockResolvedValue([spend(90)]); m.parent.mockResolvedValue(month(200).monthlyBudget);
  (part === 'budget' ? m.parent : m.tx).mockRejectedValueOnce(offline);
  await act(async () => { m.focus.at(-1)!(); });
  expect(texts()).toEqual(expect.arrayContaining([STALE, 'RM 60', 'Spent: RM 40', '60% left']));
  await press('Retry');
  expect(texts()).toEqual(expect.arrayContaining(['RM 110', 'Spent: RM 90', '55% left']));
  expect(texts()).not.toContain(STALE);
});
test('Home does not call missing expenses RM 0', async () => {
  m.tx.mockRejectedValue(offline);
  await show(<HomeScreen />);
  expect(texts()).toEqual(expect.arrayContaining(['–', 'Could not load your expenses.', 'Could not load your transactions.']));
  expect(texts()).not.toContain('RM 0');
});
test('Home still lists the expenses when only the first budget load fails', async () => {
  m.tx.mockResolvedValue([spend(40)]); m.parent.mockRejectedValue(offline);
  await show(<HomeScreen />);
  expect(texts()).toEqual(expect.arrayContaining([LOAD_BUDGET, 'RM 40', '1 expenses recorded this month.']));
});
test('a new month never shows last month as its balance', async () => {
  m.tx.mockResolvedValueOnce([spend(40)]);
  await show(<HomeScreen />);
  vi.setSystemTime(new Date(2026, 7, 1, 12)); m.tx.mockRejectedValue(offline);
  await act(async () => { m.focus.at(-1)!(); });
  expect(texts()).toContain(LOAD_BUDGET);
  expect(texts()).not.toContain('100% left');
});
test('Home still offers a first budget when there is none', async () => {
  m.parent.mockResolvedValue(null);
  await show(<HomeScreen />);
  expect(texts()).toContain('Set your monthly budget');
});

// ---- Budget editor ----
test('after a failed load, Save loads the limits first and keeps the typed amount', async () => {
  m.month.mockRejectedValueOnce(offline);
  await show(<ManageBudgetScreen />);
  expect(texts()).toContain(LOAD_BUDGET);
  await press('Change'); await type('Amount', '500');
  await press('Save monthly budget');
  expect(m.save).not.toHaveBeenCalled();
  expect(input('Food limit').props.value).toBe('60');
  await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 500, [{ category_id: 1, amount: 60 }]);
});
test('amounts with thousands commas are saved', async () => {
  await show(<ManageBudgetScreen />);
  await press('Change'); await type('Amount', '1,500'); await type('Food limit', '1,200.50');
  await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 1500, [{ category_id: 1, amount: 1200.5 }]);
});
test('Back during a save does not close a second screen', async () => {
  const saving = later<void>();
  m.save.mockReturnValue(saving.promise);
  await show(<ManageBudgetScreen />);
  await press('Save monthly budget'); await press('Go back'); await leave();
  await act(async () => saving.done());
  expect(m.sync).toHaveBeenCalledOnce();
  expect(m.back).toHaveBeenCalledOnce();
});
test('a save that fails after Back is still reported', async () => {
  const saving = later<void>();
  m.save.mockReturnValue(saving.promise);
  await show(<ManageBudgetScreen />);
  await press('Save monthly budget'); await press('Go back'); await leave();
  await act(async () => saving.fail(offline));
  expect(m.dialog).toHaveBeenCalledWith('Could not update the budget', SAVE_BUDGET);
  expect(m.back).toHaveBeenCalledOnce();
});
test.each(['save', 'delete'])('a %s that finishes after Back reaches the Budget tab', async (kind) => {
  const writing = later<void>(); let saved: unknown = month(100);
  m.month.mockImplementation(async () => saved);
  m.save.mockImplementation(async () => { await writing.promise; saved = month(240); });
  m.remove.mockImplementation(async () => { await writing.promise; saved = { monthlyBudget: null, categoryLimits: [], categories: [food] }; });
  await show(<ManageBudgetScreen />);
  if (kind === 'save') { await press('Change'); await type('Amount', '240'); await press('Save monthly budget'); }
  else { await press("Delete this month's budget"); await confirm('Delete'); }
  await press('Go back'); await leave();
  await show(<BudgetScreen />);
  expect(texts()).toContain('RM 100.00 remaining');
  await act(async () => writing.done());
  expect(texts()).toContain(kind === 'save' ? 'RM 240.00 remaining' : 'No budget for this month');
  expect(m.back).toHaveBeenCalledOnce();
});
test('a category that is gone is shown as gone, and never sent', async () => {
  m.month.mockResolvedValueOnce(month(100, july, [foodLimit, taxiLimit])).mockResolvedValue({ ...month(), categories: [food] });
  await show(<ManageBudgetScreen />);
  await type('Food limit', '65');
  m.cats.mockRejectedValueOnce(offline); await act(async () => { m.focus.at(-1)!(); });
  await press('Save monthly budget');
  expect(m.save).not.toHaveBeenCalled();
  expect(texts()).toContain(CHANGED);
  expect(input('Taxi limit')).toBeUndefined();
  await press('Save monthly budget');
  expect(m.save.mock.calls).toEqual([['me', july, 100, [{ category_id: 1, amount: 65 }]]]);
});
test('the editor lists a category that was saved after its own screen was closed', async () => {
  await show(<ManageBudgetScreen />);
  stored = [food, taxi, { ...taxi, id: 3, name: 'Concerts' }];
  await act(async () => { budgetChanged('me', null); });
  await press('Add category limit');
  expect(button('Concerts category')).toBeDefined();
});
test('two quick taps save once', async () => {
  await show(<ManageBudgetScreen />);
  await act(async () => { const tap = button('Save monthly budget')!.props.onPress; tap(); tap(); });
  expect(m.save).toHaveBeenCalledOnce();
  expect(m.back).toHaveBeenCalledOnce();
});
test('the form is locked during a save and opens again when it fails', async () => {
  const saving = later<void>();
  m.save.mockReturnValueOnce(saving.promise);
  await show(<ManageBudgetScreen />);
  await press('Change'); await press('Save monthly budget');
  expect([input('Amount').props.editable, input('Food limit').props.editable]).toEqual([false, false]);
  expect(all('ScrollView')[0].props.pointerEvents).toBe('none');
  await act(async () => saving.fail(offline));
  expect(texts()).toContain(SAVE_BUDGET);
  expect(input('Food limit').props.editable).toBe(true);
  await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledTimes(2);
  expect(m.back).toHaveBeenCalledOnce();
});
test('a limit added on another phone is kept and shown before saving', async () => {
  await show(<ManageBudgetScreen />);
  m.month.mockResolvedValue(month(100, july, [foodLimit, taxiLimit]));
  await type('Food limit', '50'); await press('Save monthly budget');
  expect(m.save).not.toHaveBeenCalled();
  expect(texts()).toContain(CHANGED);
  expect([input('Food limit').props.value, input('Taxi limit').props.value]).toEqual(['50', '25']);
  await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 100, [{ category_id: 1, amount: 50 }, { category_id: 2, amount: 25 }]);
});
const elsewhere = (amount: string) => `Changed to RM ${amount} somewhere else. Save again to use your amount.`;
test('an amount changed here and on another phone is never overwritten unseen', async () => {
  await show(<ManageBudgetScreen />);
  await type('Food limit', '50');
  m.month.mockResolvedValue(month(100, july, [{ ...foodLimit, amount: 75 }]));
  await press('Save monthly budget');
  expect(m.save).not.toHaveBeenCalled();
  expect(input('Food limit').props.value).toBe('50');
  expect(texts()).toEqual(expect.arrayContaining([CHANGED, elsewhere('75.00')]));
  await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 100, [{ category_id: 1, amount: 50 }]);
});
test('a monthly amount changed on both phones is reviewed too', async () => {
  await show(<ManageBudgetScreen />);
  await press('Change'); await type('Amount', '130'); await press('Done');
  m.month.mockResolvedValue(month(200));
  await press('Save monthly budget');
  expect(m.save).not.toHaveBeenCalled();
  expect(input('Amount').props.value).toBe('130');
  expect(texts()).toContain(elsewhere('200.00'));
});
test('a month deleted on another phone comes back only after a second save', async () => {
  await show(<ManageBudgetScreen />);
  m.month.mockResolvedValue({ monthlyBudget: null, categoryLimits: [], categories: [food, taxi] });
  await press('Save monthly budget');
  expect(m.save).not.toHaveBeenCalled();
  expect(texts()).toContain('This budget is no longer saved. Save again to create it.');
  await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 100, [{ category_id: 1, amount: 60 }]);
});
test('changing the form after a lost reply is not mistaken for another phone', async () => {
  await show(<ManageBudgetScreen />);
  m.save.mockRejectedValueOnce(offline);
  await type('Food limit', '50'); await press('Save monthly budget');
  m.month.mockResolvedValue(month(100, july, [{ ...foodLimit, amount: 50 }]));
  await type('Food limit', '60'); await press('Save monthly budget');
  expect(texts()).not.toContain(CHANGED);
  expect(m.save).toHaveBeenLastCalledWith('me', july, 100, [{ category_id: 1, amount: 60 }]);
});
test('a limit whose category is missing blocks the save instead of being removed', async () => {
  m.month.mockResolvedValueOnce({ ...month(100, july, [foodLimit, taxiLimit]), categories: [food] });
  await show(<ManageBudgetScreen />);
  expect(texts()).toContain(LOAD_BUDGET);
  await press('Save monthly budget');
  expect(m.save).not.toHaveBeenCalled();
  // Loaded again, now complete. Another incomplete answer right before the save still blocks it.
  m.month.mockResolvedValueOnce({ ...month(100, july, [foodLimit, taxiLimit]), categories: [food] });
  await press('Save monthly budget');
  expect(m.save).not.toHaveBeenCalled();
  expect(texts()).toContain(LOAD_BUDGET);
});
const twoLimits = month(100, july, [foodLimit, taxiLimit]);
const comeBack = () => act(async () => { m.focus.at(-1)!(); });
test('a late category answer cannot hide a limit that was just loaded', async () => {
  const slow = later<unknown>();
  m.cats.mockReturnValueOnce(slow.promise); m.month.mockResolvedValue(twoLimits);
  await show(<ManageBudgetScreen />);
  await act(async () => slow.done([food]));
  expect(input('Taxi limit').props.value).toBe('25');
  await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 100, [{ category_id: 1, amount: 60 }, { category_id: 2, amount: 25 }]);
});
test('a late category answer cannot hide a limit that was just reviewed', async () => {
  const slow = later<unknown>();
  await show(<ManageBudgetScreen />);
  m.cats.mockReturnValueOnce(slow.promise); await comeBack();
  m.month.mockResolvedValue(twoLimits);
  await type('Food limit', '50'); await press('Save monthly budget');
  expect(texts()).toContain(CHANGED);
  await act(async () => slow.done([food]));
  expect(input('Taxi limit').props.value).toBe('25');
  await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 100, [{ category_id: 1, amount: 50 }, { category_id: 2, amount: 25 }]);
});
test('a limit is left out of a save only when the user removed it', async () => {
  const categories = [food, taxi, { ...taxi, id: 3, name: 'Books' }];
  const limits = [foodLimit, { ...taxiLimit, amount: 20 }, { ...taxiLimit, id: 10, category_id: 3, amount: 10 }];
  let saves = 0;
  // Every list the server could answer with, each row removed or not, and a limit added elsewhere or not.
  for (const opened of [limits, limits.slice(0, 2)]) for (let seen = 0; seen < 8; seen += 1) for (const removed of [null, ...categories]) for (const later of [limits, opened]) {
    m.save.mockClear(); m.focus = [];
    m.month.mockResolvedValueOnce({ ...month(100, july, opened), categories });
    await show(<ManageBudgetScreen />);
    m.cats.mockResolvedValueOnce(categories.filter((_, index) => seen & (1 << index)));
    await comeBack();
    m.month.mockResolvedValue({ ...month(100, july, later), categories });
    const canRemove = removed && button(`Remove ${removed.name} limit`);
    if (canRemove) await press(`Remove ${removed.name} limit`);
    for (let tap = 0; tap < 3 && !m.save.mock.calls.length; tap += 1) await press('Save monthly budget');
    const sent = (m.save.mock.calls[0][3] as { category_id: number }[]).map((limit) => limit.category_id).sort();
    expect(sent).toEqual(later.map((limit) => limit.category_id).filter((id) => !(canRemove && removed.id === id)));
    saves += 1; await leave();
  }
  expect(saves).toBe(128);
});
test('deleting a month that changed on another phone is confirmed again', async () => {
  await show(<ManageBudgetScreen />);
  m.month.mockResolvedValue(twoLimits);
  await press("Delete this month's budget"); await confirm('Delete');
  expect(m.remove).not.toHaveBeenCalled();
  expect(input('Taxi limit').props.value).toBe('25');
  expect(m.dialog).toHaveBeenLastCalledWith('Delete monthly budget?', 'This budget was changed after you opened it. This removes the overall budget and all category limits for July 2026.', expect.anything());
  await confirm('Delete');
  expect(m.remove).toHaveBeenCalledWith('p', 'me');
  expect(m.back).toHaveBeenCalledOnce();
});
test('cancelling the second confirmation keeps the month and shows what changed', async () => {
  await show(<ManageBudgetScreen />);
  m.month.mockResolvedValue(twoLimits);
  await press("Delete this month's budget"); await confirm('Delete');
  expect(texts()).toContain(CHANGED);
  await press('Save monthly budget');
  expect(m.remove).not.toHaveBeenCalled();
  expect(m.save).toHaveBeenCalledWith('me', july, 100, [{ category_id: 1, amount: 60 }, { category_id: 2, amount: 25 }]);
});
const cancelDelete = async () => { await press("Delete this month's budget"); await confirm('Delete'); await act(async () => { m.dialog.mock.calls.at(-1)![2][0].onPress?.(); }); };
test('cancelling a delete keeps a limit whose amount was emptied', async () => {
  await show(<ManageBudgetScreen />);
  await type('Food limit', '');
  m.month.mockResolvedValue(month(120));
  await cancelDelete(); await press('Save monthly budget');
  expect(m.save).not.toHaveBeenCalled();
  expect(texts()).toContain('Enter a category limit greater than RM 0.');
  await type('Food limit', '60'); await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 120, [{ category_id: 1, amount: 60 }]);
});
test('cancelling a delete keeps a limit that an incomplete list had hidden', async () => {
  m.month.mockResolvedValue(twoLimits);
  await show(<ManageBudgetScreen />);
  m.cats.mockResolvedValueOnce([food]); await comeBack();
  expect(input('Taxi limit')).toBeUndefined();
  m.month.mockResolvedValue({ ...twoLimits, monthlyBudget: month(120).monthlyBudget });
  await cancelDelete();
  expect(input('Taxi limit').props.value).toBe('25');
  await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 120, [{ category_id: 1, amount: 60 }, { category_id: 2, amount: 25 }]);
});
test('a second change during the delete confirmation does not drop the first one', async () => {
  await show(<ManageBudgetScreen />);
  m.month.mockResolvedValue(twoLimits);
  await press("Delete this month's budget"); await confirm('Delete');
  m.month.mockResolvedValue({ ...twoLimits, monthlyBudget: month(120).monthlyBudget });
  await confirm('Delete');
  expect(m.remove).not.toHaveBeenCalled();
  await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 120, [{ category_id: 1, amount: 60 }, { category_id: 2, amount: 25 }]);
});
test('a delete is refused while a saved limit cannot be shown', async () => {
  await show(<ManageBudgetScreen />);
  m.month.mockResolvedValue({ ...twoLimits, categories: [food] });
  await press("Delete this month's budget"); await confirm('Delete');
  expect(m.remove).not.toHaveBeenCalled();
  expect(texts()).toContain(LOAD_BUDGET);
});

// Random mixes of everything that can happen while the editor is open. Whatever the order, a write may
// only drop a limit the user removed, and only replace or delete values the user has been shown.
test.each(Array.from({ length: 8 }, (_, seed) => seed + 1))('no mix of actions loses a budget value (series %i)', async (series) => {
  const everyCategory = [food, taxi, { ...taxi, id: 3, name: 'Books' }];
  let categories = everyCategory;
  type Month = { overall: number | null; limits: Record<number, number> };
  let state = series * 7919;
  const pick = <T,>(items: readonly T[]): T => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return items[(state >> 8) % items.length]; };
  const copy = (value: Month): Month => ({ overall: value.overall, limits: { ...value.limits } });
  const problems: string[] = [];
  let finished = 0;
  for (let round = 0; round < 12; round += 1) {
    let server: Month = { overall: 500, limits: pick<Record<number, number>>([{ 1: 60 }, { 1: 60, 2: 25 }]) };
    let read = copy(server); let loseReply = false;
    // What the user knows to be saved. While a reply is missing that is the month before or after the try.
    let seen = [copy(server)];
    // The editor closes itself after a save, a delete, or when the month is already gone.
    m.back.mockClear();
    const done = () => m.back.mock.calls.length > 0;
    const removed = new Set<number>(); const log: string[] = [];
    categories = everyCategory;
    const check = (what: string, sent: Month) => {
      for (const id of Object.keys(sent.limits)) if (!categories.some((category) => category.id === Number(id))) problems.push(`deleted category ${id} sent: ${log.join(', ')}`);
      for (const id of [1, 2, 3]) {
        const now = server.limits[id];
        if (now === undefined) continue;
        if (what === 'save' && sent.limits[id] === undefined && !removed.has(id)) problems.push(`limit ${id} lost: ${log.join(', ')}`);
        if (now !== sent.limits[id] && !seen.some((known) => known.limits[id] === now)) problems.push(`unseen limit ${id} replaced by ${what}: ${log.join(', ')}`);
      }
      if (server.overall !== sent.overall && !seen.some((known) => known.overall === server.overall)) problems.push(`unseen total replaced by ${what}: ${log.join(', ')}`);
    };
    m.focus = []; m.dialog.mockClear();
    m.month.mockImplementation(async () => {
      read = copy(server);
      return { categories, monthlyBudget: server.overall === null ? null : month(server.overall).monthlyBudget,
        categoryLimits: Object.entries(server.limits).map(([id, amount]) => ({ id: Number(id), category_id: Number(id), amount })) };
    });
    m.cats.mockImplementation(async () => categories);
    m.save.mockImplementation(async (_user: string, _month: string, overall: number, limits: { category_id: number; amount: number }[]) => {
      const sent = { overall, limits: Object.fromEntries(limits.map((limit) => [limit.category_id, limit.amount])) };
      check('save', sent);
      server = copy(sent); seen = [copy(sent), ...seen];
      if (loseReply) { loseReply = false; throw offline; }
    });
    m.remove.mockImplementation(async () => { check('delete', { overall: null, limits: {} }); server = { overall: null, limits: {} }; });
    await show(<ManageBudgetScreen />);
    // A row of a deleted category can still be on the screen.
    const fields = () => everyCategory.filter((category) => input(`${category.name} limit`));
    const settle = () => {
      fields().forEach((category) => removed.delete(category.id));
      if (texts().includes(CHANGED)) seen = [copy(read)];
    };
    const total = async (value: string) => { if (!input('Amount')) await press('Change'); await type('Amount', value); };
    const actions: Record<string, () => Promise<unknown>> = {
      type: async () => { const row = pick(fields().concat(food)); if (input(`${row.name} limit`)) await type(`${row.name} limit`, pick(['', '', '10', '30'])); },
      total: () => total(pick(['', '500', '600'])),
      remove: async () => { const row = pick(fields().concat(food)); if (button(`Remove ${row.name} limit`)) { await press(`Remove ${row.name} limit`); removed.add(row.id); } },
      elsewhere: async () => {
        const id = pick([1, 2, 3]); const change = pick(['set', 'set', 'drop', 'total', 'gone', 'category']);
        if (change === 'category') { if (id !== 1) { categories = categories.filter((category) => category.id !== id); delete server.limits[id]; } }
        else if (change === 'gone') server = { overall: null, limits: {} };
        else if (change === 'total' || server.overall === null) server.overall = pick([550, 650]);
        else if (change === 'set') { if (categories.some((category) => category.id === id)) server.limits[id] = pick([15, 45]); }
        else delete server.limits[id];
      },
      list: async () => { if (pick([true, true, false])) m.cats.mockResolvedValueOnce(categories.filter(() => pick([true, false]))); else m.cats.mockRejectedValueOnce(offline); await comeBack(); },
      save: () => press('Save monthly budget'),
      'save, reply lost': async () => { loseReply = true; await press('Save monthly budget'); loseReply = false; },
      delete: async () => {
        if (!button("Delete this month's budget")) return;
        m.dialog.mockClear();
        await press("Delete this month's budget"); await confirm('Delete');
        for (let opened = 2; !done() && m.dialog.mock.calls.length === opened && opened < 4; opened += 1) {
          settle();
          if (pick([true, false])) await actions.elsewhere();
          if (pick([true, true, false])) break;
          await confirm('Delete');
        }
      },
    };
    // The risky ones come up more often.
    const names = [...Object.keys(actions), 'type', 'elsewhere', 'list', 'delete', 'delete'];
    for (let step = 0; step < 9 && !done(); step += 1) { const name = pick(names); log.push(name); await actions[name](); settle(); }
    // At last the user completes the form and saves it.
    for (let tap = 0; tap < 6 && !done(); tap += 1) {
      await total('900');
      for (const row of fields()) if (!input(`${row.name} limit`).props.value) await type(`${row.name} limit`, '10');
      log.push('final save'); await press('Save monthly budget'); settle();
    }
    if (done()) finished += 1;
    await leave();
  }
  expect(problems).toEqual([]);
  expect(finished).toBe(12);
});
test('deleting a month that is already gone just closes the editor', async () => {
  await show(<ManageBudgetScreen />);
  m.month.mockResolvedValue({ monthlyBudget: null, categoryLimits: [], categories: [food, taxi] });
  await press("Delete this month's budget"); await confirm('Delete');
  expect(m.remove).not.toHaveBeenCalled();
  expect(m.back).toHaveBeenCalledOnce();
});
test('nothing is deleted when the latest month cannot be read', async () => {
  await show(<ManageBudgetScreen />);
  m.month.mockRejectedValue(offline);
  await press("Delete this month's budget"); await confirm('Delete');
  expect(m.remove).not.toHaveBeenCalled();
  expect(texts()).toContain(SAVE_BUDGET);
});
test('trying again after a lost reply saves without a false warning', async () => {
  await show(<ManageBudgetScreen />);
  m.save.mockRejectedValueOnce(offline);
  await type('Food limit', '50'); await press('Save monthly budget');
  expect(texts()).toContain(SAVE_BUDGET);
  m.month.mockResolvedValue(month(100, july, [{ ...foodLimit, amount: 50 }]));
  await press('Save monthly budget');
  expect(texts()).not.toContain(CHANGED);
  expect(m.back).toHaveBeenCalledOnce();
});
test('deleting a category while the editor is open gives no false warning', async () => {
  m.month.mockResolvedValueOnce(month(100, july, [foodLimit, taxiLimit]));
  await show(<ManageBudgetScreen />);
  stored = [food]; m.month.mockResolvedValue({ ...month(), categories: [food] });
  await act(async () => { m.focus.forEach((effect) => effect()); });
  await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 100, [{ category_id: 1, amount: 60 }]);
});
test('correcting one amount clears the other errors it caused, and only those', async () => {
  m.month.mockResolvedValue(month(100, july, [foodLimit, taxiLimit]));
  await show(<ManageBudgetScreen />);
  await type('Food limit', '125'); await type('Taxi limit', ''); await press('Save monthly budget');
  const overAllocated = 'Overall budget cannot be lower than the RM 125.00 already allocated.';
  const missing = 'Enter a category limit greater than RM 0.';
  expect(texts()).toEqual(expect.arrayContaining([overAllocated, missing]));
  await type('Food limit', '70');
  expect(texts()).not.toContain(overAllocated);
  expect(texts()).toContain(missing);
});
test('removing a limit, and deleting the month, still work', async () => {
  await show(<ManageBudgetScreen />);
  await press('Remove Food limit'); await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 100, []);
  await leave(); m.back.mockClear();
  await show(<ManageBudgetScreen />);
  await press("Delete this month's budget"); await confirm('Delete');
  expect(m.remove).toHaveBeenCalledWith('p', 'me');
  expect(m.back).toHaveBeenCalledOnce();
});
test('a new month can be created', async () => {
  m.month.mockResolvedValue({ monthlyBudget: null, categoryLimits: [], categories: [food, taxi] });
  await show(<ManageBudgetScreen />);
  await type('Amount', '850.05'); await press('Save monthly budget');
  expect(m.save).toHaveBeenCalledWith('me', july, 850.05, []);
});

// ---- Categories ----
test.each([['Taxi', true], ['Taxi', false], ['Bus', true]])('after an unanswered rename to Cab, saving %s stores that name (Cab was stored: %s)', async (name, wasStored) => {
  await show(<ManageCategoriesScreen />);
  await press('Edit Taxi'); await type('Category name', 'Cab');
  m.edit.mockImplementationOnce(wasStored ? lostReply(store) : async () => { throw offline; }); m.cats.mockRejectedValueOnce(offline);
  await press('Save changes');
  await type('Category name', name); await press('Save changes');
  expect(stored.find((row) => row.id === 2)!.name).toBe(name);
  expect(button(`Edit ${name}`)).toBeDefined();
});
test.each(['save', 'delete'])('a category %s that is refused after Back is reported', async (kind) => {
  const writing = later<void>();
  m.add.mockImplementation(async () => { await writing.promise; throw refused('23505'); });
  m.drop.mockImplementation(async () => { await writing.promise; throw refused('23503'); });
  await show(<ManageCategoriesScreen />);
  if (kind === 'save') { await type('Category name', 'Concerts'); await press('Add category'); }
  else { await press('Delete Taxi'); await confirm('Delete'); }
  m.dialog.mockClear();
  await press('Go back'); await leave();
  await act(async () => writing.done());
  expect(m.dialog.mock.calls).toEqual([['Could not update the category', expect.stringMatching(kind === 'save' ? /already exists/ : /still has transactions/)]]);
  expect(m.back).toHaveBeenCalledOnce();
});
test('a category deleted after Back disappears from the reopened list', async () => {
  const writing = later<void>();
  m.drop.mockImplementation(async () => { await writing.promise; stored = [food]; });
  await show(<ManageCategoriesScreen />);
  await press('Delete Taxi'); await confirm('Delete'); await press('Go back'); await leave();
  await show(<ManageCategoriesScreen />);
  expect(button('Edit Taxi')).toBeDefined();
  await act(async () => writing.done());
  expect(button('Edit Taxi')).toBeUndefined();
  expect(m.dialog).toHaveBeenCalledOnce();
});
test.each([1, 2, 3])('a category edit always ends as the user typed it and keeps edits made elsewhere (series %i)', async (series) => {
  let state = series * 15_485_863;
  const pick = <T,>(items: readonly T[]): T => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return items[(state >> 8) % items.length]; };
  for (let round = 0; round < 12; round += 1) {
    stored = [food, { ...taxi }];
    m.edit.mockReset(); m.cats.mockReset(); m.cats.mockImplementation(async () => [...stored]);
    m.edit.mockImplementation(async (id: number, owner: string, value: object) => store(id, owner, value));
    await show(<ManageCategoriesScreen />);
    await press('Edit Taxi');
    let colour = taxi.color; let name = 'Taxi';
    for (let step = 0; step < 5; step += 1) {
      name = pick(['Taxi', 'Cab', 'Bus']); await type('Category name', name);
      if (pick([true, false])) { colour = pick(['#111111', '#222222']); store(2, 'me', { color: colour }); }
      m.edit.mockImplementationOnce(pick([true, false]) ? lostReply(store) : async () => { throw offline; });
      m.cats.mockRejectedValueOnce(offline).mockRejectedValueOnce(offline);
      await press('Save changes');
      m.edit.mockReset(); m.edit.mockImplementation(async (id: number, owner: string, value: object) => store(id, owner, value));
      m.cats.mockReset(); m.cats.mockImplementation(async () => [...stored]);
    }
    await press('Save changes');
    expect(stored.find((row) => row.id === 2)).toMatchObject({ name, color: colour });
    expect(stored).toHaveLength(2);
    await leave();
  }
});
test('deleting a category that has transactions says why', async () => {
  m.drop.mockRejectedValue(refused('23503'));
  await show(<ManageCategoriesScreen />);
  await press('Delete Taxi'); await confirm('Delete');
  expect(texts()).toContain('This category still has transactions. Move them to another category before deleting it.');
  expect(button('Edit Taxi')).toBeDefined();
  expect(m.erase).not.toHaveBeenCalled();
});
test('deleting an unused category removes it and its image', async () => {
  stored = [food, { ...taxi, icon_image_path: 'me/taxi.jpg' }];
  await show(<ManageCategoriesScreen />);
  await press('Delete Taxi'); await confirm('Delete');
  expect(button('Edit Taxi')).toBeUndefined();
  expect(m.erase).toHaveBeenCalledWith('me/taxi.jpg');
});
test('after a failed load, a default name still cannot be added twice', async () => {
  m.cats.mockRejectedValueOnce(offline);
  await show(<ManageCategoriesScreen />);
  expect(texts()).toContain('Could not load your categories. Check your connection and try again.');
  await type('Category name', ' food '); await press('Add category');
  expect(m.add).not.toHaveBeenCalled();
  expect(texts()).toContain('A category named Food already exists.');
});
test('while the names cannot be read, nothing is added and the typed name stays', async () => {
  m.cats.mockRejectedValue(offline);
  await show(<ManageCategoriesScreen />);
  await type('Category name', 'Travel'); await press('Add category');
  expect(m.add).not.toHaveBeenCalled();
  expect(input('Category name').props.value).toBe('Travel');
});
test('a saved category is listed even when the list cannot be read again', async () => {
  m.cats.mockImplementationOnce(async () => stored).mockRejectedValue(offline);
  await show(<ManageCategoriesScreen />);
  await type('Category name', '  Travel  '); await press('Add category');
  expect(m.add).toHaveBeenCalledWith('me', expect.objectContaining({ name: 'Travel' }));
  expect(button('Edit Travel')).toBeDefined();
  expect(texts()).not.toContain(SAVE_CATEGORY);
});
test('an edit cannot start, and be wiped, while another save is running', async () => {
  const saving = later<unknown>();
  m.add.mockReturnValue(saving.promise);
  await show(<ManageCategoriesScreen />);
  await type('Category name', 'Travel'); await press('Add category');
  await press('Edit Taxi'); await press('Delete Taxi');
  expect(input('Category name').props).toMatchObject({ value: 'Travel', editable: false });
  expect(m.dialog).not.toHaveBeenCalled();
  await act(async () => saving.done({ ...taxi, id: 50, name: 'Travel' }));
  await press('Edit Taxi');
  expect(input('Category name').props.value).toBe('Taxi');
});
test('a name the database already has is explained', async () => {
  m.add.mockRejectedValue(refused('23505'));
  await show(<ManageCategoriesScreen />);
  await type('Category name', 'Travel'); await press('Add category');
  expect(texts()).toContain('A custom category with this name already exists.');
  expect(input('Category name').props.value).toBe('Travel');
});
test('a saved image is kept when only the reply was lost', async () => {
  m.edit.mockImplementation(lostReply(store));
  await show(<ManageCategoriesScreen />);
  await press('Edit Taxi'); await chooseImage(); await press('Save changes');
  expect(m.erase).not.toHaveBeenCalled();
  expect(texts()).not.toContain(SAVE_CATEGORY);
  expect(button('Add category')).toBeDefined();
});
test('an unanswered save keeps its image, and trying again uses the same one', async () => {
  await show(<ManageCategoriesScreen />);
  await press('Edit Taxi'); await chooseImage();
  m.edit.mockRejectedValueOnce(offline); m.cats.mockRejectedValueOnce(offline);
  await press('Save changes');
  expect(texts()).toContain(SAVE_CATEGORY);
  expect(m.erase).not.toHaveBeenCalled();
  await press('Save changes');
  expect(m.upload).toHaveBeenCalledOnce();
  expect(m.edit).toHaveBeenLastCalledWith(2, 'me', { icon: taxi.icon, icon_image_path: 'me/new.jpg' });
});
test('a create that was stored without a reply is recognised on the next try, with its image', async () => {
  await show(<ManageCategoriesScreen />);
  await type('Category name', 'Travel'); await chooseImage();
  m.add.mockImplementationOnce(lostReply(store.bind(null, 50))).mockRejectedValue(refused('23505'));
  m.cats.mockRejectedValueOnce(offline);
  await press('Add category'); await press('Add category');
  expect(m.erase).not.toHaveBeenCalled();
  expect(button('Edit Travel')).toBeDefined();
  expect(input('Category name').props.value).toBe('');
});
test('renaming a draft that was stored without a reply changes that category, not a second one', async () => {
  await show(<ManageCategoriesScreen />);
  await type('Category name', 'Ride'); await chooseImage();
  m.add.mockImplementationOnce(lostReply(store.bind(null, 50)));
  m.cats.mockRejectedValueOnce(offline);
  await press('Add category');
  await type('Category name', 'Bus');
  // The next change is also stored without a reply, and cannot be checked either.
  m.edit.mockImplementationOnce(lostReply(store)); m.cats.mockImplementationOnce(async () => [...stored]).mockRejectedValueOnce(offline);
  await press('Add category');
  await type('Category name', 'Train'); await press('Add category');
  expect(stored.map((row) => [row.name, row.icon_image_path])).toEqual([['Food', null], ['Taxi', null], ['Train', 'me/new.jpg']]);
  expect(m.add).toHaveBeenCalledOnce();
  await press('Delete Train'); await confirm('Delete');
  expect(m.erase.mock.calls).toEqual([['me/new.jpg']]);
});
test('an unanswered draft that was given up does not change the next new category', async () => {
  await show(<ManageCategoriesScreen />);
  await type('Category name', 'Ride');
  m.add.mockImplementationOnce(lostReply(store.bind(null, 50))); m.cats.mockRejectedValueOnce(offline);
  await press('Add category');
  await press('Edit Taxi'); await press('Cancel');
  await type('Category name', 'Bus'); await press('Add category');
  expect(stored.map((row) => row.name)).toEqual(['Food', 'Taxi', 'Ride', 'Bus']);
});
test('deleting a category keeps an image that another one uses', async () => {
  stored = [food, { ...taxi, icon_image_path: 'me/shared.jpg' }, { ...taxi, id: 3, name: 'Bus', icon_image_path: 'me/shared.jpg' }];
  await show(<ManageCategoriesScreen />);
  await press('Delete Bus'); await confirm('Delete');
  expect(m.erase).not.toHaveBeenCalled();
  await press('Delete Taxi'); await confirm('Delete');
  expect(m.erase.mock.calls).toEqual([['me/shared.jpg']]);
});
test('renaming keeps an image that another phone replaced meanwhile', async () => {
  stored = [food, { ...taxi, icon_image_path: 'me/old.jpg' }];
  await show(<ManageCategoriesScreen />);
  await press('Edit Taxi'); await type('Category name', 'Cab');
  store(2, 'me', { icon_image_path: 'me/newer.jpg' });
  await press('Save changes');
  expect(m.edit).toHaveBeenCalledWith(2, 'me', { name: 'Cab' });
  expect(stored.find((row) => row.id === 2)).toMatchObject({ name: 'Cab', icon_image_path: 'me/newer.jpg' });
  expect(m.erase.mock.calls).not.toContainEqual(['me/newer.jpg']);
});
test('choosing an icon replaces the image', async () => {
  stored = [food, { ...taxi, icon_image_path: 'me/old.jpg' }];
  await show(<ManageCategoriesScreen />);
  await press('Edit Taxi'); await press('Use a Material icon'); await press('Save changes');
  expect(m.edit).toHaveBeenCalledWith(2, 'me', { icon: taxi.icon, icon_image_path: null });
  expect(m.erase.mock.calls).toEqual([['me/old.jpg']]);
});
test('a rename that was stored without a reply is recognised, also when the image changed elsewhere', async () => {
  await show(<ManageCategoriesScreen />);
  await press('Edit Taxi'); await type('Category name', 'Cab');
  store(2, 'me', { icon_image_path: 'me/newer.jpg' });
  m.edit.mockImplementation(lostReply(store));
  await press('Save changes');
  expect(texts()).not.toContain(SAVE_CATEGORY);
  expect(button('Edit Cab')).toBeDefined();
});
const sameLookElsewhere = async () => {
  await show(<ManageCategoriesScreen />);
  await type('Category name', 'Travel');
  m.add.mockRejectedValueOnce(offline); m.cats.mockRejectedValueOnce(offline);
  await press('Add category');
  const { icon, color } = m.add.mock.calls[0][1] as { icon: string; color: string };
  // Another phone adds a category that looks exactly like the draft.
  store(77, 'me', { name: 'Travel', icon, color, icon_image_path: null });
};
test('a changed draft never overwrites a look-alike category from another phone', async () => {
  await sameLookElsewhere();
  await type('Category name', 'Bus'); await press('Add category');
  expect(m.edit).not.toHaveBeenCalled();
  expect(stored.map((row) => row.name)).toEqual(['Food', 'Taxi', 'Travel', 'Bus']);
});
test('an unchanged draft is recognised instead of being called a duplicate', async () => {
  await sameLookElsewhere();
  await press('Add category');
  expect(m.add).toHaveBeenCalledOnce();
  expect(stored.map((row) => row.name)).toEqual(['Food', 'Taxi', 'Travel']);
  expect(input('Category name').props.value).toBe('');
});
test('a refused save removes the image nobody uses', async () => {
  m.edit.mockRejectedValue(refused('23505'));
  await show(<ManageCategoriesScreen />);
  await press('Edit Taxi'); await chooseImage(); await press('Save changes');
  expect(m.erase).toHaveBeenCalledWith('me/new.jpg');
});
test('replacing an image removes the old one after the save', async () => {
  stored = [food, { ...taxi, icon_image_path: 'me/old.jpg' }];
  await show(<ManageCategoriesScreen />);
  await press('Edit Taxi');
  await press('Change personal category image'); await act(async () => { await vi.dynamicImportSettled(); });
  await press('Save changes');
  expect(m.erase.mock.calls).toEqual([['me/old.jpg']]);
});
