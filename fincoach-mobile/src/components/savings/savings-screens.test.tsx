import { createClient } from '@supabase/supabase-js';
import type { ReactElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import HomeScreen from '@/app/(app)/index';
import GoalScreen from '@/app/savings/[goalId]';
import GoalListScreen from '@/app/savings/index';
import ManageScreen from '@/app/savings/manage';
import { withMalaysiaDay } from '@/lib/transaction-date';
import type { SavingsContribution, SavingsGoal } from '@/lib/types';
import { StackActions, StackRouter } from '../../../node_modules/expo-router/build/react-navigation/routers/StackRouter.js';

// The real screens, the real data functions, the real Supabase client and the real stack of pages run
// here, against a small pretend server that behaves like the database: it keeps the balance, refuses
// too much money and a used ID, sends a limited number of rows, and can delay, refuse or lose an answer.

type Row = Record<string, unknown>;
type Kind = 'read goal' | 'read goals' | 'read history' | 'read one entry' | 'create' | 'edit' | 'delete goal' | 'add' | 'remove';
type Rule = {
  /** The request reaches the server only after this. */
  arrives?: Promise<unknown>;
  /** The server is done, but its answer reaches the phone only after this. */
  answers?: Promise<unknown>;
  /** 'timeout': the phone gives up at once, and the request reaches the server after `arrives`. */
  fails?: 'refused' | 'offline' | 'lost reply' | 'timeout';
  /** Another phone does this right before the request arrives, or right after it is done. */
  before?: () => void;
  after?: () => void;
};
type Dialog = { title: string; message: string; buttons?: { text: string; onPress?: () => void }[]; signal?: AbortSignal };

const fx = vi.hoisted(() => ({
  supabase: null as unknown as { from: (table: string) => unknown },
  session: null as { user: { id: string } } | null,
  params: {} as Record<string, string | undefined>,
  navigate: (() => {}) as (action: string, href?: unknown) => void,
  preferences: vi.fn(), alerts: [] as { title: string }[], dialogs: [] as unknown[],
  phone: new Map<string, string>(),
  /** The next reads or writes of the phone's own storage fail. */
  broken: { reads: 0, writes: 0 },
  /** The next write waits for this. */
  slowWrite: null as Promise<unknown> | null,
  signIn: 0,
  hardwareBack: [] as (() => boolean)[],
  coverScreen: () => {}, uncoverScreen: () => {}, onResume: new Set<(state: string) => void>(),
  /** False when this page was opened straight from a link. */
  hasPageBelow: true,
}));

vi.mock('react-native', () => ({
  ActivityIndicator: 'Busy', KeyboardAvoidingView: 'Keyboard', Modal: 'Modal', Pressable: 'Pressable', ScrollView: 'ScrollView', View: 'View', Platform: { OS: 'android' },
  AppState: { addEventListener: (_: string, listener: (state: string) => void) => { fx.onResume.add(listener); return { remove: () => { fx.onResume.delete(listener); } }; } },
  BackHandler: {
    addEventListener: (_: string, listener: () => boolean) => {
      fx.hardwareBack.push(listener);
      return { remove: () => { fx.hardwareBack.splice(fx.hardwareBack.indexOf(listener), 1); } };
    },
  },
}));
vi.mock('expo-router', async () => {
  const { useEffect, useState } = await import('react');
  const covers = new Set<{ stop?: void | (() => void); effect: () => void | (() => void) }>();
  const focus = new Set<(focused: boolean) => void>();
  fx.coverScreen = () => { focus.forEach((set) => set(false)); covers.forEach((cover) => { cover.stop?.(); cover.stop = undefined; }); };
  fx.uncoverScreen = () => { focus.forEach((set) => set(true)); covers.forEach((cover) => { cover.stop = cover.effect(); }); };
  const go = (action: string) => (href?: unknown) => fx.navigate(action, href);
  return {
    router: { push: go('push'), replace: go('replace'), dismissTo: go('dismissTo'), back: go('back'), canGoBack: () => fx.hasPageBelow },
    useLocalSearchParams: () => fx.params,
    useIsFocused: () => {
      const [focused, setFocused] = useState(true);
      useEffect(() => { focus.add(setFocused); return () => { focus.delete(setFocused); }; }, []);
      return focused;
    },
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(() => {
      const cover = { effect, stop: effect() };
      covers.add(cover);
      return () => { covers.delete(cover); cover.stop?.(); };
    }, [effect]),
  };
});
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => { if (fx.broken.reads-- > 0) throw new Error('unreadable'); return fx.phone.get(key) ?? null; },
    setItem: async (key: string, value: string) => {
      const slow = fx.slowWrite;
      fx.slowWrite = null;
      await slow;
      if (fx.broken.writes-- > 0) throw new Error('storage full');
      fx.phone.set(key, value);
    },
    removeItem: async (key: string) => { if (fx.broken.writes-- > 0) throw new Error('storage full'); fx.phone.delete(key); },
  },
}));
vi.mock('expo-crypto', async () => ({ randomUUID: (await import('node:crypto')).randomUUID }));
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('@expo/vector-icons', () => ({ MaterialIcons: 'Icon' }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text', AppTextInput: 'Input' }));
vi.mock('@/components/ui/app-dialog', () => ({
  appDialog: { open: async (title: string, message: string, buttons: unknown, options?: { signal?: AbortSignal }) => { if (!options?.signal?.aborted) fx.dialogs.push({ title, message, buttons, signal: options?.signal }); } },
}));
vi.mock('@/components/notifications/notification-bell', () => ({ NotificationBell: 'Bell' }));
vi.mock('@/components/transactions/transaction-row', () => ({ TransactionRow: 'Row' }));
vi.mock('@/lib/export-files', () => ({ currentSignIn: () => fx.signIn }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ session: fx.session }) }));
vi.mock('@/lib/budget', () => ({ fetchMonthlyBudget: async () => null, fetchBudgetMonth: async () => null }));
vi.mock('@/lib/budget-warning-setting', () => ({ loadBudgetWarningPercent: async () => 80 }));
vi.mock('@/lib/transactions', () => ({ fetchTransactions: async () => [] }));
vi.mock('@/lib/alerts', () => ({
  ensureNotificationPreferences: fx.preferences,
  createIdempotentAlert: async (_: string, alert: { title: string }) => { fx.alerts.push(alert); return alert; },
}));
vi.mock('@/lib/supabase', () => ({ supabase: { from: (table: string) => fx.supabase.from(table) } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---- The pretend server ----
const ME = '1082e55a-6033-42c4-8adb-450f8b501780';
const NOTES = `fincoach:unconfirmed-savings:${ME}`;
const GOAL = '64926a42-cbc8-4236-ba9f-6bf10615782f';
const laptop: SavingsGoal = {
  id: GOAL, user_id: ME, name: 'Laptop', current_amount: 0, target_amount: 100, deadline: '2027-01-15',
  created_at: '2026-12-20T06:00:00.000000+00:00', updated_at: '2026-12-20T06:00:00.000000+00:00',
};
let goals: SavingsGoal[];
let history: SavingsContribution[];
let rules: Partial<Record<Kind, Rule[]>>;
let log: { kind: Kind; sent: Row | null; prefer: string }[];
let lastId: number;
let version: number;
let rowLimit: number;

const plan = (kind: Kind, ...next: Rule[]) => { rules[kind] = [...(rules[kind] ?? []), ...next]; };
const sent = (kind: Kind) => log.filter((entry) => entry.kind === kind).map((entry) => entry.sent);
const goal = () => goals.find((row) => row.id === GOAL)!;
const nextVersion = () => `2026-12-29T05:00:00.${String(++version).padStart(6, '0')}+00:00`;

/** What the balance trigger does. */
function settleGoal(id: string) {
  const total = history.filter((row) => row.goal_id === id).reduce((sum, row) => sum + Math.round(row.amount * 100), 0) / 100;
  goals = goals.map((row) => (row.id === id ? { ...row, current_amount: total, updated_at: nextVersion() } : row));
}
/** Another phone, or the state before the test. */
function contribute(amount: number, other: Partial<SavingsContribution> = {}) {
  history = [...history, { id: ++lastId, goal_id: GOAL, amount, contributed_on: '2026-12-21', note: null, created_at: nextVersion(), ...other }];
  settleGoal(GOAL);
}
function changeGoal(change: Partial<SavingsGoal>) {
  goals = goals.map((row) => (row.id === GOAL ? { ...row, updated_at: nextVersion(), ...change } : row));
}
function dropGoal() { goals = goals.filter((row) => row.id !== GOAL); history = []; }

function kindOf(method: string, table: string, query: URLSearchParams): Kind {
  const isGoal = table === 'savings_goals';
  if (method === 'POST') return isGoal ? 'create' : 'add';
  if (method === 'PATCH') return 'edit';
  if (method === 'DELETE') return isGoal ? 'delete goal' : 'remove';
  if (isGoal) return query.has('id') ? 'read goal' : 'read goals';
  return query.has('id') ? 'read one entry' : 'read history';
}

function answer(method: string, table: string, query: URLSearchParams, body: Row | null, asObject: boolean): Response {
  const reply = (data: unknown, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
  const refuse = (code: string, status = 400) => reply({ code, message: 'refused', details: null, hint: null }, status);
  const one = (rows: Row[]) => (!asObject ? reply(rows) : rows.length === 1 ? reply(rows[0]) : refuse('PGRST116', 406));
  const isGoal = table === 'savings_goals';
  const matches = (row: Row) => [...query].every(([key, value]) => !value.startsWith('eq.') || String(row[key]) === value.slice(3));

  if (method === 'POST') {
    if (isGoal) {
      if (goals.some((row) => row.id === body!.id)) return refuse('23505', 409);
      const row = { ...laptop, id: `made-${goals.length}`, current_amount: 0, created_at: nextVersion(), updated_at: nextVersion(), ...body } as SavingsGoal;
      goals = [...goals, row];
      return one([row]);
    }
    const parent = goals.find((row) => row.id === body!.goal_id);
    if (!parent) return refuse('23503', 409);
    if (Math.round((parent.current_amount + Number(body!.amount)) * 100) > Math.round(parent.target_amount * 100)) return refuse('P0001');
    contribute(Number(body!.amount), body as Partial<SavingsContribution>);
    return one([history.at(-1)!]);
  }
  if (method === 'PATCH') {
    const changed = goals.filter(matches).map((row) => ({ ...row, ...body }));
    goals = goals.map((row) => changed.find((other) => other.id === row.id) ?? row);
    return one(changed);
  }
  if (method === 'DELETE') {
    const gone: Row[] = (isGoal ? goals : history).filter(matches);
    if (isGoal) {
      goals = goals.filter((row) => !gone.includes(row));
      history = history.filter((row) => goals.some((parent) => parent.id === row.goal_id));
    } else {
      history = history.filter((row) => !gone.includes(row));
      gone.forEach((row) => settleGoal(String(row.goal_id)));
    }
    return one(gone);
  }
  const order = (query.get('order') ?? '').split(',').filter(Boolean).map((part) => part.split('.'));
  const rows = ((isGoal ? goals : history) as Row[]).filter(matches).sort((a, b) => {
    for (const [column, direction] of order) {
      const [x, y] = [a[column], b[column]] as (string | number | null)[];
      if (x === y) continue;
      if (x === null || y === null) return x === null ? 1 : -1;
      return (x < y ? -1 : 1) * (direction === 'desc' ? -1 : 1);
    }
    return 0;
  });
  if (!query.has('offset')) return one(rows);
  const from = Number(query.get('offset'));
  const part = rows.slice(from, from + Math.min(Number(query.get('limit')), rowLimit));
  return reply(part, 200, { 'content-range': `${part.length ? `${from}-${from + part.length - 1}` : '*'}/${rows.length}` });
}

const server: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const headers = new Headers(init?.headers);
  const body = init?.body ? JSON.parse(String(init.body)) as Row : null;
  const table = url.pathname.split('/').pop()!;
  const kind = kindOf(init!.method!, table, url.searchParams);
  log.push({ kind, sent: body, prefer: headers.get('prefer') ?? '' });
  const rule = rules[kind]?.shift() ?? {};
  const arrive = () => {
    rule.before?.();
    const result = answer(init!.method!, table, url.searchParams, body, (headers.get('accept') ?? '').includes('pgrst.object'));
    rule.after?.();
    return result;
  };
  const lost = () => { throw new TypeError('Network request failed'); };
  if (rule.fails === 'timeout') { void rule.arrives!.then(arrive); return lost(); }
  await rule.arrives;
  if (rule.fails === 'offline') return lost();
  // The client repeats a read after a lost connection, with seconds in between, so a read is refused.
  if (rule.fails === 'refused') return new Response(JSON.stringify({ code: '57014', message: 'Query canceled.' }), { status: 400, headers: { 'content-type': 'application/json' } });
  const result = arrive();
  await rule.answers;
  return rule.fails === 'lost reply' ? lost() : result;
};
fx.supabase = createClient('https://mock.supabase.test', 'offline-test-only', {
  auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: withMalaysiaDay(server) },
});

// ---- The stack of pages ----
const pages = { routeNames: ['(app)', 'savings/index', 'savings/[goalId]', 'savings/manage', 'alerts/index'], routeParamList: {}, routeGetIdList: {} };
const stackRouter = StackRouter({ initialRouteName: '(app)' });
let stack: ReturnType<typeof stackRouter.getInitialState>;
let moves: string[];
const stackNames = () => stack.routes.map((route) => route.name);
function move(action: string, href?: unknown) {
  const { pathname, params } = (typeof href === 'string' ? { pathname: href } : href ?? { pathname: '' }) as { pathname: string; params?: object };
  const name = pathname === '/savings' ? 'savings/index' : pathname.slice(1);
  const actions = { push: () => StackActions.push(name, params), replace: () => StackActions.replace(name, params), dismissTo: () => StackActions.popTo(name, params), back: () => StackActions.pop(1) };
  stack = stackRouter.getStateForAction(stack, actions[action as keyof typeof actions](), pages) as typeof stack;
  moves.push(action);
}
const openPages = (...hrefs: unknown[]) => { hrefs.forEach((href) => move('push', href)); moves = []; };
const detailPage = { pathname: '/savings/[goalId]', params: { goalId: GOAL } };
const managePage = { pathname: '/savings/manage', params: { goalId: GOAL } };

// ---- The person holding the phone ----
let tree: ReactTestRenderer | undefined;
const all = (type: string) => tree!.root.findAllByType(type as never);
const texts = () => all('Text').map((node) => node.children.filter((child) => typeof child !== 'object').join(''));
const page = () => texts().join('\n');
const button = (label: string) => all('Pressable').find((node) => node.props.accessibilityLabel === label
  || node.findAllByType('Text' as never).some((text) => text.children.join('') === label));
const settle = () => act(async () => { for (let turn = 0; turn < 40; turn += 1) await new Promise((resolve) => setImmediate(resolve)); });
const tap = async (label: string, times = 1) => {
  const found = button(label);
  expect(found, `${label}, on:\n${page()}`).toBeDefined();
  expect(Boolean(found!.props.disabled), `${label} is disabled`).toBe(false);
  await act(async () => { for (let count = 0; count < times; count += 1) found!.props.onPress(); });
  await settle();
};
const field = (label: string) => tree!.root.findByProps({ accessibilityLabel: label });
const type = (label: string, value: string) => act(async () => { field(label).props.onChangeText(value); });
const show = async (screen: ReactElement) => { await act(async () => { tree = create(screen); }); await settle(); };
const leave = () => act(async () => { tree?.unmount(); tree = undefined; });
const refocus = async () => { await act(async () => { fx.coverScreen(); }); await act(async () => { fx.uncoverScreen(); }); await settle(); };
const resume = async () => { await act(async () => { [...fx.onResume].forEach((listener) => listener('active')); }); await settle(); };
const dialogs = () => fx.dialogs as Dialog[];
const answerDialog = async (label: string) => {
  const last = dialogs().at(-1)!;
  if (!last.signal?.aborted) await act(async () => { last.buttons!.find((item) => item.text === label)!.onPress?.(); });
  await settle();
};
const later = () => { let release!: () => void; const promise = new Promise<void>((resolve) => { release = resolve; }); return { promise, release }; };

const AMOUNT = 'Contribution amount in Ringgit Malaysia';
const TARGET = 'Target amount in Ringgit Malaysia';
const record = async (amount: string, taps = 1) => { await tap('Add contribution'); await type(AMOUNT, amount); await tap('Save contribution', taps); };
const showGoal = () => { openPages('/savings', detailPage); return show(<GoalScreen />); };
const showEdit = () => { openPages('/savings', detailPage, managePage); return show(<ManageScreen />); };
const showNew = () => { fx.params = {}; goals = []; openPages('/savings', '/savings/manage'); return show(<ManageScreen />); };
const alertTitles = () => fx.alerts.map((alert) => alert.title);

const SAVED = 'Contribution saved. Refresh to see your new total.';
const UNSURE = 'We couldn’t confirm this contribution. Check your history before adding it again.';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-29T06:00:00Z'));
  goals = [{ ...laptop }]; history = []; rules = {}; log = []; lastId = 0; version = 0; rowLimit = Infinity;
  fx.phone.clear(); fx.broken.reads = fx.broken.writes = 0;
  // Every test is a new sign-in, so nothing that the app remembers reaches the next one.
  fx.signIn += 1;
  fx.slowWrite = null;
  fx.session = { user: { id: ME } }; fx.params = { goalId: GOAL }; fx.alerts = []; fx.dialogs = [];
  fx.preferences.mockReset().mockResolvedValue({ savings_enabled: true, savings_milestones_enabled: true });
  stack = stackRouter.getInitialState(pages); moves = []; fx.navigate = move; fx.hasPageBelow = true;
});
afterEach(async () => {
  await leave();
  vi.useRealTimers();
});

