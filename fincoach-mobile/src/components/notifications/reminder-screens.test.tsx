import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountAccessGate } from '@/components/account-access-gate';
import { ReminderFormScreen } from '@/components/notifications/reminder-form-screen';
import { RemindersListScreen } from '@/components/notifications/reminders-list-screen';
import { appDialog, AppDialogProvider } from '@/components/ui/app-dialog';
import { acknowledgeShown } from '@/lib/reminder-memory';
import type { BillReminder } from '@/lib/types';

// The real screens and the real data functions run here, against a small pretend server that
// can delay, refuse or lose the answer of any request, and that behaves like the database:
// it sets the version and the next notification, and it accepts an ID only once.

type Kind = 'read one' | 'read list' | 'add' | 'edit' | 'delete' | 'read settings';
type Rule = {
  /** The request reaches the server only after this. */
  arrives?: Promise<unknown>;
  /** The server has done the work, but its answer reaches the phone only after this. */
  answers?: Promise<unknown>;
  /** 'timeout': the phone gives up at once, and the request reaches the server after `arrives`. */
  fails?: 'refused' | 'offline' | 'lost reply' | 'timeout';
};
type Answer = { data: unknown; error: unknown };
type DialogButton = { text: string; onPress?: () => void };

const fx = vi.hoisted(() => ({
  from: null as unknown as (table: string) => unknown,
  session: null as { user: { id: string } } | null,
  params: {} as Record<string, string>,
  back: vi.fn(), push: vi.fn(), dialog: vi.fn(),
  hardwareBack: [] as (() => boolean)[],
  /** Another page opens over the screen, and closes again. */
  coverScreen: () => {}, uncoverScreen: () => {},
  phone: new Map<string, string>(),
  /** The next writes to the phone's storage wait for these. */
  slowStorage: [] as Promise<unknown>[],
  /** What the account check answers, and the app coming back to the front, which asks again. */
  access: 'active', resume: () => {},
}));

