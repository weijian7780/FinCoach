import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Kept outside src/app, where every file becomes a screen.
import AlertsScreen from '@/app/alerts/index';
import NotificationSettingsScreen from '@/app/alerts/settings';
import { DEFAULT_NOTIFICATION_PREFERENCES } from '@/lib/alerts';

// The real screens and data functions, against a pretend server that changes the version of the
// settings on every write, as the database does.

type Row = Record<string, unknown>;
type Rule = { arrives?: Promise<unknown>; answers?: Promise<unknown>; fails?: 'offline' | 'lost reply' | 'refused' };

const fx = vi.hoisted(() => ({
  settings: null as Row | null, alerts: [] as Row[],
  rules: {} as Record<string, Rule[]>, log: [] as { does: string; sent?: Row }[], version: 0,
  dialog: vi.fn(), resume: new Set<(state: string) => void>(),
  permission: 'granted' as string | Error,
  slowPermission: undefined as Promise<unknown> | undefined,
}));

vi.mock('@expo/vector-icons', () => ({ MaterialIcons: 'Icon' }));
vi.mock('@expo/ui/community/datetime-picker', () => ({ DateTimePicker: 'TimePicker' }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {} } }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { router: { back: () => {}, push: () => {} }, useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]) };
});
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', Modal: 'Modal', Pressable: 'Pressable', RefreshControl: 'RefreshControl', ScrollView: 'ScrollView', Switch: 'Switch', View: 'View',
  SectionList: ({ renderItem, sections }: { sections: { data: Row[] }[]; renderItem: (row: { item: Row }) => React.ReactNode }) => sections.flatMap(({ data }) => data.map((item) => renderItem({ item }))),
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  AppState: { addEventListener: (_: string, listener: (state: string) => void) => { fx.resume.add(listener); return { remove: () => { fx.resume.delete(listener); } }; } },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/components/notifications/alert-card', () => ({ AlertCard: ({ alert }: { alert: Row }) => String(alert.title) }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text' }));
vi.mock('@/components/ui/app-dialog', () => ({ appDialog: { open: fx.dialog } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ session }) }));
const session = { user: { id: 'ana' } };
vi.mock('@/lib/notification-platform', () => ({
  loadNotificationSdk: async () => ({ getPermissionsAsync: async () => { const status = fx.permission; await fx.slowPermission; if (status instanceof Error) throw status; return { status }; } }),
  openNotificationSettings: async () => {},
}));
vi.mock('@/lib/supabase', () => {
  // The database writes a time with its seconds.
  const asStored = (change: Row) => Object.fromEntries(Object.entries(change).map(([key, value]) => [key, key.endsWith('_time') && String(value).length === 5 ? `${value}:00` : value]));
  // Two writes can fall in the same millisecond, and the database leaves out the zeros at the end.
  const timeOf = (version: number) => {
    const [second, micros] = [Math.floor(version / 1_000_000), version % 1_000_000].map(String);
    return `2026-12-29T03:00:${second.padStart(2, '0')}${`.${micros.padStart(6, '0')}`.replace(/\.?0+$/, '')}+00:00`;
  };
  const write = (change: Row) => { fx.version += 1; fx.settings = Object.assign({}, fx.settings, asStored(change), { updated_at: timeOf(fx.version) }); };
  Object.assign(fx, { write });
  return {
    supabase: {
      channel: () => ({ on: () => ({ subscribe: () => null }) }), removeChannel: () => {},
      from: (name: string) => {
        const filters: [string, unknown][] = [];
        let does = 'read';
        let sent: Row | undefined;
        const matches = () => fx.settings !== null && filters.every(([key, value]) => fx.settings![key] === value);
        const run = async () => {
          fx.log.push({ does, sent });
          const rule = fx.rules[does]?.shift() ?? {};
          await rule.arrives;
          const offline = { data: null, error: { message: 'Network request failed', code: '' } };
          if (rule.fails === 'offline') return offline;
          if (rule.fails === 'refused') return { data: null, error: { message: 'no', code: '42501' } };
          let data: unknown = name === 'alerts' ? fx.alerts : matches() ? { ...fx.settings } : null;
          if (does === 'insert') {
            if (fx.settings) return { data: null, error: { message: 'duplicate key', code: '23505' } };
            write(sent!);
            data = Object.assign({}, fx.settings);
          } else if ((does === 'update' && matches()) || does === 'upsert') {
            write(sent!);
            data = { ...fx.settings };
          }
          await rule.answers;
          return rule.fails === 'lost reply' ? offline : { data, error: null };
        };
        const query: Record<string, unknown> = {
          select: () => query, order: () => query, limit: () => query, is: () => query, single: run, maybeSingle: run,
          eq: (key: string, value: unknown) => { filters.push([key, value]); return query; },
          then: (done: (answer: unknown) => unknown) => run().then(done),
        };
        for (const kind of ['insert', 'update', 'upsert']) query[kind] = (body: Row) => { does = kind; sent = body; return query; };
        return query;
      },
    },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = fx as typeof fx & { write: (change: Row) => void };
let screen: ReactTestRenderer;
const wait = () => act(async () => { for (let turn = 0; turn < 100; turn += 1) await Promise.resolve(); });
async function open(element: React.ReactElement) { await act(async () => { screen = create(element); }); await wait(); }
const all = (type: string) => screen.root.findAll((node) => (node.type as unknown) === type);
const textOf = (node: ReactTestInstance | string): string => (typeof node === 'string' ? node : node.children.map(textOf).join(''));
const text = () => textOf(screen.root);
/** Only what is on the screen: a closed sheet still exists, without its content. */
const sheet = () => all('Modal').find((node) => node.props.visible);
const button = (label: string) => all('Pressable').find((node) => node.props.accessibilityLabel === label || textOf(node) === label)!;
const press = async (label: string) => { await act(async () => { const target = button(label); if (!target.props.disabled) target.props.onPress(); }); await wait(); };
/** The switches of the page: Budget alerts, Savings reminders and Spending check-in. */
const row = (name: 'budget' | 'savings' | 'spending') => all('Switch')[['budget', 'savings', 'spending'].indexOf(name)];
const flip = async (name: 'budget' | 'savings' | 'spending', on: boolean) => { await act(async () => { row(name).props.onValueChange(on); }); await wait(); };
const comeBack = async () => { await act(async () => { fx.resume.forEach((listener) => listener('active')); }); await wait(); };
const plan = (does: string, ...rules: Rule[]) => { fx.rules[does] = rules; };
const writes = () => fx.log.filter((entry) => entry.does !== 'read').map((entry) => entry.sent);
function gate() {
  let release = () => {};
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { opened, release: async () => { release(); await wait(); } };
}

beforeEach(() => {
  Object.assign(fx, { settings: null, alerts: [], rules: {}, log: [], version: 0, permission: 'granted', slowPermission: undefined });
  fx.resume.clear();
  server.write({ user_id: 'ana', ...DEFAULT_NOTIFICATION_PREFERENCES, savings_reminder_time: '09:00:00', spending_reminder_time: '20:00:00' });
});
afterEach(async () => { await act(async () => { screen.unmount(); }); });

describe('notification settings', () => {
  it('shows what was saved when only the answer was lost', async () => {
    plan('update', { fails: 'lost reply' }); plan('upsert', { fails: 'lost reply' });
    await open(<NotificationSettingsScreen />);
    await flip('budget', false);
    expect(fx.settings!.budget_enabled).toBe(false);
    expect(row('budget').props.value).toBe(false);
    expect(fx.dialog).not.toHaveBeenCalled();
  });

  it('shows what was saved when both answers were lost', async () => {
    await open(<NotificationSettingsScreen />);
    plan('update', { fails: 'lost reply' }, { fails: 'lost reply' });
    server.write({ spending_enabled: false });
    fx.rules.update.unshift({});
    await press('Savings reminders7 days before · 9:00 AM');
    await press('Time, 9:00 AM');
    await act(async () => { all('TimePicker')[0].props.onValueChange(null, new Date(2027, 0, 1, 18, 30)); });
    await press('Done');
    expect(fx.settings!.savings_reminder_time).toBe('18:30:00');
    expect(text()).toContain('7 days before · 6:30 PM');
    expect(sheet()).toBeUndefined();
    expect(fx.dialog).not.toHaveBeenCalled();
  });

  it('sends the same choice once more when it did not arrive', async () => {
    plan('update', { fails: 'offline' }); plan('upsert', { fails: 'offline' });
    await open(<NotificationSettingsScreen />);
    await flip('savings', false);
    expect(fx.settings!.savings_enabled).toBe(false);
    expect(row('savings').props.value).toBe(false);
    expect(fx.dialog).not.toHaveBeenCalled();
  });

  it('goes back to the saved choice and says so while offline', async () => {
    await open(<NotificationSettingsScreen />);
    plan('update', { fails: 'offline' }); plan('upsert', { fails: 'offline' }); plan('read', { fails: 'offline' });
    await flip('budget', false);
    expect(row('budget').props.value).toBe(true);
    expect(fx.dialog.mock.calls).toEqual([['Could not save', 'Check your connection and try again.']]);
  });

  it('does not send a refused choice again', async () => {
    await open(<NotificationSettingsScreen />);
    plan('update', { fails: 'refused' }); plan('upsert', { fails: 'refused' });
    await flip('budget', false);
    expect(writes()).toHaveLength(1);
    expect(row('budget').props.value).toBe(true);
    expect(fx.dialog).toHaveBeenCalledTimes(1);
  });

  it('keeps and shows what another phone changed meanwhile', async () => {
    await open(<NotificationSettingsScreen />);
    server.write({ spending_enabled: false });
    await flip('budget', false);
    expect(fx.settings).toMatchObject({ budget_enabled: false, spending_enabled: false });
    expect(row('spending').props.value).toBe(false);
  });

  it('saves only what was changed on the sheet', async () => {
    await open(<NotificationSettingsScreen />);
    await press('Savings reminders7 days before · 9:00 AM');
    await press('Remind before deadline, 7 days');
    await press('14 days');
    server.write({ savings_reminder_time: '18:30:00', savings_enabled: false });
    await press('Done');
    expect(fx.settings).toMatchObject({ savings_lead_days: 14, savings_reminder_time: '18:30:00', savings_enabled: false });
    expect(writes().at(-1)).toEqual({ savings_lead_days: 14 });
    expect(sheet()).toBeUndefined();
    expect(text()).toContain('14 days before · 6:30 PM');
  });

  it('does not put an old value back that another phone changed while the sheet was open', async () => {
    await open(<NotificationSettingsScreen />);
    await press('Savings reminders7 days before · 9:00 AM');
    server.write({ savings_reminder_time: '18:30:00' });
    await comeBack();
    await press('Remind before deadline, 7 days');
    await press('14 days');
    await press('Done');
    expect(writes().at(-1)).toEqual({ savings_lead_days: 14 });
    expect(fx.settings).toMatchObject({ savings_lead_days: 14, savings_reminder_time: '18:30:00' });
    expect(text()).toContain('14 days before · 6:30 PM');
  });

  it.each([false, true])('never replaces a newer choice the user has not seen (app came back: %s)', async (cameBack) => {
    await open(<NotificationSettingsScreen />);
    await press('Savings reminders7 days before · 9:00 AM');
    await press('Remind before deadline, 7 days');
    await press('14 days');
    server.write({ savings_lead_days: 3, savings_enabled: false });
    if (cameBack) await comeBack();
    await press('Done');
    expect(fx.settings!.savings_lead_days).toBe(3);
    expect(fx.dialog).toHaveBeenCalledTimes(1);
    // The sheet is still there with the user's choice, now on top of the newest settings.
    expect(sheet()).toBeDefined();
    expect(button('Remind before deadline, 14 days')).toBeDefined();
    expect(all('Switch').at(-1)!.props.value).toBe(false);
    await press('Done');
    expect(fx.settings).toMatchObject({ savings_lead_days: 14, savings_enabled: false });
    expect(sheet()).toBeUndefined();
  });

  it('takes how often and which day as one choice', async () => {
    await open(<NotificationSettingsScreen />);
    await press('Spending check-inWeekly · Monday · 8:00 PM');
    await press('Day, Monday');
    await press('Wednesday');
    server.write({ spending_frequency: 'daily' });
    await press('Done');
    expect(fx.settings).toMatchObject({ spending_frequency: 'daily', spending_weekday: 1 });
    expect(fx.dialog).toHaveBeenCalledTimes(1);
  });

  it('keeps the day the user chose when another phone changed how often, until Done is pressed again', async () => {
    await open(<NotificationSettingsScreen />);
    await press('Spending check-inWeekly · Monday · 8:00 PM');
    await press('Day, Monday');
    await press('Wednesday');
    server.write({ spending_frequency: 'daily', spending_weekday: null, spending_reminder_time: '07:30:00' });
    await press('Done');
    // Nothing is replaced yet. The sheet shows the user's choice on top of the newest settings.
    expect(fx.settings).toMatchObject({ spending_frequency: 'daily', spending_weekday: null });
    expect([button('Repeat, Weekly'), button('Day, Wednesday'), button('Time, 7:30 AM')].every(Boolean)).toBe(true);
    // And once more, when it was changed again before the second Done.
    server.write({ spending_frequency: 'weekly', spending_weekday: 5 });
    await press('Done');
    expect(fx.settings).toMatchObject({ spending_frequency: 'weekly', spending_weekday: 5 });
    expect(button('Day, Wednesday')).toBeDefined();
    await press('Done');
    expect(fx.settings).toMatchObject({ spending_frequency: 'weekly', spending_weekday: 3, spending_reminder_time: '07:30:00' });
    expect(writes().at(-1)).toEqual({ spending_frequency: 'weekly', spending_weekday: 3 });
    expect([sheet(), fx.dialog.mock.calls.length]).toEqual([undefined, 2]);
  });

  it('keeps Daily when another phone changed the day', async () => {
    await open(<NotificationSettingsScreen />);
    await press('Spending check-inWeekly · Monday · 8:00 PM');
    await press('Repeat, Weekly');
    await press('Daily');
    server.write({ spending_weekday: 5 });
    await press('Done');
    expect(fx.settings).toMatchObject({ spending_frequency: 'weekly', spending_weekday: 5 });
    expect(button('Repeat, Daily')).toBeDefined();
    await press('Done');
    expect(fx.settings).toMatchObject({ spending_frequency: 'daily', spending_weekday: null });
    expect(writes().at(-1)).toEqual({ spending_frequency: 'daily', spending_weekday: null });
  });

  it('leaves how often and which day alone when only the time was changed', async () => {
    await open(<NotificationSettingsScreen />);
    await press('Spending check-inWeekly · Monday · 8:00 PM');
    await press('Time, 8:00 PM');
    await act(async () => { all('TimePicker')[0].props.onValueChange(null, new Date(2027, 0, 1, 18, 30)); });
    server.write({ spending_frequency: 'daily', spending_weekday: null });
    await press('Done');
    expect(writes().at(-1)).toEqual({ spending_reminder_time: '18:30' });
    expect(fx.settings).toMatchObject({ spending_frequency: 'daily', spending_weekday: null, spending_reminder_time: '18:30:00' });
  });

  it('does not repeat a choice that may have arrived and was taken back since', async () => {
    await open(<NotificationSettingsScreen />);
    const slow = gate();
    plan('update', { fails: 'lost reply', answers: slow.opened });
    await flip('budget', false);
    expect(fx.settings!.budget_enabled).toBe(false);
    server.write({ budget_enabled: true });
    await slow.release();
    expect(writes()).toHaveLength(1);
    expect(fx.settings!.budget_enabled).toBe(true);
    expect(row('budget').props.value).toBe(true);
  });

  it('puts only the failed choice back, and keeps everything else as it is now', async () => {
    await open(<NotificationSettingsScreen />);
    const slow = gate();
    plan('update', { arrives: slow.opened, fails: 'refused' });
    await flip('budget', false);
    server.write({ spending_enabled: false });
    await comeBack();
    await slow.release();
    expect([row('budget').props.value, row('spending').props.value]).toEqual([true, false]);
  });

  it('sends nothing when the sheet was not changed', async () => {
    await open(<NotificationSettingsScreen />);
    await press('Spending check-inWeekly · Monday · 8:00 PM');
    await press('Done');
    expect(writes()).toEqual([]);
    expect(sheet()).toBeUndefined();
  });

  it('takes no more changes on the sheet while it is being saved', async () => {
    const slow = gate();
    plan('update', { answers: slow.opened }); plan('upsert', { answers: slow.opened });
    await open(<NotificationSettingsScreen />);
    await press('Savings reminders7 days before · 9:00 AM');
    await press('Remind before deadline, 7 days');
    await press('14 days');
    await act(async () => { button('Done').props.onPress(); });
    await act(async () => { all('Switch').at(-1)!.props.onValueChange(false); });
    expect(all('Switch').at(-1)!.props.value).toBe(true);
    await slow.release();
    expect(fx.settings).toMatchObject({ savings_lead_days: 14, savings_enabled: true });
  });

  it('opens when another part of the app made the first settings at the same moment', async () => {
    fx.settings = null;
    const slow = gate();
    plan('read', { answers: slow.opened });
    await open(<NotificationSettingsScreen />);
    server.write({ user_id: 'ana', ...DEFAULT_NOTIFICATION_PREFERENCES, budget_enabled: false });
    await slow.release();
    expect(text()).toContain('Budget alerts');
    expect(row('budget').props.value).toBe(false);
  });

  it('notices a permission that was given in the phone settings', async () => {
    fx.permission = 'denied';
    await open(<NotificationSettingsScreen />);
    expect(text()).toContain('Phone notificationsOff');
    fx.permission = 'granted';
    await comeBack();
    expect(text()).toContain('Phone notificationsEnabled');
  });

  it('shows changes from another phone when the app comes back, but not in the middle of a change', async () => {
    await open(<NotificationSettingsScreen />);
    server.write({ spending_enabled: false });
    await comeBack();
    expect(row('spending').props.value).toBe(false);
    // This read is older than the choice that is saved while it is on its way.
    const slow = gate();
    plan('read', { answers: slow.opened });
    await comeBack();
    await flip('budget', false);
    await slow.release();
    expect(row('budget').props.value).toBe(false);
  });
});

describe('answers that come in another order', () => {
  it('do not bring older settings back', async () => {
    await open(<NotificationSettingsScreen />);
    const slow = gate();
    plan('read', { answers: slow.opened });
    await comeBack();
    server.write({ budget_enabled: false });
    await comeBack();
    expect(row('budget').props.value).toBe(false);
    await slow.release();
    expect(row('budget').props.value).toBe(false);
  });

  it('do not undo a choice that is just being saved', async () => {
    await open(<NotificationSettingsScreen />);
    const [read, saved] = [gate(), gate()];
    plan('read', { answers: read.opened });
    await comeBack();
    plan('update', { answers: saved.opened });
    await flip('budget', false);
    await read.release();
    expect(row('budget').props.value).toBe(false);
    await saved.release();
    expect(row('budget').props.value).toBe(false);
  });

  const switches = () => [row('budget').props.value, row('spending').props.value];

  it('do not put a saved choice back over a newer one from another phone', async () => {
    await open(<NotificationSettingsScreen />);
    const slow = gate();
    plan('update', { answers: slow.opened });
    await flip('budget', false);
    // While the answer is on its way, another phone changes both and this one reads that.
    server.write({ budget_enabled: true, spending_enabled: false });
    await comeBack();
    expect(switches()).toEqual([true, false]);
    expect(text()).toContain('Saving changes');
    await slow.release();
    expect(switches()).toEqual([true, false]);
    expect(text()).toContain('Changes save automatically');
    // Nothing is sent to repair what is shown.
    expect(writes()).toHaveLength(1);
    expect(fx.dialog).not.toHaveBeenCalled();
  });

  it('keep showing the choice when they are from before it reached the server', async () => {
    await open(<NotificationSettingsScreen />);
    const slow = gate();
    plan('update', { arrives: slow.opened });
    await flip('budget', false);
    await comeBack();
    expect(switches()).toEqual([false, true]);
    await slow.release();
    expect(switches()).toEqual([false, true]);
  });

  it('know a choice that a newer answer already contains', async () => {
    await open(<NotificationSettingsScreen />);
    const slow = gate();
    plan('update', { answers: slow.opened });
    await flip('budget', false);
    server.write({ spending_enabled: false });
    await comeBack();
    expect(switches()).toEqual([false, false]);
    await slow.release();
    expect(switches()).toEqual([false, false]);
  });

  it('do not bring older settings back when they come from checking a lost answer', async () => {
    await open(<NotificationSettingsScreen />);
    const slow = gate();
    plan('update', { fails: 'lost reply' });
    plan('read', { answers: slow.opened });
    await flip('budget', false);
    server.write({ budget_enabled: true, spending_enabled: false });
    await comeBack();
    await slow.release();
    expect(switches()).toEqual([true, false]);
    expect(writes()).toHaveLength(1);
  });

  it('do not bring older settings back when a choice was turned down, and keep the sheet as it was', async () => {
    await open(<NotificationSettingsScreen />);
    await press('Savings reminders7 days before · 9:00 AM');
    await press('Remind before deadline, 7 days');
    await press('14 days');
    server.write({ savings_lead_days: 3 });
    const slow = gate();
    plan('read', { answers: slow.opened });
    await press('Done');
    server.write({ savings_lead_days: 1, budget_enabled: false });
    await comeBack();
    await slow.release();
    expect(switches()).toEqual([false, true]);
    expect(text()).toContain('1 day before · 9:00 AM');
    expect(fx.dialog).toHaveBeenCalledTimes(1);
    expect(button('Remind before deadline, 14 days')).toBeDefined();
    expect(text()).toContain('Changes save automatically');
  });

  it('do not put the warning level back that was changed meanwhile', async () => {
    await open(<NotificationSettingsScreen />);
    const slow = gate();
    plan('read', { answers: slow.opened });
    await comeBack();
    await press('90% of the limit');
    expect(text()).toContain('90% warning and limit exceeded');
    await slow.release();
    expect(text()).toContain('90% warning and limit exceeded');
  });

  it('are taken as they come when nothing overlapped, whatever time they carry', async () => {
    await open(<NotificationSettingsScreen />);
    server.write({ budget_enabled: false });
    fx.settings!.updated_at = '2026-12-28T00:00:00+00:00';
    await comeBack();
    expect(switches()).toEqual([false, true]);
  });

  it.each([[9, 'the end of its time has no zeros'], [999_999, 'the next second has no fraction']])('are put in order to the microsecond (%i)', async (version) => {
    fx.version = version - 1;
    server.write({});
    await open(<NotificationSettingsScreen />);
    const slow = gate();
    fx.version = version;
    plan('update', { answers: slow.opened });
    await flip('budget', false);
    server.write({ budget_enabled: true });
    await comeBack();
    await slow.release();
    expect(switches()).toEqual([true, true]);
    expect(fx.settings!.updated_at).toBe(version === 9 ? '2026-12-29T03:00:00.000011+00:00' : '2026-12-29T03:00:01.000001+00:00');
  });

  it('show the page when the app came back while it was still loading', async () => {
    const slow = gate();
    plan('read', { answers: slow.opened });
    await open(<NotificationSettingsScreen />);
    expect(text()).toContain('Loading settings');
    await comeBack();
    expect(text()).toContain('Budget alerts');
    await slow.release();
    expect(text()).toContain('Budget alerts');
  });

  it('leave the page as it is when a quiet read fails', async () => {
    await open(<NotificationSettingsScreen />);
    plan('read', { fails: 'offline' });
    await comeBack();
    expect(text()).toContain('Budget alerts');
    expect(text()).not.toContain('Could not load');
  });

  it.each([['settings page', <NotificationSettingsScreen key="settings" />, 'Phone notificationsOff'], ['inbox', <AlertsScreen key="inbox" />, 'Phone notifications are off']])('do not bring an older permission back on the %s', async (_, page, notice) => {
    fx.permission = 'denied';
    await open(page);
    expect(text()).toContain(notice);
    const slow = gate();
    fx.slowPermission = slow.opened;
    await comeBack();
    fx.permission = 'granted';
    fx.slowPermission = undefined;
    await comeBack();
    expect(text()).not.toContain(notice);
    await slow.release();
    expect(text()).not.toContain(notice);
  });

  it('send and say nothing more once the page was left', async () => {
    await open(<NotificationSettingsScreen />);
    const slow = gate();
    plan('update', { fails: 'offline' });
    plan('read', { answers: slow.opened });
    await flip('budget', false);
    await act(async () => { screen.unmount(); });
    await slow.release();
    expect(writes()).toHaveLength(1);
    expect(fx.dialog).not.toHaveBeenCalled();
  });
});

describe('the alert inbox', () => {
  beforeEach(() => { fx.alerts = [{ id: 'a', title: 'Rent is coming up', kind: 'alert', created_at: new Date().toISOString(), read_at: null }]; });

  it('shows the alerts although the permission could not be checked', async () => {
    fx.permission = new Error('no answer from the phone');
    await open(<AlertsScreen />);
    expect(text()).toContain('Rent is coming up');
    expect(text()).not.toContain('Could not load alerts');
  });

  it('takes the permission notice away once notifications are allowed', async () => {
    fx.permission = 'denied';
    await open(<AlertsScreen />);
    expect(text()).toContain('Phone notifications are off');
    fx.permission = 'granted';
    await comeBack();
    expect(text()).not.toContain('Phone notifications are off');
  });
});