describe('adding a contribution', () => {
  it('reaches the target exactly, and opens the goal again after a confirmed removal', async () => {
    await showGoal();
    await record('100');
    expect(texts()).toEqual(expect.arrayContaining(['Goal reached!', '100%']));
    expect(button('Add contribution')).toBeUndefined();
    expect(alertTitles()).toContain('Savings goal completed');
    await tap('Delete RM 100.00 contribution');
    expect(history).toHaveLength(1);
    await answerDialog('Delete');
    expect(history).toHaveLength(0);
    expect(texts()).toContain('0%');
    expect(button('Add contribution')).toBeDefined();
  });

  it('is sent once, however fast Save is tapped', async () => {
    await showGoal();
    await record('20', 3);
    expect(sent('add')).toHaveLength(1);
    expect(goal().current_amount).toBe(20);
  });

  it('after a lost answer only reads, and leaves the decision to the user', async () => {
    await showGoal();
    plan('add', { fails: 'lost reply' });
    await record('20');
    expect(texts()).toContain(UNSURE);
    expect(button('Save contribution')).toBeUndefined();
    expect(button('Add contribution')).toBeUndefined();
    expect(texts()).not.toContain('0%');
    await tap('Check history');
    expect(page()).toContain('Your history has an entry that looks the same. Is it the one you tried to add?');
    expect(page()).toContain('Saved on 29 Dec 2026');
    // Above the figures, so it is seen first on a small phone too.
    expect(texts().indexOf('We couldn’t confirm this contribution')).toBeLessThan(texts().indexOf('REMAINING'));
    expect(texts()).toContain('20%');
    expect(sent('add')).toHaveLength(1);
    await tap('Yes, it was saved');
    // An equal second payment that is meant is still possible.
    await record('20');
    expect(history.map((row) => row.amount)).toEqual([20, 20]);
    expect(goal().current_amount).toBe(40);
  });

  it('adds it again only after the user decided to', async () => {
    await showGoal();
    plan('add', { fails: 'offline' });
    await tap('Add contribution');
    await type('Contribution note', 'Part-time pay');
    await type(AMOUNT, '20');
    await tap('Save contribution');
    await tap('Check history');
    expect(page()).toContain('It is not in your history yet, but it may still arrive. Check your history before adding it again.');
    await tap('Check history');
    expect(sent('add')).toHaveLength(1);
    await tap('Add it again');
    await answerDialog('Add again');
    expect(field(AMOUNT).props.value).toBe('20');
    expect(field('Contribution note').props.value).toBe('Part-time pay');
    expect(sent('add')).toHaveLength(1);
    await tap('Save contribution');
    expect(history).toHaveLength(1);
    expect(texts()).toContain('20%');
  });

  it('finds one that arrives after the first check', async () => {
    const slow = later();
    await showGoal();
    plan('add', { fails: 'timeout', arrives: slow.promise });
    await record('20');
    await tap('Check history');
    expect(button('Yes, it was saved')).toBeUndefined();
    await act(async () => { slow.release(); });
    await tap('Check history');
    expect(button('Yes, it was saved')).toBeDefined();
    expect(sent('add')).toHaveLength(1);
  });

  it('does not offer an equal entry that was there before', async () => {
    contribute(20, { contributed_on: '2026-12-29' });
    await showGoal();
    plan('add', { fails: 'offline' });
    await record('20');
    await tap('Check history');
    expect(button('Yes, it was saved')).toBeUndefined();
  });

  it('still asks after the page was closed and opened again', async () => {
    await showGoal();
    plan('add', { fails: 'lost reply' });
    await record('20');
    await leave();
    expect([...fx.phone.values()].join()).toContain('"amount":20');
    await show(<GoalScreen />);
    expect(button('Yes, it was saved')).toBeDefined();
    expect(button('Add contribution')).toBeUndefined();
    expect(sent('add')).toHaveLength(1);
  });

  it('settles by itself when the answer comes after a logout, without a word to the next person', async () => {
    const slow = later();
    await showGoal();
    plan('add', { answers: slow.promise });
    await record('25');
    fx.session = null;
    await act(async () => { tree!.update(<GoalScreen />); });
    await settle();
    expect([...fx.phone.values()].join()).toContain('"amount":25');
    await act(async () => { slow.release(); });
    await settle();
    expect(fx.phone.size).toBe(0);
    expect(page()).not.toContain('Laptop');
    expect(dialogs()).toHaveLength(0);
    expect(moves).toEqual([]);
    expect(sent('add')).toHaveLength(1);
  });

  it('keeps the first try open until the second one is sent', async () => {
    await showGoal();
    plan('add', { fails: 'offline' });
    await record('20');
    contribute(90);
    await tap('Check history');
    await tap('Add it again');
    expect(dialogs().at(-1)!.message).toContain('Only RM 10.00 is left to save now, so change the amount first.');
    await answerDialog('Add again');
    expect(page()).toContain('Your first try of RM 20.00 is still unconfirmed.');
    await tap('Save contribution');
    expect(texts()).toContain('Contribution cannot exceed the RM 10.00 remaining.');
    // Closing the form decides nothing.
    await tap('Close contribution form');
    expect(texts()).toContain('We couldn’t confirm this contribution');
    await tap('Add it again');
    await answerDialog('Add again');
    await type(AMOUNT, '10');
    await tap('Save contribution');
    expect(goal().current_amount).toBe(100);
    expect(texts()).not.toContain('We couldn’t confirm this contribution');
    expect(fx.phone.size).toBe(0);
  });

  describe('again, after a lost answer', () => {
    const AGAIN = 'RM 20.00 · 29 Dec 2026';
    const matches = () => texts().filter((text) => text === AGAIN).length - 1;
    const lose = async () => {
      const slow = later();
      await showGoal();
      plan('add', { fails: 'timeout', arrives: slow.promise });
      await record('20');
      await tap('Check history');
      return async () => { await act(async () => { slow.release(); }); await settle(); };
    };

    it.each(['at once', 'after the app came back'])('stops when the first one has arrived in the open form (%s)', async (when) => {
      const arrive = await lose();
      await tap('Add it again');
      await answerDialog('Add again');
      await type('Contribution note', 'second one');
      await arrive();
      if (when === 'at once') {
        await tap('Save contribution');
        expect(page()).toContain('Nothing was added. Your history or your first try has changed since you decided.');
      } else await resume();
      expect(sent('add')).toHaveLength(1);
      expect(goal().current_amount).toBe(20);
      // The new entry is shown, and nothing is decided yet.
      expect(matches()).toBe(1);
      expect(button('Save contribution')).toBeUndefined();
      expect(fx.phone.size).toBe(1);
      // The user can still want a second one. What they typed is still there.
      await tap('No, add it again');
      await answerDialog('Add again');
      expect(field('Contribution note').props.value).toBe('second one');
      await tap('Save contribution');
      expect(history.map((row) => [row.amount, row.note])).toEqual([[20, null], [20, 'second one']]);
      expect(fx.phone.size).toBe(0);
    });

    it('asks again when a second entry looks the same', async () => {
      const arrive = await lose();
      contribute(20, { contributed_on: '2026-12-29' });
      await tap('Check history');
      expect(matches()).toBe(1);
      await arrive();
      const asked = dialogs().length;
      await tap('No, add it again');
      expect(dialogs()).toHaveLength(asked);
      expect(page()).toContain('Your history has changed just now. Check it before you decide.');
      expect(matches()).toBe(2);
      await tap('No, add it again');
      await answerDialog('Add again');
      await tap('Save contribution');
      expect(history).toHaveLength(3);
    });

    it('stops when a backup may have been restored since the decision', async () => {
      await lose();
      await tap('Add it again');
      await answerDialog('Add again');
      await (await import('@/lib/savings-attempts')).markRestored(ME);
      await tap('Save contribution');
      expect(sent('add')).toHaveLength(1);
      expect(page()).toContain('A backup may have been restored since your attempt.');
    });

    it('stops when the first one is answered while the form is open', async () => {
      const slow = later();
      await showGoal();
      plan('add', { answers: slow.promise });
      await record('20');
      // The user has waited long enough, leaves and comes back. The request is still on its way.
      vi.setSystemTime(new Date('2026-12-29T06:01:00Z'));
      await tap('Go back');
      await leave();
      history = []; settleGoal(GOAL);
      await show(<GoalScreen />);
      await tap('Add it again');
      await answerDialog('Add again');
      contribute(20, { contributed_on: '2026-12-29' });
      await act(async () => { slow.release(); });
      await settle();
      expect(fx.phone.size).toBe(0);
      await tap('Save contribution');
      expect(sent('add')).toHaveLength(1);
      expect(page()).toContain('Nothing was added. Your history or your first try has changed since you decided.');
      await tap('Save contribution');
      expect(sent('add')).toHaveLength(2);
    });

    it('adds an equal one when nothing has changed', async () => {
      const arrive = await lose();
      await arrive();
      await tap('Check history');
      await tap('No, add it again');
      await answerDialog('Add again');
      await resume();
      await tap('Save contribution');
      expect(history.map((row) => row.amount)).toEqual([20, 20]);
    });
  });

  it('offers no second try once the goal is full, and explains why', async () => {
    await showGoal();
    plan('add', { fails: 'offline' });
    await record('20');
    await tap('Check history');
    // It fills up between the last look and the tap.
    contribute(100);
    const asked = dialogs().length;
    await tap('Add it again');
    expect(dialogs()).toHaveLength(asked);
    expect(page()).toContain('This goal has reached its target, so nothing more can be added.');
    expect(button('Add it again')).toBeUndefined();
    expect(fx.phone.size).toBe(1);
    await tap('Dismiss without adding');
    await answerDialog('Cancel');
    expect(texts()).toContain('We couldn’t confirm this contribution');
    await tap('Dismiss without adding');
    await answerDialog('Dismiss');
    expect(texts()).not.toContain('We couldn’t confirm this contribution');
    expect(fx.phone.size).toBe(0);
    expect(sent('add')).toHaveLength(1);
  });

  it('shows an entry from a restored backup only as a possible match, with its own time', async () => {
    contribute(5); contribute(20, { contributed_on: '2026-12-29', created_at: '2026-12-29T01:30:00+00:00' });
    const backup = structuredClone(history);
    history = history.slice(0, 1); settleGoal(GOAL);
    await showGoal();
    plan('add', { fails: 'offline' });
    await record('20');
    history = backup; settleGoal(GOAL);
    const { markRestored } = await import('@/lib/savings-attempts');
    await markRestored(ME);
    await tap('Check history');
    expect(page()).toContain('You tried this on 29 Dec 2026, 2:00');
    expect(page()).toContain('Saved on 29 Dec 2026, 9:30');
    expect(page()).toContain('A backup may have been restored since your attempt. An older entry could look the same.');
    expect(page()).not.toContain('new entry');
    // Looking never settles it.
    await refocus();
    expect(texts()).toContain('We couldn’t confirm this contribution');
    expect(fx.phone.size).toBe(1);
  });

  it('sends nothing and keeps what was typed when the phone cannot write it down first', async () => {
    await showGoal();
    fx.broken.writes = 1;
    await record('20');
    expect(sent('add')).toHaveLength(0);
    expect(page()).toContain('Nothing was added. This phone could not write it down first.');
    expect(field(AMOUNT).props.value).toBe('20');
    await tap('Save contribution');
    expect(sent('add')).toHaveLength(1);
    expect(goal().current_amount).toBe(20);
  });

  it('changes nothing while the phone cannot tell what is unconfirmed', async () => {
    await showGoal();
    plan('add', { fails: 'lost reply' });
    await record('20');
    await leave();
    fx.broken.reads = 1;
    await show(<GoalScreen />);
    expect(texts()).toContain('This phone could not check for unconfirmed changes. Refresh before you change anything.');
    expect(button('Add contribution')!.props.disabled).toBe(true);
    await tap('Refresh');
    expect(button('Yes, it was saved')).toBeDefined();
  });

  it('shows the total of a saved contribution only once it was read', async () => {
    await showGoal();
    // The goal is read before the money is added, and afterwards for the page and for the milestone.
    plan('read history', {}, { fails: 'refused' }, { fails: 'refused' });
    await record('100');
    expect(goal().current_amount).toBe(100);
    expect(texts()).toContain(SAVED);
    expect(texts()).not.toContain('0%');
    for (const label of ['Add contribution', 'Save contribution', 'Delete goal', 'Edit goal']) expect(button(label)).toBeUndefined();
    expect(fx.alerts).toHaveLength(0);
    await tap('Refresh');
    expect(texts()).toEqual(expect.arrayContaining(['100%', 'Goal reached!']));
    expect(texts()).not.toContain(SAVED);
    expect(alertTitles()).toContain('Savings goal completed');
    expect(sent('add')).toHaveLength(1);
  });

  it('explains the current limit when another phone was first, and keeps what was typed', async () => {
    await showGoal();
    contribute(90);
    await record('20');
    expect(sent('add')).toHaveLength(0);
    expect(texts()).toEqual(expect.arrayContaining(['90%', 'Contribution cannot exceed the RM 10.00 remaining.', 'Nothing was added. This goal has RM 10.00 left to save now.']));
    expect(field(AMOUNT).props.value).toBe('20');
  });

  it('explains it too when the database refuses the money', async () => {
    await showGoal();
    plan('add', { before: () => contribute(90) });
    await record('20');
    expect(history.map((row) => row.amount)).toEqual([90]);
    expect(texts()).toEqual(expect.arrayContaining(['90%', 'Contribution cannot exceed the RM 10.00 remaining.']));
    // It was answered, so nothing is left to confirm.
    await type(AMOUNT, '10');
    await tap('Save contribution');
    expect(goal().current_amount).toBe(100);
  });

  it('sends nothing when the goal cannot be read first', async () => {
    await showGoal();
    plan('read goal', { fails: 'refused' });
    await record('20');
    expect(sent('add')).toHaveLength(0);
    expect(texts()).toContain('Nothing was added. Check your connection and try again.');
    await tap('Save contribution');
    expect(goal().current_amount).toBe(20);
  });

  it.each(['2026-12-28T16:01:00Z', '2026-12-28T23:59:00Z'])('uses the day in Malaysia at %s', async (now) => {
    vi.setSystemTime(new Date(now));
    await showGoal();
    await record('10');
    expect(sent('add')).toEqual([expect.objectContaining({ contributed_on: '2026-12-29' })]);
    expect(log.find((entry) => entry.kind === 'add')!.prefer).toContain('timezone=Asia/Kuala_Lumpur');
  });

  it('starts with the new day after midnight, but keeps a day the user chose', async () => {
    await showGoal();
    vi.setSystemTime(new Date('2026-12-30T06:00:00Z'));
    await tap('Add contribution');
    expect(texts()).toContain('30 Dec 2026');
    await tap('Contribution date');
    expect(button('Remove deadline')).toBeUndefined();
    await tap('27 Dec 2026');
    vi.setSystemTime(new Date('2026-12-31T06:00:00Z'));
    await resume();
    await type(AMOUNT, '10');
    await tap('Save contribution');
    expect(sent('add')).toEqual([expect.objectContaining({ contributed_on: '2026-12-27' })]);
  });
});