vi.mock('@expo/vector-icons', () => ({ MaterialIcons: 'Icon' }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => fx.phone.get(key) ?? null,
    setItem: async (key: string, value: string) => { await fx.slowStorage.shift(); fx.phone.set(key, value); },
    removeItem: async (key: string) => { fx.phone.delete(key); },
  },
}));
vi.mock('expo-crypto', async () => ({ randomUUID: (await import('node:crypto')).randomUUID }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  const covers = new Set<{ stop?: void | (() => void); effect: () => void | (() => void) }>();
  fx.coverScreen = () => covers.forEach((cover) => { cover.stop?.(); cover.stop = undefined; });
  fx.uncoverScreen = () => covers.forEach((cover) => { cover.stop = cover.effect(); });
  return {
    router: { back: fx.back, push: fx.push },
    usePathname: () => '/alerts/reminders',
    useLocalSearchParams: () => fx.params,
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(() => {
      const cover = { effect, stop: effect() };
      covers.add(cover);
      return () => { covers.delete(cover); cover.stop?.(); };
    }, [effect]),
  };
});
vi.mock('@react-native-community/netinfo', () => ({ default: { fetch: async () => ({ isConnected: true }) } }));
vi.mock('react-native', () => ({
  Keyboard: { dismiss: () => {} },
  AppState: { addEventListener: (_: string, listener: (state: string) => void) => { fx.resume = () => listener('active'); return { remove: () => {} }; } },
  Modal: 'Modal', Text: 'Text', ActivityIndicator: 'ActivityIndicator', Pressable: 'Pressable', RefreshControl: 'RefreshControl', ScrollView: 'ScrollView', Switch: 'Switch', View: 'View',
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  BackHandler: {
    addEventListener: (_: string, listener: () => boolean) => {
      fx.hardwareBack.push(listener);
      return { remove: () => { fx.hardwareBack.splice(fx.hardwareBack.indexOf(listener), 1); } };
    },
  },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/components/notifications/time-picker-field', () => ({ TimePickerField: 'TimePickerField' }));
vi.mock('@/components/savings/date-field', () => ({ DateField: 'DateField' }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text', AppTextInput: 'TextInput' }));
vi.mock('@/components/ui/animated-pressable', () => ({ AnimatedPressable: 'Pressable' }));
// Written down for every test, and really shown in the tests that put the dialog provider around the screen.
vi.mock('@/components/ui/app-dialog', async (original) => {
  const real = await original<typeof import('@/components/ui/app-dialog')>();
  return { ...real, appDialog: { open: (...args: Parameters<typeof real.appDialog.open>) => { fx.dialog(...args); return real.appDialog.open(...args); } } };
});
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ session: fx.session }) }));
vi.mock('@/lib/supabase', () => ({ supabase: { from: (table: string) => fx.from(table) } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---- The pretend server ----
const DAY = 86_400_000;
let rows: BillReminder[];
let rules: Partial<Record<Kind, Rule[]>>;
let log: { kind: Kind; sent?: Record<string, unknown> }[];
let version: number;

const plan = (kind: Kind, ...next: Rule[]) => { rules[kind] = [...(rules[kind] ?? []), ...next]; };
const sent = (kind: Kind) => log.filter((entry) => entry.kind === kind).map((entry) => entry.sent);
const stored = (id = 'bill') => rows.find((row) => row.id === id)!;
const nextVersion = () => `2027-02-01T00:00:00.${String(++version).padStart(6, '0')}+00:00`;

/** What the database triggers do on every write. */
function settle(row: BillReminder): BillReminder {
  const next = row.enabled ? new Date(Date.parse(row.due_at) - row.lead_days * DAY).toISOString() : null;
  return { ...row, title: row.title.trim(), next_trigger_at: next, updated_at: nextVersion() };
}
/** Another phone, or the scheduled job, changes a reminder. */
function changeOnServer(id: string, change: Partial<BillReminder>) {
  rows = rows.map((row) => (row.id === id ? settle({ ...row, ...change }) : row));
}

async function request(kind: Kind, body: Record<string, unknown> | undefined, run: () => Answer): Promise<Answer> {
  log.push({ kind, sent: body });
  const lostConnection: Answer = { data: null, error: { message: 'TypeError: Network request failed', code: '' } };
  const rule = rules[kind]?.shift() ?? {};
  if (rule.fails === 'timeout') {
    void rule.arrives!.then(run);
    return lostConnection;
  }
  await rule.arrives;
  if (rule.fails === 'offline') return lostConnection;
  if (rule.fails === 'refused') return { data: null, error: { message: 'permission denied', code: '42501' } };
  const answer = run();
  await rule.answers;
  return rule.fails === 'lost reply' ? lostConnection : answer;
}

function table(name: string) {
  const filters: [string, unknown][] = [];
  let write: { kind: 'add' | 'edit' | 'delete'; body?: Record<string, unknown> } | null = null;
  const matches = (row: object) => filters.every(([column, value]) => (row as Record<string, unknown>)[column] === value);

  const run = (one: 'exactly one' | 'at most one' | null): Promise<Answer> => {
    if (name === 'account_access') return Promise.resolve(fx.access === 'unavailable' ? { data: null, error: { message: 'offline' } } : { data: { status: fx.access }, error: null });
    const shape = (found: unknown[]): Answer => {
      if (!one) return { data: structuredClone(found), error: null };
      if (found.length) return { data: structuredClone(found[0]), error: null };
      return { data: null, error: one === 'at most one' ? null : { code: 'PGRST116', message: 'no rows' } };
    };
    if (name === 'notification_preferences') {
      return request('read settings', undefined, () => shape([{ user_id: 'ana', default_bill_lead_days: 3, default_bill_reminder_time: '09:00:00', timezone: 'Asia/Kuala_Lumpur' }]));
    }
    if (!write) return request(one ? 'read one' : 'read list', undefined, () => shape(rows.filter(matches)));
    const { kind, body } = write;
    return request(kind, body, () => {
      if (kind === 'add') {
        const row = { id: crypto.randomUUID(), last_triggered_at: null, created_at: nextVersion(), ...body } as BillReminder;
        if (rows.some((known) => known.id === row.id)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        rows = [...rows, settle(row)];
        return shape([rows.at(-1)]);
      }
      const ids = rows.filter(matches).map((row) => row.id);
      if (kind === 'delete') {
        rows = rows.filter((row) => !ids.includes(row.id));
        return shape(ids.map((id) => ({ id })));
      }
      ids.forEach((id) => changeOnServer(id, body as Partial<BillReminder>));
      return shape(rows.filter((row) => ids.includes(row.id)));
    });
  };

  const query = {
    select: () => query, order: () => query,
    eq: (column: string, value: unknown) => { filters.push([column, value]); return query; },
    insert: (body: Record<string, unknown>) => { write = { kind: 'add', body }; return query; },
    update: (body: Record<string, unknown>) => { write = { kind: 'edit', body }; return query; },
    delete: () => { write = { kind: 'delete' }; return query; },
    single: () => run('exactly one'), maybeSingle: () => run('at most one'),
    then: (done: (answer: Answer) => unknown, failed?: (error: unknown) => unknown) => run(null).then(done, failed),
  };
  return query;
}

// ---- The screen ----
let screen: ReactTestRenderer;
const settleScreen = () => act(async () => { for (let turn = 0; turn < 150; turn += 1) await Promise.resolve(); });

async function open(element: React.ReactElement) {
  await act(async () => { screen = create(element); });
  await settleScreen();
}
const openForm = async (params: Record<string, string> = {}) => { fx.params = params; await open(<ReminderFormScreen />); };
const openList = () => open(<RemindersListScreen />);
const close = () => act(async () => { screen.unmount(); });
const leaveAndReturn = async () => { await act(async () => { fx.coverScreen(); }); await act(async () => { fx.uncoverScreen(); }); await settleScreen(); };

const textOf = (node: ReactTestInstance | string): string => (typeof node === 'string' ? node : node.children.map(textOf).join(''));
const all = (type: string) => screen.root.findAll((node) => (node.type as unknown) === type);
const shownText = () => all('Text').map(textOf).join('\n');
const button = (label: string) => all('Pressable').find((node) => node.props.accessibilityLabel === label || textOf(node) === label);
const field = (label: string) => (label === 'Name' ? all('TextInput')[0] : label === 'Amount' ? all('TextInput')[1] : label === 'Date' ? all('DateField')[0] : all('TimePickerField')[0]);
const switchOf = (title: string) => all('Switch').find((node) => String(node.props.accessibilityLabel).endsWith(` ${title}`));

async function tap(label: string) {
  const target = button(label);
  if (!target) throw new Error(`There is no "${label}" button on: ${shownText()}`);
  await act(async () => { if (!target.props.disabled) target.props.onPress(); });
  await settleScreen();
}
async function enter(label: string, value: string) {
  await act(async () => { const target = field(label); (target.props.onChangeText ?? target.props.onChange)(value); });
}
/** Every tap area around this part of the screen. A browser hands a tap to all of them. */
function pressablesAround(node: ReactTestInstance) {
  const found: ReactTestInstance[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) if ((parent.type as unknown) === 'Pressable') found.push(parent);
  return found;
}
/** Taps the switch as a finger does, so whatever lies around it is tapped too. */
async function flip(title: string, on: boolean, wait = true) {
  await act(async () => {
    const target = switchOf(title)!;
    target.props.onValueChange(on);
    pressablesAround(target).forEach((area) => area.props.onPress());
  });
  if (wait) await settleScreen();
}
const dialogs = () => fx.dialog.mock.calls.map(([title, message]) => `${title} ${message}`);
async function answerDialog(label: string) {
  const buttons = fx.dialog.mock.calls.at(-1)![2] as DialogButton[];
  await act(async () => { buttons.find((entry) => entry.text === label)!.onPress?.(); });
  await settleScreen();
}
/** The section titles, each with the reminders below it. */
function sections() {
  const found: Record<string, string[]> = {};
  let current = '';
  for (const node of screen.root.findAll((entry) => (entry.type as unknown) === 'Text' || (entry.type as unknown) === 'Pressable')) {
    const label = String(node.props.accessibilityLabel ?? '');
    if ((node.type as unknown) === 'Pressable' && label.startsWith('Edit ')) found[current].push(label.slice(5));
    else if ((node.type as unknown) === 'Text' && node.props.style?.textTransform === 'uppercase') { current = textOf(node); found[current] = []; }
  }
  return found;
}
function gate() {
  let release = () => {};
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { opened, release: async () => { release(); await settleScreen(); } };
}

const bill = (change: Partial<BillReminder> = {}): BillReminder => settle({
  id: 'bill', user_id: 'ana', type: 'bill', title: 'Rent', amount: 500, due_at: '2027-02-28T01:00:00+00:00', lead_days: 3,
  recurrence: 'monthly', recurrence_anchor_day: 31, enabled: true, next_trigger_at: null, last_triggered_at: null,
  created_at: '2027-01-01T00:00:00+00:00', updated_at: '', ...change,
});

beforeEach(async () => {
  // Unanswered reminders of the last test are still in the app's memory. Years later they are dropped.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2099-01-01T00:00:00.000Z') });
  await acknowledgeShown('ana', []);
  vi.setSystemTime(new Date('2027-02-10T04:00:00.000Z'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  version = 0; rows = []; rules = {}; log = [];
  fx.from = table; fx.session = { user: { id: 'ana' } }; fx.params = {}; fx.phone.clear(); fx.slowStorage = []; fx.access = 'active';
});
afterEach(async () => { await close(); vi.useRealTimers(); vi.restoreAllMocks(); });

/** The same phone, now used by someone else. */
async function switchAccount(id: string, element: React.ReactElement) {
  fx.session = { user: { id } }; fx.params = {};
  await act(async () => { screen.update(element); });
  await settleScreen();
}

async function fillNew(title = 'Wi-Fi') {
  await enter('Name', title);
  await enter('Date', '2027-02-20');
}

describe('adding a reminder', () => {
  it('stores it once and goes back', async () => {
    await openForm();
    await fillNew(' Wi-Fi ');
    await tap('Create reminder');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: 'ana', title: 'Wi-Fi', amount: null, due_at: '2027-02-20T01:00:00.000Z', lead_days: 3, recurrence: 'none', recurrence_anchor_day: 20, enabled: true });
    expect(fx.back).toHaveBeenCalledTimes(1);
    expect(dialogs()).toEqual([]);
  });

  it('finds the saved reminder when only the answer was lost', async () => {
    plan('add', { fails: 'lost reply' });
    await openForm();
    await fillNew();
    await tap('Create reminder');
    expect(rows).toHaveLength(1);
    expect(fx.back).toHaveBeenCalledTimes(1);
    expect(dialogs()).toEqual([]);
  });

  it('does not add a second one when the user tries again', async () => {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew();
    await tap('Create reminder');
    expect(fx.back).not.toHaveBeenCalled();
    expect(dialogs()).toHaveLength(1);
    await tap('Create reminder');
    expect(rows).toHaveLength(1);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('keeps one reminder with the newest answers when they were corrected before trying again', async () => {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew('Wifi');
    await tap('Create reminder');
    await enter('Name', 'Wi-Fi home');
    await tap('Create reminder');
    expect(rows.map((row) => row.title)).toEqual(['Wi-Fi home']);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('does not bring back an alert the scheduled job has already handled', async () => {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew();
    await tap('Create reminder');
    changeOnServer(rows[0].id, { enabled: false, last_triggered_at: rows[0].next_trigger_at });
    await tap('Create reminder');
    expect(rows).toHaveLength(1);
    expect(rows[0].enabled).toBe(false);
    expect(sent('edit')).toEqual([]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('recognises the same reminder on a newly opened form', async () => {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew();
    await tap('Create reminder');
    await close();
    await openForm();
    await fillNew();
    await tap('Create reminder');
    expect(rows).toHaveLength(1);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('still lets the user add the same bill twice on purpose', async () => {
    for (let time = 0; time < 2; time += 1) {
      await openForm();
      await fillNew();
      await tap('Create reminder');
      await close();
    }
    expect(rows).toHaveLength(2);
    // An unanswered one counts as seen once the list has shown it.
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew('Water');
    await tap('Create reminder');
    await close();
    await openList();
    await close();
    await openForm();
    await fillNew('Water');
    await tap('Create reminder');
    expect(rows.filter((row) => row.title === 'Water')).toHaveLength(2);
  });

  it('uses the same ID when the first try arrives only after the user went Back', async () => {
    const arrival = gate();
    plan('add', { arrives: arrival.opened });
    await openForm();
    await fillNew('Internet');
    await tap('Create reminder');
    vi.setSystemTime(Date.now() + 31_000);
    await tap('Go back');
    expect(fx.back).toHaveBeenCalledTimes(1);
    await close();
    await openForm();
    await arrival.release();
    await fillNew('Internet');
    await tap('Create reminder');
    expect(rows.map((row) => row.title)).toEqual(['Internet']);
  });

  it('shows a save that finished late on the list, and then lets the user add a second one', async () => {
    const arrival = gate();
    plan('add', { arrives: arrival.opened });
    await openForm();
    await fillNew('Internet');
    await tap('Create reminder');
    await close();
    await openList();
    expect(shownText()).toContain('No reminders yet');
    await arrival.release();
    expect(switchOf('Internet')).toBeDefined();
    await close();
    await openForm();
    await fillNew('Internet');
    await tap('Create reminder');
    expect(rows).toHaveLength(2);
  });

  it('does not count a list that nobody saw as proof that the reminder was seen', async () => {
    const slow = gate();
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew();
    await tap('Create reminder');
    await close();
    plan('read list', { answers: slow.opened });
    await openList();
    await act(async () => { fx.coverScreen(); });
    await slow.release();
    await close();
    await openForm();
    await fillNew();
    await tap('Create reminder');
    expect(rows).toHaveLength(1);
  });

  it('shows newer answers from another phone instead of writing the old ones over them', async () => {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew('Water');
    await tap('Create reminder');
    const newer = { title: 'Water and sewage', amount: 55, due_at: '2027-02-20T02:00:00.000Z' };
    changeOnServer(rows[0].id, newer);
    await tap('Create reminder');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject(newer);
    expect(fx.back).not.toHaveBeenCalled();
    expect(dialogs().at(-1)).toContain('Water and sewage');
    expect([field('Name').props.value, field('Amount').props.value, field('Time').props.value]).toEqual(['Water and sewage', '55', '10:00']);
    await tap('Save changes');
    expect(rows[0]).toMatchObject(newer);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('corrects only the name of a reminder that was sent meanwhile', async () => {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew('Gas');
    await tap('Create reminder');
    vi.setSystemTime(new Date('2027-02-17T03:00:00Z'));
    changeOnServer(rows[0].id, { enabled: false, last_triggered_at: rows[0].next_trigger_at });
    await enter('Name', 'Gas home');
    await tap('Create reminder');
    expect(rows[0]).toMatchObject({ enabled: false, title: 'Gas home', next_trigger_at: null });
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('never drops a corrected date without a word', async () => {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew('Insurance');
    await tap('Create reminder');
    vi.setSystemTime(new Date('2027-02-17T03:00:00Z'));
    changeOnServer(rows[0].id, { enabled: false, last_triggered_at: rows[0].next_trigger_at });
    await enter('Date', '2027-03-20');
    await tap('Create reminder');
    expect(fx.back).not.toHaveBeenCalled();
    expect(field('Date').props.value).toBe('2027-03-20');
    await tap('Save changes');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ enabled: true, due_at: '2027-03-20T01:00:00.000Z' });
  });

  it('shows the saved reminder when the answer comes while another page is open', async () => {
    const answer = gate();
    plan('add', { answers: answer.opened });
    await openForm();
    await fillNew();
    await tap('Create reminder');
    await act(async () => { fx.coverScreen(); });
    await answer.release();
    expect(fx.back).not.toHaveBeenCalled();
    await act(async () => { fx.uncoverScreen(); });
    await settleScreen();
    await tap('Save changes');
    expect(rows).toHaveLength(1);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('sends once for a fast double tap, and Back waits for the answer', async () => {
    const answer = gate();
    plan('add', { answers: answer.opened });
    await openForm();
    await fillNew();
    const create = button('Create reminder')!;
    await act(async () => { create.props.onPress(); create.props.onPress(); });
    await settleScreen();
    expect(sent('add')).toHaveLength(1);
    await tap('Go back');
    expect(fx.hardwareBack.some((listener) => listener())).toBe(true);
    expect(fx.back).not.toHaveBeenCalled();
    await answer.release();
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('keeps what was typed when another page was open for a moment', async () => {
    await openForm();
    await fillNew('Water');
    await leaveAndReturn();
    expect(field('Name').props.value).toBe('Water');
    expect(field('Date').props.value).toBe('2027-02-20');
  });

  it('reads the time as Malaysia time on a phone set to another country', async () => {
    // Deleting TZ does not bring the old zone back, so its name is kept.
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = 'America/New_York';
    try {
      expect(new Date('2027-02-20T01:00:00Z').getDate()).toBe(19);
      await openForm();
      await fillNew();
      await tap('Create reminder');
      expect(rows[0].due_at).toBe('2027-02-20T01:00:00.000Z');
      const { id } = rows[0];
      await close();
      await openForm({ id });
      expect([field('Date').props.value, field('Time').props.value]).toEqual(['2027-02-20', '09:00']);
    } finally {
      process.env.TZ = zone;
    }
  });
});

describe('editing a reminder', () => {
  it('keeps a month-end bill on day 31 when only its name changes', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    expect(field('Date').props.value).toBe('2027-02-28');
    await enter('Name', 'House rent');
    await tap('Save changes');
    expect(sent('edit')).toEqual([{ title: 'House rent' }]);
    expect(stored()).toMatchObject({ title: 'House rent', recurrence_anchor_day: 31 });
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('follows the new day when the user picks another date or another repeat', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    await enter('Date', '2027-03-15');
    await tap('Save changes');
    expect(stored()).toMatchObject({ recurrence_anchor_day: 15, due_at: '2027-03-15T01:00:00.000Z' });
    await close();
    rows = [bill()];
    await openForm({ id: 'bill' });
    await tap('Yearly');
    await tap('Save changes');
    expect(stored()).toMatchObject({ recurrence_anchor_day: 28, recurrence: 'yearly' });
  });

  it('does not pull the date back when the scheduled job moved it meanwhile', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    changeOnServer('bill', { due_at: '2027-03-31T01:00:00+00:00', last_triggered_at: '2027-02-25T01:00:00+00:00' });
    await enter('Name', 'House rent');
    await tap('Save changes');
    expect(stored()).toMatchObject({ title: 'House rent', due_at: '2027-03-31T01:00:00+00:00', recurrence_anchor_day: 31 });
    expect(fx.back).toHaveBeenCalledTimes(1);
    expect(dialogs()).toEqual([]);
  });

  it('shows the newer schedule and keeps the typed one when both changed it', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    changeOnServer('bill', { due_at: '2027-03-31T01:00:00+00:00', amount: 550 });
    await enter('Date', '2027-02-26');
    await tap('Save changes');
    expect(stored().due_at).toBe('2027-03-31T01:00:00+00:00');
    expect(fx.back).not.toHaveBeenCalled();
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]).toContain('31 Mar');
    expect(field('Date').props.value).toBe('2027-02-26');
    expect(field('Amount').props.value).toBe('550');
    await tap('Save changes');
    expect(stored()).toMatchObject({ due_at: '2027-02-26T01:00:00.000Z', amount: 550, recurrence_anchor_day: 26 });
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('leaves a one-time reminder on when it was sent while the user was planning it again', async () => {
    rows = [bill({ recurrence: 'none', recurrence_anchor_day: 28 })];
    await openForm({ id: 'bill' });
    changeOnServer('bill', { enabled: false, last_triggered_at: '2027-02-25T01:00:00+00:00' });
    await enter('Date', '2027-03-20');
    await tap('Save changes');
    expect(dialogs()).toHaveLength(1);
    await tap('Save changes');
    expect(stored()).toMatchObject({ due_at: '2027-03-20T01:00:00.000Z', enabled: true });
  });

  it('knows that an edit was saved when only the answer was lost', async () => {
    rows = [bill()];
    plan('edit', { fails: 'lost reply' });
    await openForm({ id: 'bill' });
    await enter('Name', 'House rent');
    await tap('Save changes');
    expect(sent('edit')).toHaveLength(1);
    expect(fx.back).toHaveBeenCalledTimes(1);
    expect(dialogs()).toEqual([]);
  });

  it('really changes a name back after the edit that is undone lost its answer', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    plan('edit', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await enter('Name', 'Rent modified');
    await tap('Save changes');
    expect(stored().title).toBe('Rent modified');
    expect(fx.back).not.toHaveBeenCalled();
    await enter('Name', 'Rent');
    await enter('Amount', '620');
    await tap('Save changes');
    expect(stored()).toMatchObject({ title: 'Rent', amount: 620 });
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('does not let an undone edit arrive after all', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    const before = stored().updated_at;
    plan('edit', { fails: 'offline' });
    plan('read one', { fails: 'offline' });
    await enter('Name', 'Rent modified');
    await tap('Save changes');
    await enter('Name', 'Rent');
    await tap('Save changes');
    // The lost request asks for the version it was written for, which no longer exists.
    expect(stored().title).toBe('Rent');
    expect(stored().updated_at).not.toBe(before);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('keeps an unanswered edit apart from newer values after another page was open', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    plan('edit', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await enter('Name', 'Rent modified');
    await tap('Save changes');
    await enter('Name', 'Rent');
    await leaveAndReturn();
    expect(field('Name').props.value).toBe('Rent');
    await tap('Save changes');
    expect(stored().title).toBe('Rent');
  });

  it('shows both names when somebody else renamed it after an unanswered edit', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    plan('edit', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await enter('Name', 'House rent');
    await tap('Save changes');
    changeOnServer('bill', { title: 'Flat' });
    await tap('Save changes');
    expect(stored().title).toBe('Flat');
    expect(dialogs().at(-1)).toContain('“Flat”');
    expect(field('Name').props.value).toBe('House rent');
    expect(fx.back).not.toHaveBeenCalled();
  });

  it('keeps a newer date when an unanswered rename is saved again', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    plan('edit', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await enter('Name', 'House rent');
    await tap('Save changes');
    changeOnServer('bill', { due_at: '2027-03-31T01:00:00Z', last_triggered_at: '2027-02-25T01:00:00Z' });
    await tap('Save changes');
    expect(stored()).toMatchObject({ title: 'House rent', due_at: '2027-03-31T01:00:00Z', recurrence_anchor_day: 31 });
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('renames a one-time reminder that was sent meanwhile without turning it on', async () => {
    rows = [bill({ recurrence: 'none', recurrence_anchor_day: 28 })];
    await openForm({ id: 'bill' });
    await enter('Name', 'Only the name');
    vi.setSystemTime(new Date('2027-02-25T01:00:01Z'));
    changeOnServer('bill', { enabled: false, last_triggered_at: stored().next_trigger_at });
    await tap('Save changes');
    expect(stored()).toMatchObject({ enabled: false, title: 'Only the name' });
  });

  it('pauses or renames an overdue reminder without asking for another date', async () => {
    const overdue = { recurrence: 'weekly', due_at: '2027-01-01T01:00:00Z', recurrence_anchor_day: 1 } as const;
    rows = [bill(overdue)];
    await openForm({ id: 'bill' });
    await enter('Name', 'Weekly rent');
    await tap('Save changes');
    expect(stored()).toMatchObject({ title: 'Weekly rent', enabled: true });
    await close();
    await openForm({ id: 'bill' });
    await act(async () => { all('Switch')[0].props.onValueChange(false); });
    await tap('Save changes');
    expect(stored()).toMatchObject({ enabled: false, due_at: overdue.due_at });
    await close();
    await openForm({ id: 'bill' });
    await act(async () => { all('Switch')[0].props.onValueChange(true); });
    await tap('Save changes');
    expect(stored().enabled).toBe(false);
    expect(field('Date').props.error).toBe('Choose a future due date and time.');
  });

  it('says that nothing was saved while offline, and keeps the typed name', async () => {
    rows = [bill()];
    plan('edit', { fails: 'offline' });
    plan('read one', {}, { fails: 'offline' });
    await openForm({ id: 'bill' });
    await enter('Name', 'House rent');
    await tap('Save changes');
    expect(fx.back).not.toHaveBeenCalled();
    expect(dialogs()).toHaveLength(1);
    expect(field('Name').props.value).toBe('House rent');
    await tap('Save changes');
    expect(stored().title).toBe('House rent');
  });

  it('sends nothing when nothing was changed', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    await tap('Save changes');
    expect(sent('edit')).toEqual([]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('keeps the typed name and takes in other changes after another page was open', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    await enter('Name', 'House rent');
    changeOnServer('bill', { amount: 550 });
    await leaveAndReturn();
    expect(field('Name').props.value).toBe('House rent');
    expect(field('Amount').props.value).toBe('550');
  });

  it('offers no Save or Delete for a reminder that is gone', async () => {
    await openForm({ id: 'bill' });
    expect(button('Save changes')).toBeUndefined();
    expect(button('Delete reminder')).toBeUndefined();
    expect(shownText()).toContain('no longer exists');
    await tap('Back to reminders');
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('offers no Save or Delete until the reminder could be read', async () => {
    rows = [bill()];
    plan('read one', { fails: 'offline' });
    await openForm({ id: 'bill' });
    expect(button('Save changes')).toBeUndefined();
    expect(button('Delete reminder')).toBeUndefined();
    await tap('Retry');
    expect(field('Name').props.value).toBe('Rent');
    expect(button('Save changes')).toBeDefined();
  });

  it('is not changed by a Retry that is older than what the page shows', async () => {
    rows = [bill()];
    const old = gate();
    plan('read one', { fails: 'offline' }, { answers: old.opened });
    await openForm({ id: 'bill' });
    await tap('Retry');
    changeOnServer('bill', { title: 'New name' });
    await leaveAndReturn();
    expect(field('Name').props.value).toBe('New name');
    await old.release();
    expect(field('Name').props.value).toBe('New name');
  });

  it('is not hidden by an older Retry that found nothing or failed', async () => {
    for (const rule of [{}, { fails: 'offline' as const }]) {
      rows = [];
      const old = gate();
      plan('read one', { fails: 'offline' }, { answers: old.opened, ...rule });
      await openForm({ id: 'bill' });
      await tap('Retry');
      rows = [bill()];
      await leaveAndReturn();
      await old.release();
      expect(field('Name')?.props.value).toBe('Rent');
      await close();
      log = []; rules = {};
    }
    await openForm({ id: 'bill' });
  });

  it('opens the reminder although the notification settings could not be read', async () => {
    rows = [bill()];
    plan('read settings', { fails: 'offline' });
    await openForm({ id: 'bill' });
    expect(field('Name').props.value).toBe('Rent');
  });

  it('says so when the reminder was deleted while it was being edited', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    rows = [];
    await enter('Name', 'House rent');
    await tap('Save changes');
    expect(rows).toEqual([]);
    expect(button('Save changes')).toBeUndefined();
    expect(shownText()).toContain('no longer exists');
  });

  it('never shows the reminder of an earlier page or account', async () => {
    rows = [bill(), bill({ id: 'other', title: 'Phone' }), bill({ id: 'bens', user_id: 'ben', title: 'Gym' })];
    const slow = gate();
    plan('read one', { answers: slow.opened });
    await openForm({ id: 'bill' });
    fx.params = { id: 'other' };
    await act(async () => { screen.update(<ReminderFormScreen />); });
    await settleScreen();
    await slow.release();
    expect(field('Name').props.value).toBe('Phone');
    await enter('Name', 'Typed by Ana');
    fx.session = { user: { id: 'ben' } }; fx.params = { id: 'bens' };
    await act(async () => { screen.update(<ReminderFormScreen />); });
    await settleScreen();
    expect(field('Name').props.value).toBe('Gym');
  });

  it('asks for another time before a sent one-time reminder is turned on again', async () => {
    rows = [bill({ recurrence: 'none', recurrence_anchor_day: 11, due_at: '2027-02-11T01:00:00+00:00', enabled: false, last_triggered_at: '2027-02-08T01:00:00+00:00' })];
    await openForm({ id: 'bill', turnOn: '1' });
    expect(all('Switch')[0].props.value).toBe(true);
    await tap('Save changes');
    // Another date whose early reminder has passed as well is no better.
    await enter('Date', '2027-02-12');
    await tap('Save changes');
    expect(sent('edit')).toEqual([]);
    expect(dialogs()).toHaveLength(2);
    await enter('Date', '2027-02-25');
    await tap('Save changes');
    expect(stored()).toMatchObject({ enabled: true, due_at: '2027-02-25T01:00:00.000Z' });
  });
});

describe('when the first reminder comes', () => {
  it('is always visible, and follows the date, time and early days', async () => {
    await openForm();
    expect(shownText()).not.toContain('First reminder');
    await enter('Date', '2027-02-20');
    expect(shownText()).toContain('First reminder · 17 Feb, 9:00 AM (Malaysia time)');
    await enter('Time', '14:30');
    expect(shownText()).toContain('First reminder · 17 Feb, 2:30 PM (Malaysia time)');
    await tap('More options');
    await tap('Reduce early reminder days');
    expect(shownText()).toContain('First reminder · 18 Feb, 2:30 PM (Malaysia time)');
    await enter('Date', '2027-02-11');
    expect(shownText()).toContain('Reminder time has passed · 9 Feb, 2:30 PM (Malaysia time)');
  });

  it('asks before it adds a bill whose early reminder is too late', async () => {
    await openForm();
    await enter('Name', 'Tomorrow');
    await enter('Date', '2027-02-11');
    await tap('Create reminder');
    expect(rows).toEqual([]);
    expect(dialogs()[0]).toContain('8 Feb · 9:00 AM');
    await answerDialog('Cancel');
    await tap('Create reminder');
    await answerDialog('Change timing');
    expect(rows).toEqual([]);
    expect(button('Reduce early reminder days')).toBeDefined();
    await tap('Create reminder');
    await answerDialog('Notify on due date');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ lead_days: 0, due_at: '2027-02-11T01:00:00.000Z', next_trigger_at: '2027-02-11T01:00:00.000Z' });
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('uses the clock at the moment of saving', async () => {
    await openForm();
    await fillNew();
    vi.setSystemTime(new Date('2027-02-18T01:00:00Z'));
    await tap('Create reminder');
    expect(rows).toEqual([]);
    expect(dialogs()).toHaveLength(1);
    vi.setSystemTime(new Date('2027-02-20T02:00:00Z'));
    await answerDialog('Notify on due date');
    expect(rows).toEqual([]);
    expect(field('Date').props.error).toBe('Choose a future due date and time.');
  });

  it('does nothing for the next account when the dialog is answered after a switch', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    await tap('Delete reminder');
    fx.session = { user: { id: 'ben' } }; fx.params = {};
    await act(async () => { screen.update(<ReminderFormScreen />); });
    await settleScreen();
    await answerDialog('Delete');
    expect(rows).toHaveLength(1);
    expect(sent('delete')).toEqual([]);
  });
});

describe('deleting a reminder', () => {
  async function remove() { await tap('Delete reminder'); await answerDialog('Delete'); }

  it('is done when only the answer was lost', async () => {
    rows = [bill()];
    plan('delete', { fails: 'lost reply' });
    await openForm({ id: 'bill' });
    await remove();
    expect(rows).toEqual([]);
    expect(fx.back).toHaveBeenCalledTimes(1);
    expect(dialogs()).toHaveLength(1);
  });

  it('asks again when its time or switch changed after the question was opened', async () => {
    for (const newer of [{ due_at: '2027-02-28T06:00:00.000Z' }, { enabled: false }, { due_at: '2027-03-31T01:00:00+00:00', last_triggered_at: '2027-02-25T01:00:00+00:00' }]) {
      fx.back.mockClear(); fx.dialog.mockClear();
      rows = [bill()];
      await openForm({ id: 'bill' });
      await enter('Name', 'Typed');
      await tap('Delete reminder');
      changeOnServer('bill', newer);
      await answerDialog('Delete');
      expect(stored()).toMatchObject(newer);
      expect(fx.back).not.toHaveBeenCalled();
      expect(dialogs().at(-1)).toContain('It was not deleted');
      expect(field('Name').props.value).toBe('Typed');
      await remove();
      expect(rows).toEqual([]);
      expect(fx.back).toHaveBeenCalledTimes(1);
      await close();
    }
    await openForm({ id: 'bill' });
  });

  it('keeps a reminder that was rewritten on another phone, and shows it', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    changeOnServer('bill', { title: 'Car loan', amount: 900 });
    await remove();
    expect(rows).toHaveLength(1);
    expect(fx.back).not.toHaveBeenCalled();
    expect(field('Name').props.value).toBe('Car loan');
    expect(dialogs()).toHaveLength(2);
    await remove();
    expect(rows).toEqual([]);
  });

  it('is not followed by an older read that started while it was running', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    const [answer, old] = [gate(), gate()];
    plan('delete', { arrives: answer.opened });
    plan('read one', { answers: old.opened });
    await remove();
    await leaveAndReturn();
    changeOnServer('bill', { title: 'Car loan' });
    await answer.release();
    expect(field('Name').props.value).toBe('Car loan');
    await old.release();
    expect(field('Name').props.value).toBe('Car loan');
  });

  it('stays on the page when it failed', async () => {
    rows = [bill()];
    plan('delete', { fails: 'offline' });
    await openForm({ id: 'bill' });
    await remove();
    expect(rows).toHaveLength(1);
    expect(fx.back).not.toHaveBeenCalled();
    expect(dialogs()).toHaveLength(2);
  });
});

describe('the reminder list', () => {
  it('ends on the last choice when the switch is tapped quickly', async () => {
    rows = [bill()];
    const first = gate();
    plan('edit', { arrives: first.opened });
    await openList();
    await flip('Rent', false);
    await flip('Rent', true);
    expect(sent('edit')).toHaveLength(1);
    await first.release();
    expect(sent('edit')).toEqual([{ enabled: false }, { enabled: true }]);
    expect(stored().enabled).toBe(true);
    expect(switchOf('Rent')!.props.value).toBe(true);
    expect(dialogs()).toEqual([]);
  });

  it('shows what the server kept when only the answer was lost', async () => {
    rows = [bill()];
    plan('edit', { fails: 'lost reply' });
    await openList();
    await flip('Rent', false);
    expect(stored().enabled).toBe(false);
    expect(switchOf('Rent')!.props.value).toBe(false);
    expect(dialogs()).toEqual([]);
  });

  it('goes back to the saved choice and says so while offline', async () => {
    rows = [bill()];
    plan('edit', { fails: 'offline' });
    plan('read one', { fails: 'offline' });
    await openList();
    await flip('Rent', false);
    expect(switchOf('Rent')!.props.value).toBe(true);
    expect(dialogs()).toHaveLength(1);
  });

  it('takes away a reminder that was deleted elsewhere instead of pretending', async () => {
    rows = [bill(), bill({ id: 'phone', title: 'Phone' })];
    await openList();
    rows = rows.filter((row) => row.id !== 'bill');
    await flip('Rent', false);
    expect(switchOf('Rent')).toBeUndefined();
    expect(switchOf('Phone')).toBeDefined();
    expect(dialogs()).toHaveLength(1);
  });

  it('is not changed back by an older read of the list', async () => {
    rows = [bill()];
    await openList();
    const slow = gate();
    plan('read list', { answers: slow.opened });
    await act(async () => { all('ScrollView')[0].props.refreshControl.props.onRefresh(); });
    await flip('Rent', false);
    await slow.release();
    expect(stored().enabled).toBe(false);
    expect(switchOf('Rent')!.props.value).toBe(false);
  });

  it('is not changed back by the late answer of a switch', async () => {
    rows = [bill()];
    await openList();
    const answer = gate();
    plan('edit', { answers: answer.opened });
    await flip('Rent', false);
    changeOnServer('bill', { title: 'Latest', enabled: true });
    await leaveAndReturn();
    expect(switchOf('Latest')).toBeDefined();
    await answer.release();
    expect(switchOf('Latest')!.props.value).toBe(true);
  });

  it('keeps the newer list when the switch answer is old and the list cannot be read again', async () => {
    rows = [bill()];
    await openList();
    const answer = gate();
    plan('edit', { answers: answer.opened });
    await flip('Rent', false);
    changeOnServer('bill', { title: 'Latest', enabled: true });
    await leaveAndReturn();
    plan('read list', { fails: 'offline' });
    await answer.release();
    expect(switchOf('Latest')!.props.value).toBe(true);
    expect(switchOf('Rent')).toBeUndefined();
  });

  it('shows a switch that was saved after the list was read again', async () => {
    rows = [bill()];
    await openList();
    changeOnServer('bill', { title: 'Flat' });
    const second = gate();
    plan('edit', {}, { arrives: second.opened });
    await flip('Rent', false);
    await leaveAndReturn();
    expect(switchOf('Flat')).toBeDefined();
    await second.release();
    expect(stored().enabled).toBe(false);
    expect(switchOf('Flat')!.props.value).toBe(false);
  });

  it('says and sends nothing more for an account that has left', async () => {
    rows = [bill({ title: 'Private rent' }), bill({ id: 'bens', user_id: 'ben', title: 'Gym' })];
    await openList();
    const answer = gate();
    plan('edit', { answers: answer.opened });
    await flip('Private rent', false);
    await flip('Private rent', true);
    fx.session = { user: { id: 'ben' } };
    await act(async () => { screen.update(<RemindersListScreen />); });
    await settleScreen();
    rows = rows.filter((row) => row.id !== 'bill');
    await answer.release();
    expect(sent('edit')).toHaveLength(1);
    expect(dialogs()).toEqual([]);
    expect(switchOf('Gym')).toBeDefined();
  });

  it('opens nothing for the next account from a dialog of the last one', async () => {
    rows = [bill({ enabled: false, due_at: '2027-02-09T01:00:00+00:00' })];
    await openList();
    await flip('Rent', true);
    fx.session = { user: { id: 'ben' } };
    await act(async () => { screen.update(<RemindersListScreen />); });
    await settleScreen();
    await answerDialog('Change date');
    expect(fx.push).not.toHaveBeenCalled();
  });

  it('lets Back wait only while a second tap still has to be sent', async () => {
    rows = [bill()];
    await openList();
    const first = gate();
    plan('edit', { arrives: first.opened });
    await flip('Rent', false);
    expect(fx.hardwareBack.some((listener) => listener())).toBe(false);
    await flip('Rent', true);
    await tap('Go back');
    expect(fx.hardwareBack.some((listener) => listener())).toBe(true);
    expect(fx.back).not.toHaveBeenCalled();
    await first.release();
    await tap('Go back');
    expect(stored().enabled).toBe(true);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('does not turn on a reminder that was sent since the list was read', async () => {
    rows = [bill({ enabled: false, recurrence: 'none', recurrence_anchor_day: 28 })];
    await openList();
    changeOnServer('bill', { due_at: '2027-02-12T01:00:00+00:00', last_triggered_at: '2027-02-09T01:00:00+00:00' });
    await flip('Rent', true);
    expect(stored().enabled).toBe(false);
    expect(switchOf('Rent')!.props.value).toBe(false);
    expect(sections()).toEqual({ Finished: ['Rent'] });
    expect(dialogs()).toHaveLength(1);
  });

  it('shows a schedule that was changed elsewhere before it switches', async () => {
    rows = [bill()];
    await openList();
    changeOnServer('bill', { due_at: '2027-03-15T01:00:00+00:00' });
    await flip('Rent', false);
    expect(stored().enabled).toBe(true);
    expect(dialogs()[0]).toContain('15 Mar');
    await flip('Rent', false);
    expect(stored().enabled).toBe(false);
  });

  it('switches a reminder that was only renamed elsewhere', async () => {
    rows = [bill()];
    await openList();
    changeOnServer('bill', { title: 'Flat' });
    await flip('Rent', false);
    expect(stored()).toMatchObject({ title: 'Flat', enabled: false });
    expect(switchOf('Flat')!.props.value).toBe(false);
    expect(dialogs()).toEqual([]);
  });

  it('asks for a new date before an overdue repeating reminder is turned on', async () => {
    rows = [bill({ enabled: false, recurrence: 'weekly', due_at: '2027-01-01T01:00:00Z', recurrence_anchor_day: 1 })];
    await openList();
    await flip('Rent', true);
    expect(sent('edit')).toEqual([]);
    expect(dialogs()[0]).toContain('Choose a new date');
  });

  it('offers to notify on the due date when only the early reminder is too late', async () => {
    rows = [bill({ enabled: false, due_at: '2027-02-12T01:00:00+00:00', recurrence_anchor_day: 12 })];
    await openList();
    await flip('Rent', true);
    expect(sent('edit')).toEqual([]);
    await answerDialog('Cancel');
    expect(stored().enabled).toBe(false);
    await flip('Rent', true);
    await answerDialog('Notify on due date');
    expect(stored()).toMatchObject({ enabled: true, lead_days: 0, due_at: '2027-02-12T01:00:00+00:00' });
    expect(switchOf('Rent')!.props.value).toBe(true);
  });

  it('keeps paused and finished reminders out of Next up', async () => {
    rows = [
      bill({ id: 'a', title: 'Tomorrow', due_at: '2027-02-11T01:00:00+00:00' }),
      bill({ id: 'b', title: 'Paused', due_at: '2027-02-11T01:00:00+00:00', enabled: false }),
      bill({ id: 'c', title: 'Sent', recurrence: 'none', due_at: '2027-02-09T01:00:00+00:00', enabled: false, last_triggered_at: '2027-02-06T01:00:00+00:00' }),
      bill({ id: 'd', title: 'Planned again', recurrence: 'none', due_at: '2027-03-09T01:00:00+00:00', enabled: false, last_triggered_at: '2027-02-06T01:00:00+00:00' }),
      bill({ id: 'e', title: 'Much later', due_at: '2027-04-09T01:00:00+00:00' }),
    ];
    await openList();
    expect(sections()).toEqual({ 'Next up': ['Tomorrow'], Later: ['Much later'], Paused: ['Paused', 'Planned again'], Finished: ['Sent'] });
    expect(shownText()).toContain('2 upcoming');
  });

  it('moves a reminder to Paused only once that is saved', async () => {
    rows = [bill({ due_at: '2027-02-11T01:00:00+00:00' })];
    const answer = gate();
    plan('edit', { answers: answer.opened });
    await openList();
    await flip('Rent', false);
    expect(switchOf('Rent')!.props.value).toBe(false);
    expect(sections()).toEqual({ 'Next up': ['Rent'] });
    await answer.release();
    expect(sections()).toEqual({ Paused: ['Rent'] });
  });

  it('asks for a new date instead of switching on a finished reminder', async () => {
    rows = [bill({ recurrence: 'none', due_at: '2027-02-09T01:00:00+00:00', enabled: false, last_triggered_at: '2027-02-06T01:00:00+00:00' })];
    await openList();
    await flip('Rent', true);
    expect(sent('edit')).toEqual([]);
    expect(switchOf('Rent')!.props.value).toBe(false);
    expect(dialogs()).toHaveLength(1);
    await answerDialog('Change date');
    expect(fx.push).toHaveBeenCalledWith({ pathname: '/alerts/reminders/manage', params: { id: 'bill', turnOn: '1' } });
  });

  it('shows only the reminders of the account that is signed in', async () => {
    rows = [bill(), bill({ id: 'bens', user_id: 'ben', title: 'Gym' })];
    const slow = gate();
    plan('read list', { answers: slow.opened });
    await openList();
    await slow.release();
    expect(shownText()).toContain('1 upcoming');
    const bens = gate();
    plan('read list', { answers: bens.opened });
    fx.session = { user: { id: 'ben' } };
    await act(async () => { screen.update(<RemindersListScreen />); });
    await settleScreen();
    expect(shownText()).toContain('0 upcoming');
    await bens.release();
    expect(switchOf('Rent')).toBeUndefined();
    expect(switchOf('Gym')).toBeDefined();
  });
});

describe('dialogs and the account that is signed in', () => {
  // As in src/app/_layout.tsx, where the dialog sits above the account check.
  const app = (child: React.ReactNode) => <AppDialogProvider>{child}</AppDialogProvider>;
  const visible = () => all('Modal').filter((node) => node.props.visible).map(textOf).join(' ');
  const notice = () => act(async () => { void appDialog.open('Signed out on this phone', 'Other devices may still be signed in.'); });

  async function openConflict() {
    rows = [bill()];
    fx.params = { id: 'bill' };
    await open(app(<ReminderFormScreen />));
    await enter('Name', 'My correction');
    changeOnServer('bill', { title: 'Private medical bill', amount: 625 });
    await tap('Save changes');
    expect(visible()).toContain('Private medical bill');
    expect(visible()).toContain('625');
  }

  it('takes an open one away with its screen', async () => {
    await openConflict();
    fx.session = null;
    await act(async () => { screen.update(app('Sign in')); });
    expect(visible()).toBe('');
  });

  it('leaves it to its owner', async () => {
    await openConflict();
    await tap('OK');
    expect(visible()).toBe('');
    expect(field('Name').props.value).toBe('My correction');
  });

  it('takes waiting ones away too, and keeps every other notice', async () => {
    rows = [bill(), bill({ id: 'second', title: 'Private dental bill' })];
    await open(app(<RemindersListScreen />));
    rows = [];
    await flip('Rent', false);
    await notice();
    await flip('Private dental bill', false);
    expect(visible()).toContain('Rent');
    const staleTap = button('OK')!.props.onPress;
    await switchAccount('ben', app(<RemindersListScreen />));
    expect(visible()).toContain('Signed out on this phone');
    // A tap that was already on its way to the old dialog does not answer the notice.
    await act(async () => { staleTap(); });
    expect(visible()).toContain('Signed out on this phone');
    await tap('OK');
    expect(visible()).toBe('');
  });

  it('answers a dialog that is taken away once, with no, and opens none afterwards', async () => {
    await open(app(null));
    const owner = new AbortController();
    const pressed = vi.fn();
    const answers = [appDialog.open('One', '', [{ text: 'OK', onPress: pressed }], { signal: owner.signal }), appDialog.open('Two', '', [{ text: 'OK', onPress: pressed }], { signal: owner.signal })];
    await settleScreen();
    expect(visible()).toContain('One');
    await act(async () => { owner.abort(); });
    expect(await Promise.all([...answers, appDialog.open('Three', '', undefined, { signal: owner.signal })])).toEqual([false, false, false]);
    expect(visible()).toBe('');
    expect(pressed).not.toHaveBeenCalled();
  });
});

describe('right before a request leaves the phone', () => {
  const later = () => vi.setSystemTime(new Date('2027-02-10T04:01:01Z'));

  it.each([
    ['its early reminder', { due_at: '2027-02-13T04:01:00Z', lead_days: 3 }, 'Reminder time has passed'],
    ['its due time', { due_at: '2027-02-10T04:01:00Z', lead_days: 0 }, 'Choose a new date'],
  ])('does not turn on a renamed reminder when %s passes meanwhile', async (_, timing, title) => {
    rows = [bill({ enabled: false, ...timing })];
    await openList();
    changeOnServer('bill', { title: 'House rent' });
    const read = gate();
    plan('read one', { answers: read.opened });
    await flip('Rent', true);
    later();
    await read.release();
    expect(stored().enabled).toBe(false);
    expect(sent('edit')).toHaveLength(1);
    expect(fx.dialog.mock.calls.at(-1)?.[0]).toBe(title);
  });

  it('turns a renamed reminder off at any time, and on while there is time', async () => {
    rows = [bill({ due_at: '2027-02-10T04:01:00Z', lead_days: 0 })];
    await openList();
    changeOnServer('bill', { title: 'House rent' });
    later();
    await flip('Rent', false);
    expect(stored()).toMatchObject({ title: 'House rent', enabled: false });
    await close();
    rows = [bill({ enabled: false })];
    await openList();
    changeOnServer('bill', { title: 'House rent' });
    await flip('Rent', true);
    expect(stored()).toMatchObject({ title: 'House rent', enabled: true });
    expect(dialogs()).toEqual([]);
  });

  it.each([1, 2])('adds nothing for an account that left during storage write %i', async (write) => {
    await openForm();
    await fillNew('Only for Ana');
    const slow = gate();
    fx.slowStorage = [...Array.from({ length: write - 1 }, () => Promise.resolve()), slow.opened];
    await tap('Create reminder');
    await switchAccount('ben', <ReminderFormScreen />);
    await slow.release();
    expect(sent('add')).toEqual([]);
    expect(field('Name').props.value).toBe('');
    // Nothing left the phone, so nothing is remembered either.
    expect(fx.phone.size).toBe(0);
  });

  it('asks when the early reminder passes during the last storage write', async () => {
    await openForm();
    await fillNew('Water');
    await enter('Date', '2027-02-13');
    await enter('Time', '12:01');
    const slow = gate();
    fx.slowStorage = [Promise.resolve(), slow.opened];
    await tap('Create reminder');
    later();
    await slow.release();
    expect(sent('add')).toEqual([]);
    expect(fx.dialog.mock.calls.at(-1)?.[0]).toBe('Reminder time has passed');
    expect(fx.phone.size).toBe(0);
    await answerDialog('Notify on due date');
    expect(rows).toHaveLength(1);
    expect(rows[0].lead_days).toBe(0);
  });

  it('deletes nothing for an account that left while the delete was noted down', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    const slow = gate();
    fx.slowStorage = [slow.opened];
    await tap('Delete reminder');
    await answerDialog('Delete');
    await switchAccount('ben', <ReminderFormScreen />);
    await slow.release();
    expect(sent('delete')).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(fx.phone.size).toBe(0);
  });

  it('corrects nothing for an account that left while the correction was noted down', async () => {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew('Fiber');
    await tap('Create reminder');
    await enter('Name', 'Fiber plus');
    const slow = gate();
    fx.slowStorage = [Promise.resolve(), slow.opened];
    await tap('Create reminder');
    await switchAccount('ben', <ReminderFormScreen />);
    await slow.release();
    expect(sent('edit')).toEqual([]);
    expect(rows.map((row) => row.title)).toEqual(['Fiber']);
    // The first try did leave, so its ID stays protected.
    expect(JSON.parse(fx.phone.get('fincoach:unanswered-reminders:ana')!)[0]).toMatchObject({ id: rows[0].id, found: true });
    expect(fx.phone.has('fincoach:unanswered-reminder-edits:ana')).toBe(false);
  });
});

describe('a correction of an uncertain new reminder that may still arrive', () => {
  async function correctWithoutAnswer(arrives: Promise<void>) {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' }, {}, { fails: 'offline' });
    await openForm();
    await fillNew('Fiber');
    await tap('Create reminder');
    plan('edit', { fails: 'timeout', arrives });
    await enter('Name', 'Fiber plus');
    await tap('Create reminder');
    expect(sent('edit')).toEqual([{ title: 'Fiber plus' }]);
    expect(fx.back).not.toHaveBeenCalled();
  }

  it('comes too late once it was undone', async () => {
    const late = gate();
    await correctWithoutAnswer(late.opened);
    await enter('Name', 'Fiber');
    await tap('Create reminder');
    expect(fx.back).toHaveBeenCalledTimes(1);
    await late.release();
    expect(rows.map((row) => row.title)).toEqual(['Fiber']);
  });

  it('is undone when it arrives first', async () => {
    const late = gate();
    await correctWithoutAnswer(late.opened);
    await late.release();
    expect(rows.map((row) => row.title)).toEqual(['Fiber plus']);
    await enter('Name', 'Fiber');
    await tap('Create reminder');
    expect(rows.map((row) => row.title)).toEqual(['Fiber']);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('is still told apart from what another phone wrote', async () => {
    await correctWithoutAnswer(new Promise(() => {}));
    changeOnServer(rows[0].id, { title: 'Broadband' });
    await enter('Name', 'Fiber');
    await tap('Create reminder');
    expect(rows.map((row) => row.title)).toEqual(['Broadband']);
    expect(dialogs().at(-1)).toContain('“Broadband”');
    expect(field('Name').props.value).toBe('Fiber');
  });

  it('is remembered when the page goes on with a newer reminder that it can still change', async () => {
    const late = gate();
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' }, {}, { fails: 'offline' });
    await openForm();
    await fillNew('Fiber');
    await tap('Create reminder');
    changeOnServer(rows[0].id, { amount: 90 });
    plan('edit', { fails: 'timeout', arrives: late.opened });
    await enter('Name', 'Fiber plus');
    await tap('Create reminder');
    // Another amount clashes with the newer one, so the page shows that version first.
    await tap('More options');
    await enter('Amount', '80');
    await enter('Name', 'Fiber');
    await tap('Create reminder');
    expect(dialogs().at(-1)).toContain('RM 90.00');
    await enter('Amount', '90');
    await tap('Save changes');
    await late.release();
    expect(rows.map(({ title, amount }) => [title, amount])).toEqual([['Fiber', 90]]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });
});

describe('answers that never came', () => {
  it('are not called failures, because the request may still arrive', async () => {
    const never = new Promise(() => {});
    rows = [bill()];
    await openList();
    plan('edit', { fails: 'timeout', arrives: never });
    await flip('Rent', false);
    await close();
    await openForm({ id: 'bill' });
    plan('edit', { fails: 'timeout', arrives: never });
    await enter('Name', 'House rent');
    await tap('Save changes');
    plan('delete', { fails: 'timeout', arrives: never });
    await tap('Delete reminder');
    await answerDialog('Delete');
    await close();
    await openForm();
    plan('add', { fails: 'timeout', arrives: never });
    await fillNew();
    await tap('Create reminder');
    const titles = fx.dialog.mock.calls.map(([title]) => title).filter((title) => title !== 'Delete reminder?');
    expect(titles).toEqual(Array(4).fill('Could not confirm the change'));
  });

  it('are told apart from a refusal', async () => {
    rows = [bill()];
    await openList();
    plan('edit', { fails: 'refused' });
    await flip('Rent', false);
    expect(dialogs()).toEqual(['Could not update reminder Your change was not saved. Check your connection and try again.']);
  });

  it('let a second tap win over the request that is still on its way', async () => {
    rows = [bill()];
    await openList();
    const late = gate();
    plan('edit', { fails: 'timeout', arrives: late.opened });
    await flip('Rent', false);
    // The switch shows On again. Pausing and resuming once more makes the old request too old.
    await flip('Rent', false);
    await flip('Rent', true);
    await late.release();
    expect(stored().enabled).toBe(true);
    expect(switchOf('Rent')!.props.value).toBe(true);
  });
});

describe('a list that was left and opened again', () => {
  it('shows a switch that was saved after it was read', async () => {
    rows = [bill()];
    const late = gate();
    await openList();
    plan('edit', { arrives: late.opened });
    await flip('Rent', false);
    await tap('Go back');
    await close();
    await openList();
    expect(switchOf('Rent')!.props.value).toBe(true);
    await late.release();
    expect(stored().enabled).toBe(false);
    expect(switchOf('Rent')!.props.value).toBe(false);
    expect(sections()).toEqual({ Paused: ['Rent'] });
    expect(dialogs()).toEqual([]);
  });

  it('is not read again for a save of another account', async () => {
    rows = [bill(), bill({ id: 'bens', user_id: 'ben', title: 'Gym' })];
    const [flipped, added] = [gate(), gate()];
    await openList();
    plan('edit', { arrives: flipped.opened });
    await flip('Rent', false);
    await close();
    await openForm();
    plan('add', { arrives: added.opened });
    await fillNew();
    await tap('Create reminder');
    await close();
    fx.session = { user: { id: 'ben' } };
    await openList();
    const reads = sent('read list').length;
    await flipped.release();
    await added.release();
    expect(rows).toHaveLength(3);
    expect(sent('read list')).toHaveLength(reads);
    expect(switchOf('Rent')).toBeUndefined();
    expect(dialogs()).toEqual([]);
  });
});

describe('a schedule that two phones changed', () => {
  const shownDue = () => [field('Date').props.value, field('Time').props.value];

  it('keeps the newer date and its month-end day when only the time was typed', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    await enter('Time', '10:00');
    changeOnServer('bill', { due_at: '2027-03-31T01:00:00Z' });
    await tap('Save changes');
    expect(fx.back).not.toHaveBeenCalled();
    expect(shownDue()).toEqual(['2027-03-31', '10:00']);
    expect(shownText()).toContain('Next reminder · 28 Mar, 10:00 AM (Malaysia time)');
    await tap('Save changes');
    expect(stored()).toMatchObject({ due_at: '2027-03-31T02:00:00.000Z', recurrence_anchor_day: 31 });
  });

  it('keeps the newer time when only the date was typed', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    await enter('Date', '2027-03-15');
    changeOnServer('bill', { due_at: '2027-02-28T03:00:00Z' });
    await tap('Save changes');
    expect(shownDue()).toEqual(['2027-03-15', '11:00']);
    await tap('Save changes');
    expect(stored()).toMatchObject({ due_at: '2027-03-15T03:00:00.000Z', recurrence_anchor_day: 15 });
  });

  it('keeps both when both were typed', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    await enter('Date', '2027-03-20');
    await enter('Time', '10:00');
    changeOnServer('bill', { due_at: '2027-03-31T03:00:00Z' });
    await tap('Save changes');
    expect(shownDue()).toEqual(['2027-03-20', '10:00']);
    await tap('Save changes');
    expect(stored()).toMatchObject({ due_at: '2027-03-20T02:00:00.000Z', recurrence_anchor_day: 20 });
  });

  it('keeps a time that was changed back after an unanswered save', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    plan('edit', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await enter('Time', '10:00');
    await tap('Save changes');
    changeOnServer('bill', { due_at: '2027-03-31T04:00:00Z' });
    await enter('Time', '09:00');
    await tap('Save changes');
    expect(shownDue()).toEqual(['2027-03-31', '09:00']);
  });

  it('compares with the first try when a new reminder turns out to be saved', async () => {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew();
    await tap('Create reminder');
    changeOnServer(rows[0].id, { due_at: '2027-02-25T01:00:00Z', recurrence_anchor_day: 25 });
    await enter('Time', '10:00');
    await tap('Create reminder');
    expect(shownDue()).toEqual(['2027-02-25', '10:00']);
    await tap('Save changes');
    expect(rows[0]).toMatchObject({ due_at: '2027-02-25T02:00:00.000Z', recurrence_anchor_day: 25 });
  });

  it('names the saved repeat and early days next to the typed ones', async () => {
    rows = [bill({ recurrence_anchor_day: 28 })];
    await openForm({ id: 'bill' });
    await tap('Weekly');
    await tap('Increase early reminder days');
    changeOnServer('bill', { recurrence: 'yearly', lead_days: 7 });
    await tap('Save changes');
    expect(stored()).toMatchObject({ recurrence: 'yearly', lead_days: 7 });
    expect(shownText()).toContain('4 days');
    expect(dialogs().at(-1)).toContain('Due: 28 Feb · 9:00 AM, Yearly\nReminder: 7 days early, turned on');
    changeOnServer('bill', { recurrence: 'none', lead_days: 0, enabled: false });
    await tap('Save changes');
    expect(dialogs().at(-1)).toContain('Due: 28 Feb · 9:00 AM, Once\nReminder: On the due date, turned off');
  });
});

describe('taps on a reminder card', () => {
  const edit = { pathname: '/alerts/reminders/manage', params: { id: 'bill' } };
  const icon = (name: string) => all('Icon').find((node) => node.props.name === name)!;
  async function touch(node: ReactTestInstance) {
    await act(async () => { pressablesAround(node).forEach((area) => area.props.onPress()); });
    await settleScreen();
  }

  it('on the switch only switch, in both directions', async () => {
    rows = [bill()];
    await openList();
    expect(pressablesAround(switchOf('Rent')!)).toEqual([]);
    await flip('Rent', false);
    expect(stored().enabled).toBe(false);
    await flip('Rent', true);
    expect(stored().enabled).toBe(true);
    expect(fx.push).not.toHaveBeenCalled();
  });

  it.each([
    ['a new date', { due_at: '2027-01-05T01:00:00+00:00' }, 'Choose a new date', 'Change date'],
    ['another time', { due_at: '2027-02-12T01:00:00+00:00' }, 'Reminder time has passed', 'Change timing'],
  ])('on a switch that needs %s open Edit only when the user chooses that', async (_, timing, title, choice) => {
    rows = [bill({ enabled: false, ...timing })];
    await openList();
    await flip('Rent', true);
    expect(fx.dialog.mock.calls.at(-1)?.[0]).toBe(title);
    await answerDialog('Cancel');
    expect(fx.push).not.toHaveBeenCalled();
    await flip('Rent', true);
    await answerDialog(choice);
    expect(fx.push.mock.calls).toEqual([[{ ...edit, params: { id: 'bill', turnOn: '1' } }]]);
    expect(stored().enabled).toBe(false);
  });

  it('on the name, the picture or the arrow open Edit once and leave the switch alone', async () => {
    rows = [bill()];
    await openList();
    for (const part of [all('Text').find((node) => textOf(node) === 'Rent')!, icon('schedule'), icon('chevron-right')]) {
      fx.push.mockClear();
      await touch(part);
      expect(fx.push.mock.calls).toEqual([[edit]]);
    }
    expect(sent('edit')).toEqual([]);
    expect(stored().enabled).toBe(true);
  });

  it('are named once for a screen reader: one Edit and one switch', async () => {
    rows = [bill()];
    await openList();
    const named = all('Pressable').filter((node) => node.props.accessibilityLabel === 'Edit Rent');
    expect(named).toHaveLength(1);
    expect(named[0].props.accessibilityRole).toBe('button');
    expect(switchOf('Rent')!.props.accessibilityLabel).toBe('Disable Rent');
    // The arrow does the same as Edit, so it is only for fingers.
    expect(pressablesAround(icon('chevron-right'))[0].props).toMatchObject({ 'aria-hidden': true, accessible: false, tabIndex: -1 });
  });
});

describe('requests that may still arrive after the page was left', () => {
  /** "Fiber" is stored. Its correction to "Fiber plus" got no answer and is still on its way. */
  async function leaveWithCorrection() {
    const late = gate();
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' }, {}, { fails: 'offline' });
    await openForm();
    await fillNew('Fiber');
    await tap('Create reminder');
    plan('edit', { fails: 'timeout', arrives: late.opened });
    await enter('Name', 'Fiber plus');
    await tap('Create reminder');
    await close();
    fx.back.mockClear(); fx.dialog.mockClear();
    return late;
  }
  const seeList = async () => { await openList(); await close(); };
  async function add(name: string) { await openForm(); await fillNew(name); await tap('Create reminder'); }
  const names = () => rows.map((row) => row.title);

  it('keep one reminder when the list showed it without its correction', async () => {
    const late = await leaveWithCorrection();
    await seeList();
    await add('Fiber plus');
    await late.release();
    expect(names()).toEqual(['Fiber plus']);
    expect(sent('add')).toHaveLength(1);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('keep one reminder when the correction could not even be sent', async () => {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' }, { fails: 'offline' });
    await add('Fiber');
    await enter('Name', 'Fiber plus');
    await tap('Create reminder');
    await close();
    await seeList();
    await add('Fiber plus');
    expect(names()).toEqual(['Fiber plus']);
  });

  it('keep one reminder when it was saved while another page was open and the app then closed', async () => {
    const answer = gate();
    plan('add', { answers: answer.opened });
    await add('Fiber');
    await act(async () => { fx.coverScreen(); });
    await answer.release();
    await close();
    await add('Fiber');
    expect(names()).toEqual(['Fiber']);
  });

  it('let the user add a second one once the list has shown the correction', async () => {
    const late = await leaveWithCorrection();
    await late.release();
    await seeList();
    await add('Fiber plus');
    expect(names()).toEqual(['Fiber plus', 'Fiber plus']);
  });

  it('ask first when another phone changed the same thing meanwhile', async () => {
    await leaveWithCorrection();
    changeOnServer(rows[0].id, { title: 'Broadband' });
    await seeList();
    await add('Fiber plus');
    expect(names()).toEqual(['Broadband']);
    expect(dialogs().at(-1)).toContain('“Broadband”');
    expect(field('Name').props.value).toBe('Fiber plus');
  });

  it('cannot change what the user then saves on the Edit page, even without a change', async () => {
    const late = await leaveWithCorrection();
    await seeList();
    await openForm({ id: rows[0].id });
    await tap('Save changes');
    await late.release();
    expect(names()).toEqual(['Fiber']);
    expect(fx.back).toHaveBeenCalledTimes(1);
    await close();
    // Settled by the user, so the same name now means another reminder.
    await add('Fiber plus');
    expect(names()).toEqual(['Fiber', 'Fiber plus']);
  });

  it.each([
    ['an edit', async () => { await enter('Name', 'House rent'); await tap('Save changes'); }],
    ['a delete', async () => { await tap('Delete reminder'); await answerDialog('Delete'); }],
  ])('cannot undo a later save of the same page: %s', async (_, act) => {
    rows = [bill()];
    const late = gate();
    plan('edit', { fails: 'timeout', arrives: late.opened });
    plan('delete', { fails: 'timeout', arrives: late.opened });
    await openForm({ id: 'bill' });
    await act();
    expect(dialogs().at(-1)).toContain('Could not confirm');
    await close();
    rules = {};
    await openForm({ id: 'bill' });
    expect(field('Name').props.value).toBe('Rent');
    await tap('Save changes');
    await late.release();
    expect(names()).toEqual(['Rent']);
  });

  it('cannot switch off a reminder that was saved as switched on afterwards', async () => {
    rows = [bill()];
    const late = gate();
    await openList();
    plan('edit', { fails: 'timeout', arrives: late.opened });
    await flip('Rent', false);
    await close();
    await openForm({ id: 'bill' });
    expect(all('Switch')[0].props.value).toBe(true);
    await tap('Save changes');
    await late.release();
    expect(stored().enabled).toBe(true);
  });

  it('are forgotten when they can no longer arrive', async () => {
    rows = [bill()];
    await openForm({ id: 'bill' });
    plan('edit', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await enter('Name', 'House rent');
    await tap('Save changes');
    await close();
    expect(fx.phone.size).toBe(1);
    await seeList();
    expect(fx.phone.size).toBe(0);
    log = [];
    await openForm({ id: 'bill' });
    await tap('Save changes');
    expect(sent('edit')).toEqual([]);
  });
});

describe('a reminder that was deleted on another phone', () => {
  async function storeWithoutAnswer(name = 'Fiber') {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await openForm();
    await fillNew(name);
    await tap('Create reminder');
    expect(rows).toHaveLength(1);
  }
  const add = async (name: string) => { await openForm(); await fillNew(name); await tap('Create reminder'); };

  it.each(['timeout', 'refused'] as const)('does not come back with a correction after a %s', async (fails) => {
    await storeWithoutAnswer();
    plan('edit', fails === 'timeout' ? { fails, arrives: new Promise(() => {}) } : { fails });
    await enter('Name', 'Fiber plus');
    await tap('Create reminder');
    expect(rows.map((row) => row.title)).toEqual(['Fiber']);
    rows = [];
    await tap('Create reminder');
    expect(rows).toEqual([]);
    expect(sent('add')).toHaveLength(1);
    expect(fx.back).not.toHaveBeenCalled();
    expect(shownText()).toContain('no longer exists');
    // The user has read that. Adding it once more is a new reminder.
    await close();
    await add('Fiber plus');
    expect(rows.map((row) => row.title)).toEqual(['Fiber plus']);
  });

  it('is not taken for deleted while it cannot be read', async () => {
    await storeWithoutAnswer();
    plan('edit', { fails: 'refused' });
    await enter('Name', 'Fiber plus');
    await tap('Create reminder');
    plan('read one', { fails: 'offline' });
    await tap('Create reminder');
    expect(dialogs().at(-1)).toContain('Could not confirm');
    await tap('Create reminder');
    expect(rows.map((row) => row.title)).toEqual(['Fiber plus']);
  });

  it('is told apart from a first try that never arrived', async () => {
    plan('add', { fails: 'offline' });
    plan('read one', { fails: 'offline' });
    await add('Fiber');
    await tap('Create reminder');
    expect(rows).toHaveLength(1);
    expect(sent('add').map((row) => row?.id)).toEqual([rows[0].id, rows[0].id]);
  });

  it('does not come back when it had been saved after the page was left', async () => {
    const late = gate();
    plan('add', { answers: late.opened });
    await add('Fiber');
    await close();
    await late.release();
    rows = [];
    await add('Fiber');
    expect(rows).toEqual([]);
    expect(shownText()).toContain('no longer exists');
  });

  it('does not come back when only the list had shown that it was stored', async () => {
    await storeWithoutAnswer();
    plan('read one', { fails: 'offline' });
    await enter('Name', 'Fiber plus');
    await tap('Create reminder');
    await close();
    await openList();
    await close();
    rows = [];
    await add('Fiber plus');
    expect(rows).toEqual([]);
    expect(shownText()).toContain('no longer exists');
  });

  it('can be added again once the list has shown that it is gone', async () => {
    await storeWithoutAnswer();
    plan('edit', { fails: 'refused' });
    await enter('Name', 'Fiber plus');
    await tap('Create reminder');
    await close();
    rows = [];
    await openList();
    await close();
    await add('Fiber plus');
    expect(rows.map((row) => row.title)).toEqual(['Fiber plus']);
  });
});

describe('two taps on a switch without any answer', () => {
  it.each([[true, false], [false, true]])('do not count as settled when it says %s again', async (before, between) => {
    rows = [bill({ enabled: before })];
    const [late, read] = [gate(), gate()];
    await openList();
    plan('edit', { fails: 'timeout', arrives: late.opened }, { fails: 'offline' });
    plan('read one', { answers: read.opened });
    await flip('Rent', between);
    await flip('Rent', before);
    await read.release();
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]).toContain('Could not confirm the change');
    // The first tap does arrive. The message told the user to look again.
    await late.release();
    expect(stored().enabled).toBe(between);
    await act(async () => { all('ScrollView')[0].props.refreshControl.props.onRefresh(); });
    await settleScreen();
    expect(switchOf('Rent')!.props.value).toBe(between);
  });

  it('are settled by a second one that was saved', async () => {
    rows = [bill()];
    const [late, read] = [gate(), gate()];
    await openList();
    plan('edit', { fails: 'timeout', arrives: late.opened });
    plan('read one', { answers: read.opened });
    await flip('Rent', false);
    await flip('Rent', true);
    await read.release();
    await late.release();
    expect(stored().enabled).toBe(true);
    expect(switchOf('Rent')!.props.value).toBe(true);
    expect(dialogs()).toEqual([]);
  });
});

describe('below the account access page', () => {
  // As in src/app/_layout.tsx.
  const app = (child: React.ReactNode) => <AppDialogProvider><AccountAccessGate>{child}</AccountAccessGate></AppDialogProvider>;
  const visible = () => all('Modal').filter((node) => node.props.visible).map(textOf).join(' ');
  async function checkAccess(answer: string) {
    fx.access = answer;
    await act(async () => { fx.resume(); });
    await settleScreen();
    expect(shownText().includes('Account access unavailable')).toBe(answer === 'unavailable');
  }
  async function openConflict() {
    rows = [bill()];
    fx.params = { id: 'bill' };
    await open(app(<ReminderFormScreen />));
    await enter('Name', 'My correction');
    changeOnServer('bill', { title: 'Private medical bill', amount: 625 });
    await tap('Save changes');
  }

  it('no message about a bill can be read, and the change is asked about again afterwards', async () => {
    await openConflict();
    expect(visible()).toContain('Private medical bill');
    await checkAccess('unavailable');
    expect(visible()).toBe('');
    await checkAccess('active');
    expect(visible()).toBe('');
    expect(field('Name').props.value).toBe('My correction');
    // Saving again must not write over a change that the user never read about.
    await tap('Save changes');
    expect(stored().title).toBe('Private medical bill');
    expect(visible()).toContain('Private medical bill');
    await tap('OK');
    await tap('Save changes');
    expect(stored()).toMatchObject({ title: 'My correction', amount: 625 });
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('a question is dropped, so the user has to start the delete again', async () => {
    rows = [bill()];
    fx.params = { id: 'bill' };
    await open(app(<ReminderFormScreen />));
    await enter('Name', 'My draft');
    await tap('Delete reminder');
    const staleTap = button('Delete')!.props.onPress;
    await checkAccess('unavailable');
    expect(visible()).toBe('');
    await act(async () => { staleTap(); });
    await checkAccess('active');
    expect(visible()).toBe('');
    expect(rows).toHaveLength(1);
    expect(field('Name').props.value).toBe('My draft');
    await tap('Delete reminder');
    await tap('Delete');
    expect(rows).toEqual([]);
  });

  it('an answer that comes meanwhile opens nothing, and other notices stay', async () => {
    rows = [bill()];
    fx.params = { id: 'bill' };
    await open(app(<ReminderFormScreen />));
    const answer = gate();
    await enter('Name', 'My correction');
    changeOnServer('bill', { title: 'Private medical bill' });
    plan('edit', { answers: answer.opened });
    await tap('Save changes');
    await checkAccess('unavailable');
    await answer.release();
    expect(visible()).toBe('');
    await act(async () => { void appDialog.open('Signed out on this phone', 'Other devices may still be signed in.'); });
    expect(visible()).toContain('Signed out on this phone');
    await tap('OK');
    await checkAccess('active');
    await tap('Save changes');
    expect(stored().title).toBe('Private medical bill');
    expect(visible()).toContain('Private medical bill');
  });

  it('a new reminder keeps its corrections when the message about it was hidden', async () => {
    plan('add', { fails: 'lost reply' });
    plan('read one', { fails: 'offline' });
    await open(app(<ReminderFormScreen />));
    await fillNew('Fiber');
    await tap('Create reminder');
    await tap('OK');
    changeOnServer(rows[0].id, { title: 'Broadband' });
    await enter('Name', 'Fiber plus');
    await tap('Create reminder');
    await checkAccess('unavailable');
    await checkAccess('active');
    expect(field('Name').props.value).toBe('Fiber plus');
    await tap('Create reminder');
    expect(rows.map((row) => row.title)).toEqual(['Broadband']);
    expect(visible()).toContain('Broadband');
    await tap('OK');
    await tap('Save changes');
    expect(rows.map((row) => row.title)).toEqual(['Fiber plus']);
  });

  it('the list counts as unseen and is read again afterwards', async () => {
    rows = [bill()];
    await open(app(<RemindersListScreen />));
    const reads = sent('read list').length;
    await checkAccess('unavailable');
    changeOnServer('bill', { title: 'Flat' });
    await checkAccess('unavailable');
    expect(sent('read list')).toHaveLength(reads);
    await checkAccess('active');
    expect(switchOf('Flat')).toBeDefined();
  });

  it('a check that succeeds changes nothing, and a suspension closes everything', async () => {
    await openConflict();
    await checkAccess('active');
    expect(visible()).toContain('Private medical bill');
    await checkAccess('suspended');
    expect(visible()).toBe('');
    expect(all('TextInput')).toEqual([]);
  });
});