describe('milestone alerts', () => {
  it('counts what another phone added before', async () => {
    await showGoal();
    contribute(15);
    await record('15');
    expect(goal().current_amount).toBe(30);
    expect(alertTitles()).toEqual(['25% savings milestone reached']);
  });

  it('uses the target as it is now', async () => {
    await showGoal();
    changeGoal({ target_amount: 200 });
    await record('100');
    expect(texts()).toContain('50%');
    expect(alertTitles()).toEqual(['25% savings milestone reached', '50% savings milestone reached']);
  });

  it.each([
    ['the target changed meanwhile', () => changeGoal({ target_amount: 200 })],
    ['another payment came in meanwhile', () => contribute(30)],
  ])('says nothing when %s', async (_, after) => {
    await showGoal();
    plan('add', { after });
    await record('60');
    expect(fx.alerts).toHaveLength(0);
    expect(texts()).not.toContain(SAVED);
  });

  it('is tried again without adding the money again', async () => {
    fx.preferences.mockRejectedValueOnce(new Error('offline'));
    await showGoal();
    await record('25');
    expect(texts()).toContain('25%');
    expect(dialogs().at(-1)!.title).toBe('Contribution saved');
    await answerDialog('Retry sync');
    expect(sent('add')).toHaveLength(1);
    expect(alertTitles()).toEqual(['25% savings milestone reached']);
  });

  it('is dropped when the goal changed before the second try', async () => {
    fx.preferences.mockRejectedValueOnce(new Error('offline'));
    await showGoal();
    await record('25');
    changeGoal({ target_amount: 500 });
    await answerDialog('Retry sync');
    expect(fx.alerts).toHaveLength(0);
    expect(texts()).toContain('5%');
  });

  it('says nothing about a payment that was removed while it waited', async () => {
    const slow = later();
    fx.preferences.mockImplementationOnce(async () => { await slow.promise; return { savings_enabled: true, savings_milestones_enabled: true }; });
    await showGoal();
    await record('100');
    expect(texts()).toContain('Goal reached!');
    await tap('Delete RM 100.00 contribution');
    await answerDialog('Delete');
    expect(texts()).toContain('0%');
    await act(async () => { slow.release(); });
    await settle();
    expect(fx.alerts).toHaveLength(0);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])('believes no old answer, whichever of the reads after the payment is late (%i)', async (position) => {
    const [old, fresh] = [later(), later()];
    await showGoal();
    const reads = Array.from({ length: position + 1 }, (): Rule => ({}));
    plan('read goal', ...reads, { answers: old.promise }, { answers: fresh.promise });
    await record('100');
    changeGoal({ target_amount: 200 });
    fx.alerts = [];
    await refocus();
    await act(async () => { old.release(); });
    await settle();
    await act(async () => { fresh.release(); });
    await settle();
    // The target was 100 when this was read, and is 200 now.
    expect(fx.alerts).toHaveLength(0);
    expect(texts()).toContain('50%');
  });

  describe('while a removal can still arrive', () => {
    const setUp = async (removed: '30' | '70') => {
      const [prefs, slow] = [later(), later()];
      fx.preferences.mockImplementationOnce(async () => { await prefs.promise; return { savings_enabled: true, savings_milestones_enabled: true }; });
      contribute(30);
      await showGoal();
      await record('70');
      plan('remove', { fails: 'timeout', arrives: slow.promise });
      await tap(`Delete RM ${removed}.00 contribution`);
      await answerDialog('Delete');
      await tap('Refresh');
      await act(async () => { prefs.release(); });
      await settle();
      expect(texts()).toEqual(expect.arrayContaining(['100%', 'We couldn’t confirm this removal']));
      expect(fx.alerts).toHaveLength(0);
      return async () => { await act(async () => { slow.release(); }); await settle(); };
    };

    it.each(['30', '70'] as const)('waits, and stays silent when the removal of RM %s arrives', async (removed) => {
      const arrive = await setUp(removed);
      await arrive();
      await tap('Check again');
      expect(texts()).toContain(removed === '30' ? '70%' : '30%');
      expect(alertTitles()).not.toContain('Savings goal completed');
    });

    it('sends them once the user stops waiting and the total still holds', async () => {
      await setUp('30');
      await tap('Stop waiting');
      expect(alertTitles()).toEqual(['50% savings milestone reached', '75% savings milestone reached', 'Savings goal completed']);
      expect(sent('add')).toHaveLength(1);
      expect(sent('remove')).toHaveLength(1);
    });
  });

  describe('that had to wait, after the goal was closed and opened again', () => {
    /** RM 30 + RM 70 reaches the target, while the removal of RM 30 is not confirmed. */
    const wait = async () => {
      const prefs = later();
      fx.preferences.mockImplementationOnce(async () => { await prefs.promise; return { savings_enabled: true, savings_milestones_enabled: true }; });
      contribute(30);
      await showGoal();
      await record('70');
      plan('remove', { fails: 'offline' });
      await tap('Delete RM 30.00 contribution');
      await answerDialog('Delete');
      await tap('Refresh');
      await act(async () => { prefs.release(); });
      await settle();
      expect(fx.alerts).toHaveLength(0);
      await leave();
    };
    const completions = () => alertTitles().filter((title) => title === 'Savings goal completed').length;

    it('are sent once', async () => {
      await wait();
      await showGoal();
      await tap('Stop waiting');
      expect(completions()).toBe(1);
      await refocus(); await leave(); await showGoal();
      expect(completions()).toBe(1);
      expect(sent('add')).toHaveLength(1);
    });

    it.each([
      ['the removal arrived', () => { history = history.filter((row) => row.amount !== 30); settleGoal(GOAL); }],
      ['the target was raised', () => changeGoal({ target_amount: 200 })],
      ['alerts were turned off', () => { fx.preferences.mockResolvedValue({ savings_enabled: true, savings_milestones_enabled: false }); }],
    ])('are not sent when %s', async (_, happen) => {
      await wait();
      happen();
      await showGoal();
      if (button('Stop waiting')) await tap('Stop waiting');
      await refocus();
      expect(completions()).toBe(0);
    });

    it('are not sent for somebody else', async () => {
      await wait();
      fx.session = { user: { id: 'somebody else' } };
      await showGoal(); await leave();
      fx.session = { user: { id: ME } };
      await showGoal();
      await tap('Stop waiting');
      expect(completions()).toBe(0);
    });

    it('are tried again when they failed after the page was closed', async () => {
      const prefs = later();
      fx.preferences.mockImplementationOnce(async () => { await prefs.promise; throw new Error('offline'); });
      await showGoal();
      await record('100');
      await leave();
      await act(async () => { prefs.release(); });
      await settle();
      expect(dialogs()).toHaveLength(0);
      await showGoal();
      expect(completions()).toBe(1);
    });
  });

  it('does not wait for a removal in another goal', async () => {
    fx.phone.set(NOTES, JSON.stringify([{ kind: 'remove', id: 'x', goalId: 'another goal', since: 1, contributionId: 1, amount: 5, contributed_on: '2026-12-01', note: null }]));
    await showGoal();
    await record('100');
    expect(alertTitles()).toContain('Savings goal completed');
  });

  it('waits for a new target that is not confirmed', async () => {
    const prefs = later();
    fx.preferences.mockImplementationOnce(async () => { await prefs.promise; return { savings_enabled: true, savings_milestones_enabled: true }; });
    await showGoal();
    await record('100');
    fx.phone.set(NOTES, JSON.stringify([{ kind: 'edit', id: 'x', goalId: GOAL, since: 1, version: goal().updated_at, changes: { target_amount: 200 } }]));
    await act(async () => { prefs.release(); });
    await settle();
    expect(fx.alerts).toHaveLength(0);
    changeGoal({ target_amount: 200 });
    await resume();
    expect(texts()).toEqual(expect.arrayContaining(['50%', 'Your change was saved.']));
    expect(fx.alerts).toHaveLength(0);
  });

  it('says nothing while a removal of that payment can still arrive', async () => {
    const slow = later();
    fx.preferences.mockImplementationOnce(async () => { await slow.promise; return { savings_enabled: true, savings_milestones_enabled: true }; });
    await showGoal();
    await record('100');
    plan('remove', { fails: 'offline' });
    await tap('Delete RM 100.00 contribution');
    await answerDialog('Delete');
    await act(async () => { slow.release(); });
    await settle();
    expect(fx.alerts).toHaveLength(0);
  });

  it('is sent when the user leaves right after saving', async () => {
    const slow = later();
    await showGoal();
    plan('read history', {}, { answers: slow.promise });
    await record('25');
    await tap('Go back');
    await leave();
    await act(async () => { slow.release(); });
    await settle();
    expect(alertTitles()).toEqual(['25% savings milestone reached']);
    expect(dialogs()).toHaveLength(0);
  });
});

describe('the goal page', () => {
  let slow: ReturnType<typeof later>;

  it('offers Retry when it cannot be loaded', async () => {
    plan('read goal', { fails: 'refused' });
    await showGoal();
    expect(texts()).toContain('Could not load this savings goal. Check your connection and try again.');
    expect(button('Back to goals')).toBeDefined();
    await tap('Retry');
    expect(texts()).toContain('Laptop');
  });

  it('goes back to the list when it was opened from a link', async () => {
    fx.hasPageBelow = false;
    await showGoal();
    await tap('Go back');
    expect(moves).toEqual(['replace']);
    expect(stackNames().at(-1)).toBe('savings/index');
  });

  it('hides a goal that is gone', async () => {
    await showGoal();
    dropGoal();
    await refocus();
    expect(texts()).toContain('This savings goal no longer exists.');
    expect(texts()).not.toContain('Laptop');
    expect(button('Delete goal')).toBeUndefined();
    await tap('Back to goals');
    expect(stackNames()).toEqual(['(app)', 'savings/index']);
  });

  it('keeps the last figures after a failed refresh, says so, and changes nothing from them', async () => {
    contribute(25);
    await showGoal();
    plan('read goal', { fails: 'refused' });
    await refocus();
    expect(texts()).toEqual(expect.arrayContaining(['25%', 'Could not refresh. These figures may be out of date.']));
    for (const label of ['Add contribution', 'Delete goal', 'Edit goal', 'Edit savings goal', 'Delete RM 25.00 contribution']) expect(button(label)!.props.disabled, label).toBe(true);
    await tap('Refresh');
    expect(button('Add contribution')!.props.disabled).toBe(false);
  });

  it.each([
    ['its history', () => plan('read history', { answers: slow.promise })],
    // Everything was read before the change, so the figures add up and are still old.
    ['its last part', () => plan('read goal', {}, { answers: slow.promise })],
  ])('never lets an older answer replace a newer one, when %s comes late', async (_, delay) => {
    slow = later();
    await showGoal();
    delay();
    await refocus();
    contribute(50);
    await refocus();
    expect(texts()).toContain('50%');
    await act(async () => { slow.release(); });
    await settle();
    expect(texts()).toEqual(expect.arrayContaining(['50%', '1 record']));
  });

  it('reads again when the goal changed between its total and its history', async () => {
    plan('read goal', { after: () => contribute(25) });
    await showGoal();
    expect(texts()).toEqual(expect.arrayContaining(['25%', '1 record']));
    expect(button('Add contribution')!.props.disabled).toBe(false);
  });

  it('allows no changes while the total and the history do not add up', async () => {
    contribute(25);
    changeGoal({ current_amount: 40 });
    await showGoal();
    expect(texts()).toContain('The total and the history do not match yet. Refresh before you change anything.');
    expect(button('Add contribution')!.props.disabled).toBe(true);
    changeGoal({ current_amount: 25 });
    await tap('Refresh');
    expect(button('Add contribution')!.props.disabled).toBe(false);
  });

  it('shows every contribution when the server sends a few at a time', async () => {
    rowLimit = 2;
    for (let count = 0; count < 5; count += 1) contribute(5);
    await showGoal();
    expect(texts()).toEqual(expect.arrayContaining(['5 records', '25%']));
  });

  it('shows nothing of the last account', async () => {
    contribute(25);
    await showGoal();
    fx.session = { user: { id: 'somebody else' } };
    await act(async () => { tree!.update(<GoalScreen />); });
    expect(page()).not.toContain('Laptop');
    await settle();
    expect(texts()).toContain('This savings goal no longer exists.');
  });

  it('never says 100% before the target is reached', async () => {
    contribute(99.5);
    await showGoal();
    expect(texts()).toEqual(expect.arrayContaining(['<100%', 'RM 0.50', 'Almost there!']));
    expect(texts()).not.toContain('100%');
    const segments = all('View').filter((node) => node.props.style?.transform && node.props.style?.position === 'absolute');
    expect(segments).toHaveLength(40);
    expect(segments.filter((node) => node.props.style.backgroundColor === '#e9e6f3')).toHaveLength(1);
  });
});

describe('deleting', () => {
  it('asks again when the goal changed while the user was confirming', async () => {
    await showGoal();
    await tap('Delete goal');
    contribute(65);
    await answerDialog('Delete');
    expect(goals).toHaveLength(1);
    expect(history).toHaveLength(1);
    expect(dialogs().at(-1)).toMatchObject({ title: 'Goal changed meanwhile', message: expect.stringContaining('Saved: RM 65.00.') });
    expect(texts()).toContain('65%');
    await tap('Delete goal');
    await answerDialog('Delete');
    expect(goals).toHaveLength(0);
    expect(stackNames()).toEqual(['(app)', 'savings/index']);
  });

  it('leaves no deleted goal behind the list, also when it was opened from a notification', async () => {
    openPages('/alerts/index', detailPage);
    await show(<GoalScreen />);
    await tap('Delete goal');
    await answerDialog('Delete');
    expect(stackNames()).toEqual(['(app)', 'alerts/index', 'savings/index']);
  });

  it('does not claim to have deleted a goal that was gone already', async () => {
    await showGoal();
    await tap('Delete goal');
    dropGoal();
    await answerDialog('Delete');
    expect(texts()).toContain('This savings goal no longer exists.');
    expect(moves).toEqual([]);
  });

  it('does not call a lost answer a failure', async () => {
    await showGoal();
    plan('delete goal', { fails: 'offline' });
    await tap('Delete goal');
    await answerDialog('Delete');
    expect(texts()).toContain('We couldn’t confirm that this goal was deleted. Refresh to see if it is still there.');
    await tap('Refresh');
    expect(texts()).toContain('Laptop');
    await tap('Stop waiting');
    plan('delete goal', { fails: 'lost reply' });
    await tap('Delete goal');
    await answerDialog('Delete');
    expect(stackNames()).toEqual(['(app)', 'savings/index']);
  });

  it('hides the old total when a removal was saved but not read back', async () => {
    contribute(100);
    await showGoal();
    await tap('Delete RM 100.00 contribution');
    plan('read goal', { fails: 'refused' });
    await answerDialog('Delete');
    expect(texts()).toContain('Contribution removed. Refresh to see your new total.');
    expect(texts()).not.toContain('Goal reached!');
    await tap('Refresh');
    expect(texts()).toContain('0%');
  });

  it('tells apart a contribution that was gone already and one that is not confirmed', async () => {
    contribute(10); contribute(20);
    await showGoal();
    await tap('Delete RM 10.00 contribution');
    history = history.filter((row) => row.amount !== 10); settleGoal(GOAL);
    plan('read goal', { fails: 'refused' });
    await answerDialog('Delete');
    expect(texts()).toContain('This contribution was already removed. Refresh to see your new total.');
    await tap('Refresh');
    await tap('Delete RM 20.00 contribution');
    plan('remove', { fails: 'offline' });
    await answerDialog('Delete');
    expect(texts()).toContain('We couldn’t confirm that this contribution was removed. Refresh to see your history.');
    await tap('Refresh');
    expect(texts()).toEqual(expect.arrayContaining(['20%', 'We couldn’t confirm this removal', 'RM 20.00 · 21 Dec 2026']));
  });

  it('keeps waiting for a removal that can still arrive', async () => {
    const slow = later();
    contribute(100);
    await showGoal();
    plan('remove', { fails: 'timeout', arrives: slow.promise });
    await tap('Delete RM 100.00 contribution');
    await answerDialog('Delete');
    await tap('Refresh');
    // An early look does not settle it, and nothing can be changed from figures that may be wrong soon.
    expect(texts()).toEqual(expect.arrayContaining(['Goal reached!', 'We couldn’t confirm this removal']));
    expect(button('Delete RM 100.00 contribution')!.props.disabled).toBe(true);
    // It is still known after the page was closed.
    await leave();
    await show(<GoalScreen />);
    expect(texts()).toContain('We couldn’t confirm this removal');
    await act(async () => { slow.release(); });
    await tap('Check again');
    expect(texts()).toEqual(expect.arrayContaining(['0%', 'The contribution was removed.']));
    expect(button('Add contribution')!.props.disabled).toBe(false);
    expect(sent('remove')).toHaveLength(1);
    expect(fx.phone.size).toBe(0);
  });

  it('keeps waiting for a deletion that can still arrive, and looks again by itself', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-29T06:00:00Z'));
    const slow = later();
    await showGoal();
    plan('delete goal', { fails: 'timeout', arrives: slow.promise });
    await tap('Delete goal');
    await answerDialog('Delete');
    await tap('Refresh');
    expect(texts()).toContain('We couldn’t confirm the deletion');
    for (const label of ['Edit savings goal', 'Edit goal', 'Delete goal', 'Add contribution']) expect(button(label)!.props.disabled, label).toBe(true);
    const wait = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); await settle(); };
    const reads = () => sent('read goal').length;
    const before = reads();
    await wait(3_000);
    await wait(10_000);
    expect(reads()).toBe(before + 4);
    await act(async () => { slow.release(); });
    await wait(30_000);
    expect(texts()).toContain('This savings goal no longer exists.');
    expect(texts()).not.toContain('Laptop');
    expect(sent('delete goal')).toHaveLength(1);
  });

  it('settles no removal from a total and a history that do not match', async () => {
    const slow = later();
    contribute(20);
    await showGoal();
    plan('remove', { fails: 'timeout', arrives: slow.promise });
    await tap('Delete RM 20.00 contribution');
    await answerDialog('Delete');
    const all = history;
    history = [];
    await tap('Refresh');
    expect(page()).toContain('The total and the history do not match yet');
    expect(page()).not.toContain('The contribution was removed.');
    expect(texts()).toContain('We couldn’t confirm this removal');
    history = all;
    await tap('Refresh');
    expect(button('Delete RM 20.00 contribution')!.props.disabled).toBe(true);
    await act(async () => { slow.release(); });
    await tap('Check again');
    expect(texts()).toEqual(expect.arrayContaining(['0%', 'The contribution was removed.']));
  });

  it('settles no removal when an entry was skipped between two pages of the history', async () => {
    rowLimit = 1;
    const slow = later();
    contribute(10, { contributed_on: '2026-12-10' });
    contribute(20, { contributed_on: '2026-12-20' });
    contribute(5, { contributed_on: '2026-12-29' });
    await showGoal();
    plan('remove', { fails: 'timeout', arrives: slow.promise });
    await tap('Delete RM 20.00 contribution');
    await answerDialog('Delete');
    plan('read goal', {}, { before: () => changeGoal({ name: 'Tablet' }) });
    plan('read history', {}, {}, {}, { after: () => {
      history = history.filter((row) => row.amount !== 5); settleGoal(GOAL);
      contribute(4, { contributed_on: '2026-12-09' });
    } });
    await tap('Refresh');
    expect(texts()).toContain('We couldn’t confirm this removal');
    await tap('Refresh');
    expect(texts()).toEqual(expect.arrayContaining(['34%', 'We couldn’t confirm this removal']));
    expect(button('Delete RM 20.00 contribution')!.props.disabled).toBe(true);
    await act(async () => { slow.release(); });
    await tap('Check again');
    expect(texts()).toEqual(expect.arrayContaining(['14%', 'The contribution was removed.']));
  });

  it('looks by itself for each new removal, and never more often than for the first', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-29T06:00:00Z'));
    const [first, second] = [later(), later()];
    contribute(20); contribute(30);
    await showGoal();
    const wait = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); await settle(); };
    const looks = async (ms: number) => { const before = sent('read history').length; await wait(ms); return sent('read history').length - before; };
    plan('remove', { fails: 'timeout', arrives: first.promise }, { fails: 'timeout', arrives: second.promise });
    await tap('Delete RM 20.00 contribution');
    await answerDialog('Delete');
    await tap('Refresh');
    expect(await looks(3_000)).toBe(1);
    expect(await looks(3_000)).toBe(0);
    expect(await looks(7_000)).toBe(1);
    await act(async () => { first.release(); });
    expect(await looks(30_000)).toBe(1);
    expect(texts()).toContain('30%');
    await tap('Delete RM 30.00 contribution');
    await answerDialog('Delete');
    await tap('Refresh');
    expect([await looks(3_000), await looks(10_000), await looks(30_000), await looks(60_000), await looks(60_000)]).toEqual([1, 1, 1, 0, 0]);
    await act(async () => { second.release(); });
    await tap('Check again');
    expect(texts()).toContain('0%');
    expect(sent('remove')).toHaveLength(2);
  });

  it('stops looking by itself after a few times, and looks again when the app comes back', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-29T06:00:00Z'));
    await showGoal();
    plan('delete goal', { fails: 'offline' });
    await tap('Delete goal');
    await answerDialog('Delete');
    await tap('Refresh');
    const before = sent('read goal').length;
    for (let count = 0; count < 8; count += 1) { await act(async () => { vi.advanceTimersByTime(60_000); }); await settle(); }
    expect(sent('read goal')).toHaveLength(before + 6);
    dropGoal();
    await resume();
    expect(texts()).toContain('This savings goal no longer exists.');
  });

  it('knows that a deletion cannot arrive any more once the goal has changed', async () => {
    const slow = later();
    await showGoal();
    plan('delete goal', { fails: 'timeout', arrives: slow.promise });
    await tap('Delete goal');
    await answerDialog('Delete');
    contribute(30);
    await tap('Refresh');
    expect(texts()).toEqual(expect.arrayContaining(['30%', 'This goal was changed meanwhile, so it was not deleted.']));
    expect(button('Edit goal')!.props.disabled).toBe(false);
    await act(async () => { slow.release(); });
    expect(goals).toHaveLength(1);
  });

  it('never locks a goal for good, and never deletes twice by itself', async () => {
    contribute(20);
    await showGoal();
    plan('remove', { fails: 'offline' });
    await tap('Delete RM 20.00 contribution');
    await answerDialog('Delete');
    await tap('Refresh');
    await tap('Stop waiting');
    expect(button('Add contribution')!.props.disabled).toBe(false);
    await refocus();
    expect(texts()).not.toContain('We couldn’t confirm this removal');
    expect(sent('remove')).toHaveLength(1);
  });

  it('deletes nothing when the phone cannot write it down first', async () => {
    contribute(20);
    await showGoal();
    fx.broken.writes = 1;
    await tap('Delete RM 20.00 contribution');
    await answerDialog('Delete');
    expect(page()).toContain('Nothing was deleted. This phone could not write it down first.');
    expect(sent('remove')).toHaveLength(0);
  });

  it('takes its question away when another page opens', async () => {
    await showGoal();
    await tap('Delete goal');
    await act(async () => { fx.coverScreen(); });
    await answerDialog('Delete');
    expect(goals).toHaveLength(1);
  });
});

describe('editing a goal', () => {
  it('cannot be saved before it was loaded', async () => {
    plan('read goal', { fails: 'refused' });
    await showEdit();
    expect(texts()).toContain('Could not load this goal. Check your connection and try again.');
    expect(button('Save changes')).toBeUndefined();
    await tap('Retry');
    expect(field('Goal purpose').props.value).toBe('Laptop');
  });

  it('says so when the goal is gone', async () => {
    dropGoal();
    await showEdit();
    expect(texts()).toContain('This savings goal no longer exists.');
    expect(button('Save changes')).toBeUndefined();
  });

  it('sends only what changed, and returns to the page it came from', async () => {
    await showEdit();
    await type('Goal purpose', 'Trip');
    await tap('Save changes');
    expect(sent('edit')).toEqual([{ name: 'Trip', updated_at: expect.any(String) }]);
    expect(goal()).toMatchObject({ name: 'Trip', target_amount: 100, deadline: '2027-01-15' });
    expect(stackNames()).toEqual(['(app)', 'savings/index', 'savings/[goalId]']);
  });

  it('never undoes what another phone changed, and asks before it saves', async () => {
    await showEdit();
    changeGoal({ target_amount: 150, deadline: '2027-03-10' });
    await type('Goal purpose', 'Trip');
    await tap('Save changes');
    expect(goal()).toMatchObject({ name: 'Laptop', target_amount: 150 });
    expect(page()).toContain('This goal was changed after you opened it. Target: RM 150.00. Deadline: 10 Mar 2027. Your own changes are still here.');
    expect(field('Goal purpose').props.value).toBe('Trip');
    expect(field(TARGET).props.value).toBe('150');
    await tap('Save changes');
    expect(goal()).toMatchObject({ name: 'Trip', target_amount: 150, deadline: '2027-03-10' });
  });

  it('recognises its own change when the answer was lost', async () => {
    await showEdit();
    await type('Goal purpose', 'Trip');
    plan('edit', { fails: 'lost reply' });
    await tap('Save changes');
    expect(goal().name).toBe('Trip');
    expect(moves).toEqual(['dismissTo']);
  });

  it('never calls a change saved that an unconfirmed one replaced', async () => {
    const slow = later();
    await showEdit();
    await type('Goal purpose', 'Trip');
    await type(TARGET, '150');
    plan('edit', { fails: 'timeout', arrives: slow.promise });
    await tap('Save changes');
    expect(texts()).toEqual(expect.arrayContaining(['We couldn’t confirm this change', 'Purpose: Trip · Target: RM 150.00']));
    await type(TARGET, '100');
    await act(async () => { slow.release(); });
    await settle();
    expect(goal().target_amount).toBe(150);
    await tap('Save changes');
    expect(moves).toEqual([]);
    expect(page()).toContain('Target: RM 150.00');
    expect(field(TARGET).props.value).toBe('100');
    await tap('Save changes');
    expect(goal()).toMatchObject({ name: 'Trip', target_amount: 100 });
  });

  describe('after a change that was not confirmed', () => {
    const CARD = 'We couldn’t confirm this change';
    /** Asks for RM 150, gets no answer, and leaves the form. */
    const lose = async () => {
      const slow = later();
      await showEdit();
      await type(TARGET, '150');
      plan('edit', { fails: 'timeout', arrives: slow.promise });
      await tap('Save changes');
      expect(texts()).toEqual(expect.arrayContaining([CARD, 'Target: RM 150.00']));
      await leave();
      return async () => { await act(async () => { slow.release(); }); await settle(); };
    };

    it('keeps the target the user went back to, also in a new form', async () => {
      const arrive = await lose();
      await showEdit();
      expect(texts()).toContain(CARD);
      expect(sent('edit')).toHaveLength(1);
      await type(TARGET, '100');
      await tap('Save changes');
      expect(sent('edit')).toHaveLength(2);
      expect(sent('edit')[1]).toMatchObject({ target_amount: 100 });
      await arrive();
      expect(goal().target_amount).toBe(100);
      expect(fx.phone.size).toBe(0);
    });

    it('can keep the old values with one tap', async () => {
      const arrive = await lose();
      await showEdit();
      await tap('Keep the old values');
      expect(moves).toEqual(['dismissTo']);
      await arrive();
      expect(goal().target_amount).toBe(100);
    });

    it('can try it again, and it lands once', async () => {
      const arrive = await lose();
      await showEdit();
      expect(field(TARGET).props.value).toBe('150');
      await tap('Save changes');
      const saved = goal().updated_at;
      await arrive();
      expect(goal()).toMatchObject({ target_amount: 150, updated_at: saved });
    });

    it('shows on the goal page that it is open, and finds out by itself when it lands', async () => {
      const arrive = await lose();
      await showGoal();
      expect(texts()).toEqual(expect.arrayContaining([CARD, 'Target: RM 150.00', 'of RM 100.00']));
      await tap('Review change');
      expect(moves.at(-1)).toBe('push');
      await arrive();
      await resume();
      expect(texts()).toEqual(expect.arrayContaining(['of RM 150.00', 'Your change was saved.']));
      expect(texts()).not.toContain(CARD);
      expect(sent('edit')).toHaveLength(1);
    });

    it('stays open when the second try is not confirmed either', async () => {
      const arrive = await lose();
      await showEdit();
      await type(TARGET, '100');
      plan('edit', { fails: 'offline' });
      await tap('Save changes');
      await leave();
      await showEdit();
      expect(texts()).toContain(CARD);
      expect(field(TARGET).props.value).toBe('100');
      await arrive();
      await tap('Save changes');
      // The first try landed meanwhile. The user sees that before anything is written over it.
      expect(goal().target_amount).toBe(150);
      expect(page()).toContain('Target: RM 150.00');
      expect(field(TARGET).props.value).toBe('100');
      await tap('Save changes');
      expect(goal().target_amount).toBe(100);
    });

    it('checks only by reading, and keeps what was typed', async () => {
      const arrive = await lose();
      await showEdit();
      await type('Goal purpose', 'Trip');
      await tap('Check again');
      expect(texts()).toContain('It has not arrived yet.');
      plan('read goal', { fails: 'refused' });
      await tap('Check again');
      expect(texts()).toContain('Could not check this change. Check your connection and try again.');
      await arrive();
      await tap('Check again');
      expect(texts()).toContain('Your change was saved.');
      expect(texts()).not.toContain(CARD);
      expect(field('Goal purpose').props.value).toBe('Trip');
      expect(sent('edit')).toHaveLength(1);
      await tap('Save changes');
      expect(goal()).toMatchObject({ name: 'Trip', target_amount: 150 });
    });

    it('says so when another phone changed the goal first', async () => {
      const arrive = await lose();
      changeGoal({ name: 'Tablet', target_amount: 120 });
      await arrive();
      expect(goal().target_amount).toBe(120);
      await showEdit();
      expect(texts()).toEqual(expect.arrayContaining(['Your last change wasn’t saved', 'Target: RM 150.00']));
      expect(page()).toContain('The goal says now: Target: RM 120.00.');
      // What the user asked for is still in the form, and is only sent when they save it.
      expect([field('Goal purpose').props.value, field(TARGET).props.value]).toEqual(['Tablet', '150']);
      expect(sent('edit')).toHaveLength(1);
      expect(texts()).not.toContain(CARD);
      expect(fx.phone.size).toBe(0);
    });

    it('says so in the open form too, and keeps what was asked for', async () => {
      await lose();
      await showEdit();
      changeGoal({ name: 'Tablet' });
      await tap('Check again');
      expect(texts()).toEqual(expect.arrayContaining(['Your last change wasn’t saved', 'Target: RM 150.00']));
      expect(page()).toContain('The goal says now: Target: RM 100.00.');
      expect([field('Goal purpose').props.value, field(TARGET).props.value]).toEqual(['Tablet', '150']);
      await tap('Save changes');
      expect(goal()).toMatchObject({ name: 'Tablet', target_amount: 150 });
    });

    describe('and then the opposite', () => {
      const SAVED_LINE = 'Your change was saved.';
      /** Asks for the first target and then for the second one, both without an answer. */
      const askTwice = async (first: string, second: string) => {
        const slow = [later(), later()];
        await showEdit();
        plan('edit', ...slow.map((one): Rule => ({ fails: 'timeout', arrives: one.promise })));
        for (const target of [first, second]) { await type(TARGET, target); await tap('Save changes'); }
        return async (index: number) => { await act(async () => { slow[index].release(); }); await settle(); };
      };
      const look = async (where: string) => {
        if (where === 'Check again') return tap('Check again');
        await leave();
        await (where === 'the goal page' ? showGoal() : showEdit());
      };

      it.each(['Check again', 'the goal page', 'a new form'])('says the same in %s when the first one won', async (where) => {
        const arrive = await askTwice('150', '100');
        await arrive(0);
        await look(where);
        expect(texts()).toEqual(expect.arrayContaining(['Your last change wasn’t saved', 'Target: RM 100.00']));
        expect(page()).toContain('The goal says now: Target: RM 150.00.');
        expect(page()).not.toContain(SAVED_LINE);
        expect(sent('edit')).toHaveLength(2);
        expect(fx.phone.size).toBe(0);
        if (where === 'the goal page') { await tap('Review change'); await leave(); await showEdit(); }
        expect(field(TARGET).props.value).toBe('100');
        await tap('Save changes');
        expect(goal().target_amount).toBe(100);
      });

      it.each(['Check again', 'the goal page', 'a new form'])('says the same in %s when the last one won', async (where) => {
        const arrive = await askTwice('150', '120');
        await arrive(1); await arrive(0);
        expect(goal().target_amount).toBe(120);
        await look(where);
        expect(page()).toContain(SAVED_LINE);
        expect(page()).not.toContain('wasn’t saved');
      });

      it('is saved when the user asked twice for the same', async () => {
        const arrive = await askTwice('150', '150');
        await arrive(0);
        await tap('Check again');
        expect(page()).toContain(SAVED_LINE);
      });
    });

    describe('and is kept until the user saves again or discards it', () => {
      const CARD_LOST = 'Your last change wasn’t saved';
      /** RM 200 is the last wish, and RM 150 won. The goal page is the first to find out. */
      const wish = async () => {
        const first = later();
        await showEdit();
        plan('edit', { fails: 'timeout', arrives: first.promise }, { fails: 'offline' });
        for (const target of ['150', '200']) { await type(TARGET, target); await tap('Save changes'); }
        await act(async () => { first.release(); });
        await settle();
        await leave();
        await showGoal();
        expect(texts()).toEqual(expect.arrayContaining([CARD_LOST, 'Target: RM 200.00', 'of RM 150.00']));
      };
      const reopenEdit = async () => { await leave(); await showEdit(); };

      it('opens the form with it, and sends it only when the user saves', async () => {
        await wish();
        await tap('Review change');
        await reopenEdit();
        expect(texts()).toContain(CARD_LOST);
        expect(page()).toContain('The goal says now: Target: RM 150.00.');
        expect(field(TARGET).props.value).toBe('200');
        // Leaving without a decision keeps it.
        await leave(); await showGoal();
        expect(texts()).toContain(CARD_LOST);
        await reopenEdit();
        expect(goal().target_amount).toBe(150);
        expect(sent('edit')).toHaveLength(2);
        await tap('Save changes');
        expect(goal().target_amount).toBe(200);
        await leave(); await showGoal();
        expect(texts()).not.toContain(CARD_LOST);
      });

      it.each(['the goal page', 'the form'])('is gone after it was discarded on %s', async (where) => {
        await wish();
        if (where === 'the form') await reopenEdit();
        await tap('Discard my change');
        expect(texts()).not.toContain(CARD_LOST);
        await reopenEdit();
        expect(texts()).not.toContain(CARD_LOST);
        expect(field(TARGET).props.value).toBe('150');
        expect(sent('edit')).toHaveLength(2);
      });

      it('is compared with the goal as it is now', async () => {
        await wish();
        changeGoal({ name: 'Tablet', target_amount: 170 });
        await reopenEdit();
        expect(page()).toContain('The goal says now: Target: RM 170.00.');
        expect([field('Goal purpose').props.value, field(TARGET).props.value]).toEqual(['Tablet', '200']);
        changeGoal({ target_amount: 200 });
        await leave(); await showGoal();
        expect(texts()).not.toContain(CARD_LOST);
      });

      it('ends with the sign-in', async () => {
        await wish();
        fx.signIn += 1;
        await reopenEdit();
        expect(texts()).not.toContain(CARD_LOST);
        expect(field(TARGET).props.value).toBe('150');
      });

      it('ends when the goal is deleted, even if the same ID is used again', async () => {
        await wish();
        await tap('Delete goal');
        await answerDialog('Delete');
        expect(goals).toHaveLength(0);
        goals = [{ ...laptop }];
        await reopenEdit();
        expect(field(TARGET).props.value).toBe('100');
        expect(texts()).not.toContain(CARD_LOST);
      });

      it.each(['Refresh', 'Save changes'])('only carries forward fields that are still unsaved after %s', async (how) => {
        await showEdit();
        await type('Goal purpose', 'Trip');
        await type(TARGET, '200');
        const partial = { name: 'Trip', target_amount: 150 };
        if (how === 'Refresh') {
          plan('edit', { fails: 'offline' });
          await tap('Save changes');
          await leave();
          changeGoal(partial);
          await showGoal();
          expect(texts()).toContain(CARD_LOST);
        } else {
          changeGoal(partial);
          await tap('Save changes');
          expect(page()).toContain('This goal was changed after you opened it.');
        }
        changeGoal({ name: 'Tablet' });
        await reopenEdit();
        expect(field(TARGET).props.value).toBe('200');
        expect(field('Goal purpose').props.value).toBe('Tablet');
        expect(sent('edit')).toHaveLength(1);
        await tap('Save changes');
        expect(sent('edit')[1]).not.toHaveProperty('name');
        expect(goal()).toMatchObject({ name: 'Tablet', target_amount: 200 });
      });

      it('keeps a resolved draft when Back interrupts the phone storage cleanup', async () => {
        const cleanup = later();
        const other = { kind: 'delete', goalId: 'other', id: 'other', version: 'v1', since: 1 };
        const edit = { kind: 'edit', goalId: GOAL, id: 'mine', version: goal().updated_at, since: 2, changes: { target_amount: 200 } };
        fx.phone.set(NOTES, JSON.stringify([other, edit]));
        changeGoal({ target_amount: 150 });
        fx.slowWrite = cleanup.promise;
        await showGoal();
        try {
          expect(fx.slowWrite).toBeNull();
          expect(fx.hardwareBack.at(-1)!()).toBe(false);
          await leave();
        } finally {
          await act(async () => { cleanup.release(); });
        }
        await showEdit();
        expect(JSON.parse(fx.phone.get(NOTES)!)).toEqual([other]);
        expect(field(TARGET).props.value).toBe('200');
        expect(sent('edit')).toHaveLength(0);
      });

      it.each(['100', '200'])('keeps the latest refused RM%s decision while an earlier RM150 is pending', async (target) => {
        const arrive = await lose();
        await showEdit();
        await type(TARGET, target);
        plan('edit', { fails: 'refused' });
        await tap('Save changes');
        await leave();
        await showGoal();
        expect(texts()).toContain('Target: RM 150.00');
        expect(page()).toContain(`Your later change wasn’t saved: Target: RM ${target}.00`);
        await reopenEdit();
        expect(texts()).toContain(CARD);
        expect(page()).toContain('Your later change is in the form');
        expect(field(TARGET).props.value).toBe(target);
        await arrive();
        await leave();
        await showGoal();
        expect(texts()).toContain(CARD_LOST);
        expect(page()).not.toContain('Your change was saved.');
        await reopenEdit();
        expect(field(TARGET).props.value).toBe(target);
        expect(sent('edit')).toHaveLength(2);
        expect(goal().target_amount).toBe(150);
      });
    });

    describe('that is answered while a new form is open', () => {
      /** What the user asks for first, and how they change it back by hand. */
      const answers: [string, () => Promise<void>, () => Promise<void>, object, object][] = [
        ['the target', () => type(TARGET, '150'), () => type(TARGET, '100'), { target_amount: 150 }, { target_amount: 100 }],
        ['the name', () => type('Goal purpose', 'Trip'), () => type('Goal purpose', 'Laptop'), { name: 'Trip' }, { name: 'Laptop' }],
        ['the deadline', async () => { await tap('Target deadline'); await tap('Remove deadline'); },
          async () => { await tap('Target deadline'); await tap('Next month'); await tap('15 Jan 2027'); }, { deadline: null }, { deadline: '2027-01-15' }],
      ];
      it.each(answers.flatMap(([what, ask, undo, first, old]) => ['Keep the old values', 'Save changes'].map((how) => [what, how, ask, undo, first, old] as const)))('keeps the decision about %s with "%s"', async (_, how, ask, undo, first, old) => {
        const slow = later();
        await showEdit();
        await ask();
        plan('edit', { answers: slow.promise });
        await tap('Save changes');
        expect(goal()).toMatchObject(first);
        // The answer is on its way, and the user has gone back and opened the form again.
        goals = [{ ...laptop }];
        vi.setSystemTime(new Date('2026-12-29T06:01:00Z'));
        await tap('Go back');
        await leave();
        await showEdit();
        expect(button('Keep the old values')).toBeDefined();
        if (how === 'Save changes') await undo();
        changeGoal(first);
        await act(async () => { slow.release(); });
        await settle();
        expect(fx.phone.size).toBe(0);
        await tap(how);
        // It is not overwritten without a word, and not dropped either.
        expect(goal()).toMatchObject(first);
        expect(moves).toEqual([]);
        expect(page()).toContain('This goal was changed after you opened it.');
        await tap('Save changes');
        expect(goal()).toMatchObject(old);
      });
    });

    it.each(['delete goal', 'remove'] as const)('cannot be changed further while a %s can still arrive', async (kind) => {
      const slow = later();
      contribute(20);
      await lose();
      await showGoal();
      plan(kind, { fails: 'timeout', arrives: slow.promise });
      await tap(kind === 'remove' ? 'Delete RM 20.00 contribution' : 'Delete goal');
      await answerDialog('Delete');
      await tap('Refresh');
      expect(button('Review change')!.props.disabled).toBe(true);
      expect(button('Stop waiting')!.props.disabled).toBe(false);
      // A form that is open all the same cannot save either, and keeps what is typed.
      await leave();
      await showEdit();
      expect(button('Save changes')!.props.disabled).toBe(true);
      expect(button('Keep the old values')).toBeUndefined();
      await type('Goal purpose', 'Trip');
      await tap('Check again');
      expect(texts()).toContain('It has not arrived yet.');
      expect(sent('edit')).toHaveLength(1);
      await act(async () => { slow.release(); });
      await settle();
      await tap('Check again');
      if (kind === 'delete goal') {
        expect(goals).toHaveLength(0);
        expect(texts()).toContain('This savings goal no longer exists.');
        return;
      }
      expect(history).toHaveLength(0);
      expect(field('Goal purpose').props.value).toBe('Trip');
      expect(field(TARGET).props.value).toBe('150');
      await tap('Save changes');
      expect(goal()).toMatchObject({ name: 'Trip', target_amount: 150 });
      // The goal page still tells how the removal ended.
      await leave(); await showGoal();
      expect(page()).toContain('The contribution was removed.');
    });

    it.each(['delete', 'remove'] as const)('no button on any page sends something while a %s is open', async (kind) => {
      contribute(20); contribute(5);
      const version = goal().updated_at;
      const leaving = kind === 'delete' ? { kind, version } : { kind, contributionId: 1, amount: 20, contributed_on: '2026-12-21', note: null };
      const notes = JSON.stringify([
        { kind: 'edit', id: 'edit', goalId: GOAL, since: 1, version, changes: { target_amount: 150 } },
        { kind: 'add', id: 'add', goalId: GOAL, since: 1, amount: 7, contributed_on: '2026-12-21', note: null, newestId: 2 },
        { ...leaving, id: 'leaving', goalId: GOAL, since: 1 },
      ]);
      const enabled = () => all('Pressable').filter((node) => !node.props.disabled);
      const nameOf = (node: ReturnType<typeof all>[number]) => String(node.props.accessibilityLabel ?? node.findAllByType('Text' as never).map((text) => text.children.join('')).join(''));
      const pressed: string[] = [];
      for (const Page of [GoalScreen, ManageScreen]) {
        const open = async () => { await leave(); fx.dialogs = []; fx.phone.set(NOTES, notes); openPages('/savings', detailPage); await show(<Page />); };
        await open();
        for (const label of enabled().map(nameOf)) {
          // This one is how the user gives the lock up.
          if (label === 'Stop waiting') continue;
          await open();
          const found = enabled().find((node) => nameOf(node) === label);
          if (!found) continue;
          await act(async () => { found.props.onPress(); });
          await settle();
          for (const { text, onPress } of dialogs().at(-1)?.buttons ?? []) if (text !== 'Cancel') { await act(async () => { onPress?.(); }); await settle(); }
          pressed.push(label);
        }
      }
      for (const write of ['create', 'edit', 'delete goal', 'add', 'remove'] as const) expect(sent(write), `${write} after one of: ${pressed.join(', ')}`).toHaveLength(0);
      expect(pressed).toContain('Check again');
      expect(fx.phone.get(NOTES)).toBe(notes);
    });

    it('can be changed again once the user stops waiting', async () => {
      await lose();
      await showGoal();
      plan('delete goal', { fails: 'offline' });
      await tap('Delete goal');
      await answerDialog('Delete');
      await tap('Refresh');
      await tap('Stop waiting');
      await tap('Review change');
      await leave();
      await showEdit();
      await tap('Save changes');
      expect(goal().target_amount).toBe(150);
    });

    it('is not sent from a form that was open before the deletion', async () => {
      await showEdit();
      await type(TARGET, '150');
      fx.phone.set(NOTES, JSON.stringify([{ kind: 'delete', id: 'x', goalId: GOAL, since: 1, version: goal().updated_at }]));
      await tap('Save changes');
      expect(sent('edit')).toHaveLength(0);
      expect(page()).toContain('Nothing was saved. Your own changes are still here.');
      expect(texts()).toContain('We couldn’t confirm the deletion of this goal');
      expect(field(TARGET).props.value).toBe('150');
      expect(button('Save changes')!.props.disabled).toBe(true);
    });

    it('asks only the account that tried', async () => {
      await lose();
      fx.session = { user: { id: 'somebody else' } };
      goals = [...goals, { ...laptop, id: 'theirs', user_id: 'somebody else' }];
      fx.params = { goalId: 'theirs' };
      await show(<ManageScreen />);
      expect(button('Save changes')).toBeDefined();
      expect(texts()).not.toContain(CARD);
      expect(fx.phone.size).toBe(1);
    });

    it('sends nothing and keeps what was typed when the phone cannot write it down first', async () => {
      await showEdit();
      await type(TARGET, '150');
      fx.broken.writes = 1;
      await tap('Save changes');
      expect(page()).toContain('This was not saved. This phone could not write it down first.');
      expect(sent('edit')).toHaveLength(0);
      expect(field(TARGET).props.value).toBe('150');
    });
  });

  it('keeps an old deadline, and can still choose a new one', async () => {
    goals = [{ ...laptop, deadline: '2026-10-15' }];
    await showEdit();
    await tap('Target deadline');
    expect(texts()).toContain('December 2026');
    expect(button('28 Dec 2026')!.props.disabled).toBe(true);
    expect(button('29 Dec 2026')!.props.disabled).toBe(false);
    expect(button('Next month')!.props.disabled).toBe(false);
    expect(button('Remove deadline')).toBeDefined();
    await tap('Cancel');
    await type('Goal purpose', 'Trip');
    await tap('Save changes');
    expect(goal()).toMatchObject({ name: 'Trip', deadline: '2026-10-15' });
  });

  it('opens no page when it finishes after the user has left', async () => {
    const slow = later();
    await showEdit();
    await type('Goal purpose', 'Trip');
    plan('edit', { answers: slow.promise });
    await tap('Save changes');
    vi.setSystemTime(new Date('2026-12-29T06:01:00Z'));
    await tap('Go back');
    await leave();
    await act(async () => { slow.release(); });
    await settle();
    expect(moves).toEqual(['back']);
    expect(goal().name).toBe('Trip');
  });

  it('holds the phone’s Back button while the change is on its way', async () => {
    const slow = later();
    await showEdit();
    await type('Goal purpose', 'Trip');
    plan('edit', { answers: slow.promise });
    await tap('Save changes');
    expect(fx.hardwareBack.at(-1)!()).toBe(true);
    await act(async () => { slow.release(); });
    await settle();
    expect(fx.hardwareBack.at(-1)!()).toBe(false);
  });
});

describe('creating a goal', () => {
  const fill = async () => { await type('Goal purpose', 'Camera'); await type(TARGET, '100'); };

  it('sends only its own fields, and takes the place of the form', async () => {
    await showNew();
    await fill();
    await tap('Create goal');
    expect(sent('create')).toEqual([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), user_id: ME, name: 'Camera', target_amount: 100, deadline: null }]);
    expect(stackNames()).toEqual(['(app)', 'savings/index', 'savings/[goalId]']);
  });

  const loseIt = async (rule: Rule) => {
    await showNew();
    await fill();
    plan('create', rule);
    if (rule.fails === 'lost reply') plan('read goal', { fails: 'refused' });
    await tap('Create goal');
    expect(texts()).toEqual(expect.arrayContaining(['We couldn’t confirm this goal', 'Camera · RM 100.00 · No deadline']));
    expect(button('Create goal')).toBeUndefined();
  };
  const reopen = async (screen: ReactElement) => { await leave(); await show(screen); };

  it('finds the saved goal by its ID after a lost answer, and only reads for that', async () => {
    await loseIt({ fails: 'lost reply' });
    plan('read goal', { fails: 'refused' });
    await tap('Check goal');
    expect(texts()).toContain('Could not check this goal. Check your connection and try again.');
    await tap('Check goal');
    expect(sent('create')).toHaveLength(1);
    expect(goals).toHaveLength(1);
    expect(stackNames()).toEqual(['(app)', 'savings/index', 'savings/[goalId]']);
    expect(fx.phone.size).toBe(0);
  });

  it('adds one goal when it arrives after the form was closed and opened again', async () => {
    const slow = later();
    await loseIt({ fails: 'timeout', arrives: slow.promise });
    await reopen(<GoalListScreen />);
    expect(texts()).toEqual(expect.arrayContaining(['We couldn’t confirm this goal', 'It is not in your goals now, but it may still arrive.']));
    await tap('Decide');
    await reopen(<ManageScreen />);
    expect(texts()).toContain('We couldn’t confirm this goal');
    expect(button('Create goal')).toBeUndefined();
    await act(async () => { slow.release(); });
    await tap('Check goal');
    expect(goals.map((row) => row.name)).toEqual(['Camera']);
    expect(sent('create')).toHaveLength(1);
  });

  it('adds one goal when the second try arrives before the first one', async () => {
    const slow = later();
    await loseIt({ fails: 'timeout', arrives: slow.promise });
    // A new form knows nothing but what the phone has stored.
    await reopen(<ManageScreen />);
    await tap('Check goal');
    expect(page()).toContain('The first try may still arrive, or the goal was saved and then deleted.');
    expect(sent('create')).toHaveLength(1);
    await tap('Save it again');
    await answerDialog('Continue');
    expect(field('Goal purpose').props.value).toBe('Camera');
    await tap('Create goal');
    await act(async () => { slow.release(); });
    await settle();
    expect(goals).toHaveLength(1);
    expect(sent('create').map((row) => row!.id)).toEqual([goals[0].id, goals[0].id]);
  });

  it('never brings back a goal that was deleted on another phone by itself', async () => {
    await loseIt({ fails: 'lost reply' });
    expect(goals).toHaveLength(1);
    goals = [];
    await tap('Check goal');
    expect(goals).toHaveLength(0);
    expect(sent('create')).toHaveLength(1);
    await tap('Save it again');
    expect(dialogs().at(-1)!.message).toContain('If it was deleted on another phone, this adds it back.');
    expect(sent('create')).toHaveLength(1);
  });

  it('shows the saved goal when the second try says something else', async () => {
    const slow = later();
    await loseIt({ fails: 'timeout', arrives: slow.promise });
    await tap('Check goal');
    await tap('Save it again');
    await answerDialog('Continue');
    await act(async () => { slow.release(); });
    await type(TARGET, '250');
    await tap('Create goal');
    expect(goals).toMatchObject([{ target_amount: 100 }]);
    expect(page()).toContain('This goal is saved already. Purpose: Camera. Target: RM 100.00. Deadline: none.');
    expect(field(TARGET).props.value).toBe('250');
    await tap('Save changes');
    expect(goals).toMatchObject([{ name: 'Camera', target_amount: 250 }]);
  });

  it('still allows a second equal goal when the user wants one', async () => {
    const slow = later();
    await loseIt({ fails: 'timeout', arrives: slow.promise });
    await tap('Check goal');
    await tap('Start a separate goal');
    await answerDialog('Start separate goal');
    expect(field('Goal purpose').props.value).toBe('');
    await fill();
    await tap('Create goal');
    await act(async () => { slow.release(); });
    await settle();
    expect(goals.map((row) => row.name)).toEqual(['Camera', 'Camera']);
  });

  it('finds the first goal right before a separate one is saved, and asks again', async () => {
    const slow = later();
    await loseIt({ fails: 'timeout', arrives: slow.promise });
    await tap('Check goal');
    await tap('Start a separate goal');
    await answerDialog('Start separate goal');
    await fill();
    await act(async () => { slow.release(); });
    await settle();
    await tap('Create goal');
    expect(goals).toHaveLength(1);
    expect(page()).toContain('“Camera” was saved after all, so you have it already. Save again only if you want a separate goal.');
    expect(field('Goal purpose').props.value).toBe('Camera');
    await tap('Create goal');
    expect(goals.map((row) => row.name)).toEqual(['Camera', 'Camera']);
  });

  it('keeps the first try open until a separate goal is sent, and can dismiss it', async () => {
    await loseIt({ fails: 'offline' });
    await tap('Check goal');
    await tap('Start a separate goal');
    await answerDialog('Start separate goal');
    await reopen(<ManageScreen />);
    expect(texts()).toContain('We couldn’t confirm this goal');
    await tap('Check goal');
    await tap('Dismiss without adding');
    await answerDialog('Cancel');
    expect(fx.phone.size).toBe(1);
    await tap('Dismiss without adding');
    await answerDialog('Dismiss');
    expect(button('Create goal')).toBeDefined();
    expect(fx.phone.size).toBe(0);
    expect(sent('create')).toHaveLength(1);
  });

  it('asks only the account that tried', async () => {
    await loseIt({ fails: 'offline' });
    fx.session = { user: { id: 'somebody else' } };
    await reopen(<ManageScreen />);
    expect(button('Create goal')).toBeDefined();
    expect(page()).not.toContain('Camera');
    fx.session = { user: { id: ME } };
    await reopen(<ManageScreen />);
    expect(texts()).toContain('We couldn’t confirm this goal');
  });

  it('is settled as soon as the list shows it', async () => {
    await loseIt({ fails: 'lost reply' });
    await reopen(<GoalListScreen />);
    expect(texts()).toContain('Camera');
    expect(texts()).not.toContain('We couldn’t confirm this goal');
    expect(fx.phone.size).toBe(0);
    await reopen(<ManageScreen />);
    expect(button('Create goal')).toBeDefined();
  });

  it('sends nothing and keeps the answers when the phone cannot write it down first', async () => {
    await showNew();
    await fill();
    fx.broken.writes = 1;
    await tap('Create goal');
    expect(page()).toContain('This was not saved. This phone could not write it down first.');
    expect(sent('create')).toHaveLength(0);
    expect(field('Goal purpose').props.value).toBe('Camera');
    await tap('Create goal');
    expect(goals).toHaveLength(1);
  });

  it('opens no form while the phone cannot tell what is unconfirmed', async () => {
    fx.broken.reads = 1;
    await showNew();
    expect(page()).toContain('This phone could not check for changes that were not confirmed.');
    expect(button('Create goal')).toBeUndefined();
    await tap('Retry');
    expect(button('Create goal')).toBeDefined();
  });
});

describe('a page that is closed already', () => {
  const release = async (one: ReturnType<typeof later>) => { await act(async () => { one.release(); }); await settle(); };
  const kinds = () => (JSON.parse(fx.phone.get(NOTES) ?? '[]') as { kind: string }[]).map(({ kind }) => kind);
  /** The phone's Back is free again after half a minute. */
  const giveUp = async () => { vi.setSystemTime(new Date('2026-12-29T06:01:00Z')); await tap('Go back'); await leave(); };

  describe('never clears a newer warning with its old answer', () => {
    const openStale = async (how: 'opening' | 'checking') => {
      const old = later();
      if (how === 'opening') {
        plan('read goal', { answers: old.promise });
        await showEdit();
      } else {
        await showEdit();
        await type(TARGET, '120');
        plan('edit', { fails: 'offline' });
        await tap('Save changes');
        plan('read goal', { answers: old.promise });
        await tap('Check again');
      }
      await tap('Go back');
      await leave();
      changeGoal({ name: 'Tablet' });
      return old;
    };

    it.each(['opening', 'checking'] as const)('about an edit (%s)', async (how) => {
      const [old, write] = [await openStale(how), later()];
      await showEdit();
      expect(field('Goal purpose').props.value).toBe('Tablet');
      await type(TARGET, '150');
      plan('edit', { fails: 'timeout', arrives: write.promise });
      await tap('Save changes');
      await release(old);
      expect(kinds()).toEqual(['edit']);
      await leave();
      await showEdit();
      await type(TARGET, '100');
      await tap('Save changes');
      await release(write);
      expect(goal().target_amount).toBe(100);
    });

    it.each(['opening', 'checking'] as const)('about a deletion (%s)', async (how) => {
      const [old, write] = [await openStale(how), later()];
      await showGoal();
      plan('delete goal', { fails: 'timeout', arrives: write.promise });
      await tap('Delete goal');
      await answerDialog('Delete');
      await tap('Refresh');
      await release(old);
      await resume();
      expect(kinds()).toEqual(['delete']);
      expect(button('Edit goal')!.props.disabled).toBe(true);
      await release(write);
      await resume();
      expect(texts()).toContain('This savings goal no longer exists.');
    });

    it('about a goal that was missing when it was asked', async () => {
      const old = later();
      const all = goals;
      goals = [];
      plan('read goal', { answers: old.promise });
      await showEdit();
      await tap('Go back');
      await leave();
      goals = all;
      await showGoal();
      plan('delete goal', { fails: 'offline' });
      await tap('Delete goal');
      await answerDialog('Delete');
      await release(old);
      expect(kinds()).toEqual(['delete']);
    });

    it('of another account', async () => {
      const old = await openStale('opening');
      fx.session = { user: { id: 'somebody else' } };
      goals = [...goals, { ...laptop, id: 'theirs', user_id: 'somebody else' }];
      fx.params = { goalId: 'theirs' };
      await show(<ManageScreen />);
      await type(TARGET, '150');
      plan('edit', { fails: 'offline' });
      await tap('Save changes');
      await release(old);
      expect(fx.phone.get('fincoach:unconfirmed-savings:somebody else')).toContain('"target_amount":150');
      expect(texts()).toContain('We couldn’t confirm this change');
    });
  });

  it.each(['opening', 'checking'] as const)('does not keep the news about an edit to itself (%s)', async (how) => {
    const [old, write] = [later(), later()];
    await showEdit();
    await type(TARGET, '150');
    plan('edit', { fails: 'timeout', arrives: write.promise });
    await tap('Save changes');
    if (how === 'opening') await leave();
    // This look starts after the change has landed, so it does show how that ended.
    await release(write);
    plan('read goal', { answers: old.promise });
    if (how === 'opening') await showEdit(); else await tap('Check again');
    await tap('Go back');
    await leave();
    await release(old);
    expect(kinds()).toEqual(['edit']);
    await showGoal();
    expect(texts()).toEqual(expect.arrayContaining(['of RM 150.00', 'Your change was saved.']));
  });

  it('leaves the first goal to the next form when it is found too late', async () => {
    const [first, old] = [later(), later()];
    await showNew();
    await type('Goal purpose', 'Camera');
    await type(TARGET, '100');
    plan('create', { fails: 'timeout', arrives: first.promise });
    await tap('Create goal');
    await tap('Check goal');
    await tap('Start a separate goal');
    await answerDialog('Start separate goal');
    await type('Goal purpose', 'Camera');
    await type(TARGET, '100');
    await release(first);
    plan('read goal', { answers: old.promise });
    await tap('Create goal');
    await giveUp();
    await release(old);
    expect(kinds()).toEqual(['create']);
    await show(<ManageScreen />);
    await tap('Check goal');
    expect(goals).toHaveLength(1);
    expect(moves.at(-1)).toBe('replace');
  });

  it('adds no separate goal when the look for the first one ends too late', async () => {
    await showNew();
    const fill = async () => { await type('Goal purpose', 'Camera'); await type(TARGET, '100'); };
    const separate = async () => { await tap('Check goal'); await tap('Start a separate goal'); await answerDialog('Start separate goal'); await fill(); };
    await fill();
    plan('create', { fails: 'offline' });
    await tap('Create goal');
    await separate();
    const old = later();
    plan('read goal', { answers: old.promise });
    await tap('Create goal');
    await giveUp();
    await show(<ManageScreen />);
    await separate();
    await tap('Create goal');
    await release(old);
    expect(goals.map((row) => row.name)).toEqual(['Camera']);
    expect(sent('create')).toHaveLength(2);
    expect(fx.phone.size).toBe(0);
  });

  const start: Record<'create' | 'edit' | 'delete goal' | 'remove' | 'add', () => Promise<void>> = {
    create: async () => { await showNew(); await type('Goal purpose', 'Camera'); await type(TARGET, '100'); await tap('Create goal'); },
    edit: async () => { await showEdit(); await type(TARGET, '150'); await tap('Save changes'); },
    'delete goal': async () => { await showGoal(); await tap('Delete goal'); await answerDialog('Delete'); },
    remove: async () => { contribute(30); await showGoal(); await tap('Delete RM 30.00 contribution'); await answerDialog('Delete'); },
    add: async () => { await showGoal(); await record('20'); },
  };
  const operations = Object.keys(start) as (keyof typeof start)[];

  it.each(operations)('sends no %s when Back came before it left the phone', async (operation) => {
    const slow = later();
    fx.slowWrite = slow.promise;
    await start[operation]();
    expect(sent(operation)).toHaveLength(0);
    await giveUp();
    await release(slow);
    expect(sent(operation)).toHaveLength(0);
    expect(fx.phone.size).toBe(0);
    expect(dialogs().filter(({ title }) => !title.startsWith('Delete'))).toHaveLength(0);
  });

  it.each(operations)('finishes a %s that had left before Back', async (operation) => {
    const slow = later();
    plan(operation, { answers: slow.promise });
    await start[operation]();
    expect(sent(operation)).toHaveLength(1);
    await giveUp();
    moves = [];
    await release(slow);
    // Done once, nothing is left open, and nothing opens for somebody who is elsewhere.
    expect(sent(operation)).toHaveLength(1);
    expect(fx.phone.size).toBe(0);
    expect(moves).toEqual([]);
    expect([goals.length, goal()?.target_amount, goal()?.current_amount]).toEqual({
      create: [1, undefined, undefined], edit: [1, 150, 0], 'delete goal': [0, undefined, undefined], remove: [1, 100, 0], add: [1, 100, 20],
    }[operation]);
  });

  it.each([
    ['add', 'RM 20.00 was not added.'], ['remove', 'RM 30.00 was not removed.'], ['delete goal', 'This goal was not deleted.'], ['edit', 'Your last change wasn’t saved'],
  ] as const)('tells on the goal page that a %s was refused after Back', async (operation, words) => {
    const slow = later();
    plan(operation, { arrives: slow.promise, fails: 'refused' });
    await start[operation]();
    await giveUp();
    await showGoal();
    await release(slow);
    expect(page()).toContain(words);
    expect(fx.phone.size).toBe(0);
    if (operation === 'edit') return;
    await refocus();
    expect(page()).not.toContain(words);
  });

  it.each(['edit', 'add', 'remove', 'delete goal'] as const)('does not carry a late %s failure into another sign-in of the same account', async (operation) => {
    const slow = later();
    plan(operation, { arrives: slow.promise, fails: 'refused' });
    await start[operation]();
    await giveUp();
    fx.signIn += 1;
    await release(slow);
    expect(fx.phone.size).toBe(0);
    await showGoal();
    expect(page()).not.toMatch(/wasn’t saved|was not (added|removed|deleted)/);
    await leave();
    await showEdit();
    expect(field(TARGET).props.value).toBe('100');
    expect(sent(operation)).toHaveLength(1);
  });

  it.each(['available', 'offline'])('ends an unfinished milestone check at sign-out even when preferences are %s later', async (status) => {
    const slow = later();
    fx.preferences.mockImplementationOnce(async () => {
      await slow.promise;
      if (status === 'offline') throw new Error('offline');
      return { savings_enabled: true, savings_milestones_enabled: true };
    });
    await showGoal();
    await record('50');
    expect(fx.preferences).toHaveBeenCalledOnce();
    await leave();
    fx.signIn += 1;
    await release(slow);
    await showGoal();
    expect(goal().current_amount).toBe(50);
    expect(fx.preferences).toHaveBeenCalledOnce();
    expect(alertTitles()).toEqual([]);
  });

  it('does not restore a discarded change when the original refusal arrives', async () => {
    const slow = later();
    plan('edit', { arrives: slow.promise, fails: 'refused' });
    await start.edit();
    await giveUp();
    changeGoal({ target_amount: 120 });
    await showGoal();
    await tap('Discard my change');
    await release(slow);
    expect(texts()).not.toContain('Your last change wasn’t saved');
    await leave();
    await showEdit();
    expect(field(TARGET).props.value).toBe('120');
    expect(sent('edit')).toHaveLength(1);
  });

  it('leaves the news to the page that is open now', async () => {
    const slow = later();
    plan('remove', { answers: slow.promise });
    await start.remove();
    await giveUp();
    await showGoal();
    await release(slow);
    expect(texts()).toEqual(expect.arrayContaining(['0%', '0 records']));
    expect(button('Add contribution')!.props.disabled).toBe(false);
  });
});

describe('a damaged list of unconfirmed changes', () => {
  const CARD = 'A savings change may be missing here';
  /** RM 20 was saved, its answer was lost, and then the phone's note about it is damaged. */
  const damage = async (how: (text: string) => string) => {
    await showGoal();
    plan('add', { fails: 'lost reply' });
    await record('20');
    await leave();
    const text = how(fx.phone.get(NOTES)!);
    fx.phone.set(NOTES, text);
    await show(<GoalScreen />);
    return text;
  };

  it.each([
    ['cut short', (text: string) => text.slice(0, -1)],
    ['replaced', () => '{}'],
    ['missing a value', (text: string) => text.replace('"newestId"', '"missingId"')],
  ])('that is %s is never taken for an empty one', async (_, how) => {
    const text = await damage(how);
    expect(texts()).toEqual(expect.arrayContaining([CARD, '20%', '1 record']));
    for (const label of ['Add contribution', 'Delete goal', 'Edit goal']) expect(button(label)!.props.disabled, label).toBe(true);
    await tap('Check again');
    await tap('I have checked');
    await answerDialog('Cancel');
    expect(fx.phone.get(NOTES)).toBe(text);
    expect(texts()).toContain(CARD);
    // The history shows that RM 20 is there, so the user goes on.
    await tap('I have checked');
    await answerDialog('Go on');
    expect(texts()).not.toContain(CARD);
    expect(button('Add contribution')!.props.disabled).toBe(false);
    expect(sent('add')).toHaveLength(1);
    expect(goal().current_amount).toBe(20);
  });

  it('keeps the part that can be read', async () => {
    await damage((text) => `[${text.slice(1, -1)},{"kind":"add"}]`);
    expect(texts()).toEqual(expect.arrayContaining([CARD, 'We couldn’t confirm this contribution']));
    expect(button('Yes, it was saved')!.props.disabled).toBe(true);
    fx.broken.writes = 1;
    await tap('I have checked');
    await answerDialog('Go on');
    expect(page()).toContain('This phone could not store that.');
    await tap('I have checked');
    await answerDialog('Go on');
    await tap('Yes, it was saved');
    expect(fx.phone.size).toBe(0);
    expect(button('Add contribution')!.props.disabled).toBe(false);
  });

  it.each([{ name: null }, { target_amount: '150' }, { deadline: '2026-02-30' }, { name: 'Trip', colour: 'red' }])('opens the edit form safely when a noted edit says %j', async (changes) => {
    const text = JSON.stringify([{ kind: 'edit', id: 'x', goalId: GOAL, since: 1, version: goal().updated_at, changes }]);
    fx.phone.set(NOTES, text);
    await showEdit();
    expect(texts()).toContain(CARD);
    expect(sent('edit')).toHaveLength(0);
    expect(fx.phone.get(NOTES)).toBe(text);
  });

  it.each([['a new goal', undefined], ['an edit', GOAL]])('blocks %s until the user has checked', async (_, goalId) => {
    fx.phone.set(NOTES, '[{');
    fx.params = { goalId };
    openPages('/savings', '/savings/manage');
    await show(<ManageScreen />);
    expect(texts()).toContain(CARD);
    expect(button(goalId ? 'Save changes' : 'Create goal')).toBeUndefined();
    await tap('I have checked');
    await answerDialog('Go on');
    expect(button(goalId ? 'Save changes' : 'Create goal')).toBeDefined();
  });
});

describe('the list and Home', () => {
  it('lists every goal when the server sends a few at a time', async () => {
    rowLimit = 2;
    goals = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ ...laptop, id, name: `Goal ${id}` }));
    await show(<GoalListScreen />);
    expect(texts().filter((text) => text.startsWith('Goal '))).toEqual(['Goal a', 'Goal b', 'Goal c', 'Goal d', 'Goal e']);
  });

  it('never lets an older list replace a newer one', async () => {
    const slow = later();
    plan('read goals', { answers: slow.promise });
    await show(<GoalListScreen />);
    dropGoal();
    await refocus();
    expect(texts()).toContain('Start your first savings goal');
    await act(async () => { slow.release(); });
    await settle();
    expect(texts()).not.toContain('Laptop');
  });

  it('Home tells loading, failed and no goals apart', async () => {
    const slow = later();
    plan('read goals', { answers: slow.promise, fails: 'refused', arrives: slow.promise });
    await show(<HomeScreen />);
    expect(texts()).toContain('Loading your savings goals…');
    await act(async () => { slow.release(); });
    await settle();
    expect(texts()).toContain('Could not load your savings goals.');
    expect(page()).not.toContain('No savings goals yet');
    goals = [];
    await tap('Retry');
    expect(texts()).toContain('No savings goals yet. Tap “Add” to start one.');
  });

  it('Home shows whole sen, and says when the goal may be out of date', async () => {
    contribute(99.5);
    await show(<HomeScreen />);
    expect(texts()).toContain('RM 99.50 / RM 100.00');
    plan('read goals', { fails: 'refused' });
    await refocus();
    expect(texts()).toEqual(expect.arrayContaining(['Laptop', 'Could not refresh. These figures may be out of date.']));
    await tap('Retry');
    expect(page()).not.toContain('out of date');
  });

  it('Home shows nothing of the last account', async () => {
    await show(<HomeScreen />);
    plan('read goals', { fails: 'refused' });
    fx.session = { user: { id: 'somebody else' } };
    await act(async () => { tree!.update(<HomeScreen />); });
    expect(texts()).not.toContain('Laptop');
    await settle();
    expect(texts()).toContain('Could not load your savings goals.');
  });

  it('the list follows a change that finished after its page was closed', async () => {
    const { savingsChanged } = await import('@/lib/savings-changes');
    await show(<GoalListScreen />);
    changeGoal({ name: 'Trip' });
    await act(async () => { savingsChanged('somebody else'); });
    await settle();
    expect(texts()).toContain('Laptop');
    await act(async () => { savingsChanged(ME); });
    await settle();
    expect(texts()).toContain('Trip');
  });
});
