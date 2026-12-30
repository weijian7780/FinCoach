import type { ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real background component, registration and data functions run here, against a pretend server
// that keeps the list of phones as the database does: whoever registers a phone last owns it.

type Gate = { opened: Promise<void>; release: () => Promise<void> };
type Rule = {
  /** Reaches the server after this. */
  arrives?: Promise<unknown>;
  /** Answered after this. */
  answers?: Promise<unknown>;
  /** The server has checked the login, and does the work after this. */
  works?: Promise<unknown>;
  /** Never arrives, arrives and the answer is lost, or is answered with one of these errors. */
  fails?: boolean | 'lost answer' | 'refused' | 'server trouble';
  /** It has left the phone, so cancelling it changes nothing. */
  hasLeft?: boolean;
};

const fx = vi.hoisted(() => ({
  session: null as { user: { id: string } } | null,
  /** Whose sign-in a logout still uses. */
  leaving: undefined as string | undefined,
  push: vi.fn(), dialog: vi.fn(),
  resume: new Set<(state: string) => void>(),
  phones: new Map<string, { user: string; active: boolean }>(),
  requests: [] as string[],
  /** The secure store of the phone, which survives a restart, and what is wrong with it. */
  store: new Map<string, string>(),
  storeFails: false as boolean | 'reading',
  /** The store cannot read this many times, and works again after that. */
  failedReads: 0,
  slowStore: undefined as Promise<unknown> | undefined,
  rules: {} as Record<string, Rule[]>,
  /** Logins that the server knows are over. It refuses their requests, as register-device does with getUser. */
  endedLogins: new Set<string>(),
  alerts: [] as Record<string, unknown>[],
  permission: 'granted', token: 'ExponentPushToken[one]',
  tokenReads: 0,
  /** The phone needs this long to hand out its token. */
  slowToken: undefined as Promise<unknown> | undefined,
  /** What the phone remembers as the last tapped notification. */
  lastTap: null as unknown,
  tapListeners: new Set<(response: unknown) => void>(),
}));

/** As the Supabase client reports an answer that is an error. */
const httpError = (status: number) => ({ data: null, error: { message: 'Edge Function returned a non-2xx status code', context: { status } } });

async function serve<T>(name: string, run: () => T, signal?: AbortSignal, mayEnter = () => true): Promise<{ data: T | null; error: unknown }> {
  fx.requests.push(name);
  const rule = fx.rules[name]?.shift() ?? {};
  const lost = { data: null, error: { message: 'Network request failed', code: '' } };
  // A cancelled request does not arrive any more, unless the server has it already.
  const cancelled = new Promise<'cancelled'>((resolve) => { if (!rule.hasLeft) signal?.addEventListener('abort', () => resolve('cancelled')); });
  if (await Promise.race([Promise.resolve(rule.arrives), cancelled]) === 'cancelled') return lost;
  if (rule.fails === true) return lost;
  if (!mayEnter()) return httpError(401);
  await rule.works;
  if (rule.fails === 'refused' || rule.fails === 'server trouble') { await rule.answers; return httpError(rule.fails === 'refused' ? 403 : 500); }
  const data = run();
  await rule.answers;
  return rule.fails ? lost : { data, error: null };
}

vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: { eas: { projectId: 'project' } } } } }));
vi.mock('expo-device', () => ({ modelName: 'Honor 200' }));
vi.mock('expo-router', () => ({ router: { push: fx.push } }));
vi.mock('react-native', () => ({
  AppState: { addEventListener: (_: string, listener: (state: string) => void) => { fx.resume.add(listener); return { remove: () => { fx.resume.delete(listener); } }; } },
}));
vi.mock('@/components/ui/app-dialog', () => ({ appDialog: { open: fx.dialog } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ session: fx.session }) }));
vi.mock('expo-secure-store', () => {
  const ask = async <T,>(job: () => T, reads = false) => {
    await fx.slowStore;
    if (fx.storeFails === true || (reads && fx.storeFails)) throw new Error('the store is broken');
    if (reads && fx.failedReads > 0) { fx.failedReads -= 1; throw new Error('the store is busy'); }
    return job();
  };
  return {
    getItemAsync: (key: string) => ask(() => fx.store.get(key) ?? null, true),
    setItemAsync: (key: string, value: string) => ask(() => { fx.store.set(key, value); }),
    deleteItemAsync: (key: string) => ask(() => { fx.store.delete(key); }),
  };
});
vi.mock('@/lib/auth-session', () => ({
  within: (work: Promise<unknown>, limit: number) => Promise.race([work.catch(() => undefined), new Promise((resolve) => setTimeout(() => resolve(undefined), limit))]),
}));
const sdk = vi.hoisted(() => ({
  AndroidImportance: { DEFAULT: 3, HIGH: 4 },
  setNotificationChannelAsync: async () => null,
  setNotificationHandler: () => {},
  getPermissionsAsync: async () => ({ status: fx.permission }),
  requestPermissionsAsync: async () => { fx.permission = 'granted'; return { status: 'granted' }; },
  getExpoPushTokenAsync: async () => { fx.tokenReads += 1; await fx.slowToken; return { data: fx.token }; },
  addNotificationReceivedListener: () => ({ remove: () => {} }),
  addNotificationResponseReceivedListener: (listener: (response: unknown) => void) => { fx.tapListeners.add(listener); return { remove: () => { fx.tapListeners.delete(listener); } }; },
  getLastNotificationResponse: () => fx.lastTap,
  clearLastNotificationResponse: () => { fx.lastTap = null; },
}));
vi.mock('@/lib/notification-platform', async (original) => ({ ...await original<typeof import('@/lib/notification-platform')>(), loadNotificationSdk: async () => sdk }));
vi.mock('@/lib/supabase', () => {
  const table = (name: string) => {
    const filters: [string, unknown][] = [];
    let change: Record<string, unknown> | null = null;
    const run = () => serve(name, () => {
      if (name === 'notification_preferences') return { user_id: fx.session?.user.id };
      const found = fx.alerts.filter((row) => filters.every(([key, value]) => row[key] === value));
      if (change) found.forEach((row) => Object.assign(row, change));
      return found[0] ?? null;
    });
    const query: Record<string, unknown> = {
      select: () => query, single: run, maybeSingle: run,
      eq: (key: string, value: unknown) => { filters.push([key, value]); return query; },
      update: (values: Record<string, unknown>) => { change = values; return query; },
      then: (done: (answer: unknown) => unknown) => run().then(done),
    };
    return query;
  };
  return {
    supabase: {
      from: table,
      functions: {
        invoke: (_: string, { body, signal }: { body: { action: string; expoPushToken: string }; signal?: AbortSignal }) => {
          // The request carries the sign-in of the moment it is made.
          const user = fx.session?.user.id ?? fx.leaving ?? 'nobody';
          return serve(`${body.action} ${user}`, () => {
            const phone = fx.phones.get(body.expoPushToken);
            if (body.action === 'register') fx.phones.set(body.expoPushToken, { user, active: true });
            if (body.action === 'deactivate' && phone?.user === user) phone.active = false;
            return { active: body.action !== 'deactivate' && (body.action === 'register' || (phone?.user === user && phone.active)) };
          }, signal, () => !fx.endedLogins.has(user));
        },
      },
    },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type App = { act: typeof import('react-test-renderer').act; removeThisPhone: (userId: string | null) => Promise<void>; platform: typeof import('@/lib/notification-platform') };
let app: App;
let screen: ReactTestRenderer;
let render: () => Promise<void>;

/** Until everything that needs no clock is done. */
const wait = () => app.act(async () => { for (let turn = 0; turn < 150; turn += 1) await Promise.resolve(); });
const gate = (): Gate => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, release: async () => { open(); await wait(); } };
};
const plan = (name: string, ...rules: Rule[]) => { fx.rules[name] = rules; };

/** A new start of the app. Only what the phone itself remembers is still there. */
async function startApp() {
  vi.resetModules();
  fx.tapListeners.clear(); fx.resume.clear();
  const { createElement } = await import('react');
  const { act, create } = await import('react-test-renderer');
  const { NotificationBootstrap } = await import('@/components/notifications/notification-bootstrap');
  const platform = await import('@/lib/notification-platform');
  platform.setCurrentExpoPushToken(null);
  const registration = await import('@/lib/phone-registration').catch(() => null);
  app = { act, platform, removeThisPhone: registration?.removeThisPhone ?? (async () => {}) };
  await act(async () => { screen = create(createElement(NotificationBootstrap)); });
  render = async () => { await act(async () => { screen.update(createElement(NotificationBootstrap)); }); await wait(); };
  await wait();
}
const signIn = async (id: string | null) => { fx.session = id ? { user: { id } } : null; await render(); };
const comeBack = async () => { await app.act(async () => { fx.resume.forEach((listener) => listener('active')); }); await wait(); };
const tapOn = (alertId: string | null, url: string, identifier = `push-${alertId}`) => ({
  actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
  notification: { date: 1, request: { identifier, content: { data: { alertId, url } } } },
});
async function tap(response: unknown) {
  fx.lastTap = response;
  await app.act(async () => { fx.tapListeners.forEach((listener) => listener(response)); });
  await wait();
}
const phone = (token = fx.token) => fx.phones.get(token);
const advance = async (ms: number) => { await app.act(async () => { await vi.advanceTimersByTimeAsync(ms); }); await wait(); };
const sent = (name: string) => fx.requests.filter((request) => request === name).length;

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  Object.assign(fx, { session: { user: { id: 'ana' } }, leaving: undefined, requests: [], rules: {}, alerts: [], permission: 'granted', token: 'ExponentPushToken[one]', tokenReads: 0, slowToken: undefined, lastTap: null, storeFails: false, failedReads: 0, slowStore: undefined });
  fx.phones.clear(); fx.endedLogins.clear(); fx.store.clear();
});
afterEach(async () => { await app.act(async () => { screen.unmount(); }); vi.useRealTimers(); vi.restoreAllMocks(); });

/** What auth-context does: the person is gone from the screen at once, the server hears it with the old sign-in. */
async function logOut(id: string, { isConfirmed = true } = {}) {
  fx.leaving = id;
  await signIn(null);
  let done = false;
  const leaving = app.removeThisPhone(id).then(() => {
    app.platform.setCurrentExpoPushToken(null);
    fx.leaving = undefined;
    if (isConfirmed) fx.endedLogins.add(id);
    done = true;
  });
  await wait();
  return { isDone: () => done, leaving };
}

describe('registering this phone', () => {
  it('registers once at the start, and only checks afterwards', async () => {
    await startApp();
    expect(phone()).toEqual({ user: 'ana', active: true });
    await comeBack();
    expect([sent('register ana'), sent('refresh ana')]).toEqual([1, 1]);
  });

  it('registers again with a new token when the server has given up on this phone', async () => {
    await startApp();
    // Expo answered "DeviceNotRegistered", so the server switched it off. The phone has a new token now.
    phone()!.active = false;
    fx.token = 'ExponentPushToken[two]';
    await comeBack();
    expect(phone('ExponentPushToken[two]')).toEqual({ user: 'ana', active: true });
    expect(sent('register ana')).toBe(2);
    await comeBack();
    expect(sent('register ana')).toBe(2);
  });

  it('registers although the notification settings could not be read', async () => {
    plan('notification_preferences', { fails: true });
    await startApp();
    expect(phone()).toEqual({ user: 'ana', active: true });
  });

  it('tries again when the app comes back after a failed registration', async () => {
    plan('register ana', { fails: true });
    await startApp();
    expect(phone()).toBeUndefined();
    await comeBack();
    expect(phone()).toEqual({ user: 'ana', active: true });
  });

  it.each(['token', 'answer'])('never registers twice while it waits for the %s', async (what) => {
    const slow = gate();
    if (what === 'token') fx.slowToken = slow.opened;
    else plan('register ana', { arrives: slow.opened });
    await startApp();
    await comeBack();
    await comeBack();
    await slow.release();
    expect([fx.tokenReads, sent('register ana')]).toEqual([1, 1]);
  });

  it('asks for permission once, and not again when the app comes back', async () => {
    fx.permission = 'undetermined';
    await startApp();
    expect(fx.dialog).toHaveBeenCalledTimes(1);
    await comeBack();
    expect(fx.dialog).toHaveBeenCalledTimes(1);
    const [, , buttons] = fx.dialog.mock.calls[0] as [string, string, { text: string; onPress: () => void }[]];
    await app.act(async () => { buttons.find((button) => button.text === 'Allow notifications')!.onPress(); });
    await wait();
    expect(phone()).toEqual({ user: 'ana', active: true });
  });

  it('does not interrupt with the question later on', async () => {
    fx.permission = 'denied';
    await startApp();
    fx.permission = 'undetermined';
    await comeBack();
    expect(fx.dialog).not.toHaveBeenCalled();
  });

  it('registers after the user allowed notifications in the phone settings', async () => {
    fx.permission = 'denied';
    await startApp();
    expect(fx.phones.size).toBe(0);
    fx.permission = 'granted';
    await comeBack();
    expect(phone()).toEqual({ user: 'ana', active: true });
  });
});

describe('a phone that several people use', () => {
  it('takes the phone off the list when a registration was still on its way at logout', async () => {
    const slow = gate();
    plan('register ana', { arrives: slow.opened });
    await startApp();
    const { isDone } = await logOut('ana');
    expect(sent('deactivate ana')).toBe(0);
    await slow.release();
    expect(isDone()).toBe(true);
    expect(phone()).toEqual({ user: 'ana', active: false });
    expect(app.platform.getCurrentExpoPushToken()).toBeNull();
  });

  it('sends the removal within the logout, also when a registration is stuck', async () => {
    fx.phones.set(fx.token, { user: 'ana', active: true });
    vi.useFakeTimers();
    plan('register ana', { arrives: new Promise(() => {}) });
    await startApp();
    const { isDone } = await logOut('ana');
    await advance(2600);
    expect(isDone()).toBe(true);
    expect(phone()).toEqual({ user: 'ana', active: false });
  });

  it('cancels a stuck registration, so that it cannot arrive after the logout', async () => {
    vi.useFakeTimers();
    const slow = gate();
    plan('register ana', { arrives: slow.opened });
    await startApp();
    await logOut('ana', { isConfirmed: false });
    await advance(3100);
    await slow.release();
    await advance(100);
    expect(phone()).toBeUndefined();
  });

  /** A registration that reaches the server only after the logout, and that nobody can cancel any more. */
  async function registerTooLate(isConfirmed: boolean) {
    vi.useFakeTimers();
    const slow = gate();
    plan('register ana', { arrives: slow.opened, hasLeft: true });
    await startApp();
    const { isDone } = await logOut('ana', { isConfirmed });
    await advance(5000);
    expect(isDone()).toBe(true);
    await slow.release();
    await advance(1000);
    return phone()?.active ?? false;
  }

  it('is safe from a registration that arrives after a logout the server knows of', async () => {
    expect(await registerTooLate(true)).toBe(false);
  });

  // KNOWN LIMIT. The logout could not be confirmed, so the server still accepts the request, and the
  // phone has no login left to undo it. Only the server can refuse it. `fails` means that this is
  // expected not to hold: should it ever hold, this test will say so.
  it.fails('is safe from a registration that arrives after a logout the server never heard of', async () => {
    expect(await registerTooLate(false)).toBe(false);
  });

  // KNOWN LIMIT. The server had already checked the login when the logout came, and finishes the
  // registration after it. A phone cannot take back what the server has accepted.
  it.fails('is safe from a registration that the server had accepted before the logout and finishes after it', async () => {
    vi.useFakeTimers();
    const slow = gate();
    plan('register ana', { works: slow.opened, hasLeft: true });
    await startApp();
    await logOut('ana');
    await advance(5000);
    await slow.release();
    expect(phone()?.active ?? false).toBe(false);
  });

  it('does not keep the last person\'s phone in memory when their answer comes late', async () => {
    const slow = gate();
    plan('register ana', { answers: slow.opened });
    await startApp();
    await signIn(null);
    app.platform.setCurrentExpoPushToken(null);
    await slow.release();
    expect(app.platform.getCurrentExpoPushToken()).toBeNull();
  });

  it('does not register a person who left while the phone was looking up its token', async () => {
    const slow = gate();
    fx.slowToken = slow.opened;
    await startApp();
    await signIn(null);
    await slow.release();
    expect(fx.phones.size).toBe(0);
    expect(app.platform.getCurrentExpoPushToken()).toBeNull();
  });

  it('never ends with the last person as the owner', async () => {
    const slow = gate();
    plan('register ana', { arrives: slow.opened });
    await startApp();
    await signIn('ben');
    await slow.release();
    expect(phone()).toEqual({ user: 'ben', active: true });
  });

  it.each([['its answer comes', undefined], ['its answer is lost', 'lost answer' as const]])('goes back to the present person when an old registration took it and %s', async (_, fails) => {
    vi.useFakeTimers();
    const slow = gate();
    plan('register ana', { arrives: slow.opened, hasLeft: true, fails });
    await startApp();
    await logOut('ana', { isConfirmed: false });
    await advance(3100);
    await signIn('ben');
    await advance(16_000);
    expect(phone()).toEqual({ user: 'ben', active: true });
    await slow.release();
    await advance(1000);
    expect(phone()).toEqual({ user: 'ben', active: true });
    expect(sent('deactivate ben')).toBe(0);
    // It is put right once, not again and again.
    expect(sent('register ben')).toBe(2);
  });

  it('goes back to the present person also when that person is just being registered', async () => {
    vi.useFakeTimers();
    const [old, bens] = [gate(), gate()];
    plan('register ana', { arrives: old.opened, hasLeft: true });
    plan('register ben', { answers: bens.opened });
    await startApp();
    await logOut('ana', { isConfirmed: false });
    await advance(3100);
    await signIn('ben');
    await advance(16_000);
    await old.release();
    expect(phone()).toEqual({ user: 'ana', active: true });
    await bens.release();
    expect(phone()).toEqual({ user: 'ben', active: true });
  });

  it('does not send a removal for the next person that is left over from a logout', async () => {
    vi.useFakeTimers();
    await startApp();
    plan('refresh ana', { arrives: new Promise(() => {}) });
    await comeBack();
    // The removal still waits for the hanging request when the next person is there.
    await logOut('ana', { isConfirmed: false });
    await advance(1000);
    await signIn('ben');
    await advance(20_000);
    expect(fx.requests.filter((request) => request.startsWith('deactivate'))).toEqual([]);
    expect(phone()).toEqual({ user: 'ben', active: true });
  });

  it('does not let a logout without a connection wait for ever, or switch off the next person', async () => {
    await startApp();
    vi.useFakeTimers();
    const stuck = gate();
    plan('refresh ana', { arrives: stuck.opened });
    await comeBack();
    const { isDone } = await logOut('ana');
    await app.act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(isDone()).toBe(true);
    await signIn('ben');
    await app.act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(phone()).toEqual({ user: 'ben', active: true });
    await stuck.release();
    await app.act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(phone()).toEqual({ user: 'ben', active: true });
    expect(sent('deactivate ben')).toBe(0);
  });
});

const [one, two] = ['ExponentPushToken[one]', 'ExponentPushToken[two]'];
const note = () => JSON.parse([...fx.store.values()][0] ?? 'null') as { userId: string; tokens: string[] } | null;
const removals = () => fx.requests.filter((request) => request.startsWith('deactivate'));
/** The app is closed and opened again. The server and the phone's storage stay as they are. */
async function restart() {
  await app.act(async () => { screen.unmount(); });
  fx.requests = [];
  await startApp();
}

describe('logging out right after the app was started', () => {
  it.each(['ready', 'still looked up'])('takes the phone off the list while its token is %s', async (token) => {
    await startApp();
    const slow = gate();
    if (token !== 'ready') fx.slowToken = slow.opened;
    await restart();
    const { isDone } = await logOut('ana');
    expect([isDone(), phone()?.active, note()]).toEqual([true, false, null]);
    fx.requests = [];
    // The lookup ends after the logout, and brings nothing back.
    await slow.release();
    expect([phone()?.active, note(), fx.requests]).toEqual([false, null, []]);
  });

  it('finishes a logout that was cut off, before anybody is signed in', async () => {
    await startApp();
    await app.act(async () => { screen.unmount(); });
    fx.session = null;
    await startApp();
    fx.leaving = 'ana';
    await app.removeThisPhone('ana');
    expect([phone()?.active, removals()]).toEqual([false, ['deactivate ana']]);
  });

  it('works when the phone cannot say who is leaving', async () => {
    await startApp();
    fx.slowToken = new Promise(() => {});
    await restart();
    fx.leaving = 'ana';
    await signIn(null);
    await app.removeThisPhone(null);
    expect(phone()?.active).toBe(false);
  });

  it('knows a registration whose answer never came', async () => {
    plan('register ana', { fails: 'lost answer' });
    await startApp();
    fx.slowToken = new Promise(() => {});
    await restart();
    await logOut('ana');
    expect(phone()?.active).toBe(false);
  });

  it('writes the token down before the registration leaves', async () => {
    plan('register ana', { arrives: new Promise(() => {}) });
    await startApp();
    expect(sent('register ana')).toBe(1);
    expect(note()).toEqual({ userId: 'ana', tokens: [one] });
  });

  it('takes the old token off as well when a new one could not replace it before the restart', async () => {
    await startApp();
    fx.token = two;
    plan('deactivate ana', { fails: true });
    await comeBack();
    expect(note()?.tokens).toEqual([one, two]);
    fx.slowToken = new Promise(() => {});
    await restart();
    await logOut('ana');
    expect([phone(one)?.active, phone(two)?.active, note()]).toEqual([false, false, null]);
  });

  it('takes the old token off when the phone got a new one while the app was closed', async () => {
    await startApp();
    fx.token = two;
    await restart();
    expect([phone(one)?.active, phone(two)?.active, note()?.tokens]).toEqual([false, true, [two]]);
  });

  it('says nothing about the phone of somebody else', async () => {
    await startApp();
    fx.session = { user: { id: 'ben' } };
    fx.slowToken = new Promise(() => {});
    await restart();
    await logOut('ben');
    expect([removals(), phone(), note()?.userId]).toEqual([[], { user: 'ana', active: true }, 'ana']);
  });

  it('sends nothing about the token of somebody whose login ended without a logout', async () => {
    await startApp();
    await signIn(null);
    fx.slowToken = new Promise(() => {});
    await signIn('ben');
    await logOut('ben');
    expect([removals(), phone()]).toEqual([[], { user: 'ana', active: true }]);
  });

  it('does not mix the note into the list of the next person when the store was slow', async () => {
    vi.useFakeTimers();
    fx.store.set('fincoach.phone-tokens', JSON.stringify({ userId: 'ana', tokens: [two] }));
    const slow = gate();
    fx.slowStore = slow.opened;
    await startApp();
    await signIn('ben');
    await slow.release();
    await advance(100);
    expect([removals(), phone(), note()]).toEqual([[], { user: 'ben', active: true }, { userId: 'ben', tokens: [one] }]);
  });

  it('gives the note to the next person together with the phone', async () => {
    await startApp();
    fx.session = { user: { id: 'ben' } };
    await restart();
    expect([note(), phone()]).toEqual([{ userId: 'ben', tokens: [one] }, { user: 'ben', active: true }]);
  });

  it('keeps the note after a logout that did not reach the server, for the next time', async () => {
    await startApp();
    plan('deactivate ana', { fails: true }, { fails: true });
    await logOut('ana', { isConfirmed: false });
    expect([phone()?.active, note()?.tokens]).toEqual([true, [one]]);
    fx.token = two;
    await signIn('ana');
    expect([phone(one)?.active, phone(two)?.active, note()?.tokens]).toEqual([false, true, [two]]);
  });

  it('registers nothing any more once the logout has begun, also when the page has not noticed it', async () => {
    const slow = gate();
    fx.slowToken = slow.opened;
    await startApp();
    await app.removeThisPhone('ana');
    await slow.release();
    expect([fx.phones.size, note()]).toEqual([0, null]);
  });

  it('keeps what was written down for a new login when the answer to the old logout comes late', async () => {
    vi.useFakeTimers();
    const slow = gate();
    await startApp();
    plan('deactivate ana', { answers: slow.opened });
    await logOut('ana', { isConfirmed: false });
    await advance(3100);
    await signIn('ana');
    await slow.release();
    expect([phone(), note()]).toEqual([{ user: 'ana', active: true }, { userId: 'ana', tokens: [one] }]);
  });

  it.each([true, 'reading'] as const)('registers and logs out although the store does not work: %s', async (storeFails) => {
    fx.storeFails = storeFails;
    await startApp();
    expect(phone()).toEqual({ user: 'ana', active: true });
    expect(note()).toBeNull();
    // Also when the phone got another token meanwhile, and the old one is still on the list.
    fx.token = two;
    plan('deactivate ana', { fails: true });
    await comeBack();
    const { isDone } = await logOut('ana');
    expect([isDone(), phone(one)?.active, phone(two)?.active]).toEqual([true, false, false]);
  });

  it('is not held up by a store that never answers', async () => {
    vi.useFakeTimers();
    fx.slowStore = new Promise(() => {});
    await startApp();
    await advance(2000);
    expect(phone()).toEqual({ user: 'ana', active: true });
    const { isDone } = await logOut('ana');
    // The token it knows itself does not wait for the store.
    expect(phone()?.active).toBe(false);
    await advance(3000);
    expect(isDone()).toBe(true);
  });

  it('does not bring the note back when the store was slow', async () => {
    vi.useFakeTimers();
    const slow = gate();
    fx.slowStore = slow.opened;
    await startApp();
    await advance(2000);
    await logOut('ana');
    await advance(3000);
    await slow.release();
    await advance(100);
    expect([phone()?.active, note()]).toEqual([false, null]);
  });

  it('leaves the store alone on the web, where it does not exist', async () => {
    vi.stubEnv('EXPO_OS', 'web');
    await startApp();
    vi.unstubAllEnvs();
    expect([phone()?.active, fx.store.size]).toEqual([true, 0]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each(['{', '{"userId":"ana"}', 'null'])('replaces a damaged note: %s', async (damaged) => {
    fx.store.set('fincoach.phone-tokens', damaged);
    await startApp();
    expect(note()).toEqual({ userId: 'ana', tokens: [one] });
  });
});

describe('a note that cannot be read for a moment', () => {
  /** The phone got another token while the app was closed, so only the note knows the first one. */
  async function restartWithTwo(failedReads: number) {
    await startApp();
    fx.token = two;
    fx.failedReads = failedReads;
    await restart();
    expect(fx.failedReads).toBe(0);
  }
  const list = () => [phone(one)?.active ?? false, phone(two)?.active ?? false];

  it('is read once more', async () => {
    await restartWithTwo(1);
    expect([list(), note()?.tokens]).toEqual([[false, true], [two]]);
  });

  it('stays as it is, and is made up for when the app comes back', async () => {
    await restartWithTwo(2);
    // The new token is registered all the same, and the old one is not lost.
    expect([list(), note()?.tokens]).toEqual([[true, true], [one]]);
    await comeBack();
    expect([list(), note()?.tokens]).toEqual([[false, true], [two]]);
  });

  it('stays as it is, and both tokens leave the list at a logout before that', async () => {
    await restartWithTwo(2);
    await logOut('ana');
    expect([list(), note()]).toEqual([[false, false], null]);
  });

  it('stays as it is, and is made up for after another restart', async () => {
    await restartWithTwo(2);
    await restart();
    expect([list(), note()?.tokens]).toEqual([[false, true], [two]]);
  });

  it('is read once more at the logout too', async () => {
    await startApp();
    fx.slowToken = new Promise(() => {});
    await restart();
    fx.failedReads = 1;
    await logOut('ana');
    expect([phone()?.active, removals()]).toEqual([false, ['deactivate ana']]);
  });

  it('stays as it is after the removal, when it cannot be read then', async () => {
    await startApp();
    plan('deactivate ana', {});
    fx.storeFails = 'reading';
    await logOut('ana');
    expect([phone()?.active, note()?.tokens]).toEqual([false, [one]]);
  });

  it('keeps the old token on the list until the new one is on it, or until the logout', async () => {
    await startApp();
    fx.token = two;
    plan('register ana', { fails: true });
    await restart();
    expect([list(), note()?.tokens]).toEqual([[true, false], [one, two]]);
    await logOut('ana');
    expect([list(), note()]).toEqual([[false, false], null]);
  });
});

describe('a removal that the server carries out after the same person is back', () => {
  /** Logs out, and signs the same person in again while the old removal is still being worked on.
   * The new registration does not wait for it any longer than fifteen seconds. */
  async function comeBackTooSoon({ next = 'ana', fails }: { next?: string; fails?: Rule['fails'] } = {}) {
    vi.useFakeTimers();
    const slow = gate();
    await startApp();
    plan('deactivate ana', { works: slow.opened, fails });
    await logOut('ana');
    await advance(3100);
    fx.endedLogins.clear();
    await signIn(next);
    await advance(16_000);
    expect(phone()).toEqual({ user: next, active: true });
    fx.requests = [];
    return slow;
  }

  it.each([['its answer comes', undefined], ['its answer is lost', 'lost answer' as const]])('is put right at once when %s', async (_, fails) => {
    const slow = await comeBackTooSoon({ fails });
    // From here on a question would interrupt the user.
    fx.dialog.mockClear();
    await slow.release();
    await advance(1000);
    expect([phone(), note()]).toEqual([{ user: 'ana', active: true }, { userId: 'ana', tokens: [one] }]);
    // Checked and registered once. The old removal is not sent again.
    expect(fx.requests).toEqual(['refresh ana', 'register ana']);
    await advance(60_000);
    expect(fx.requests).toHaveLength(2);
    expect(fx.dialog).not.toHaveBeenCalled();
  });

  it('does not make the phone forget the new registration when only its answer was late', async () => {
    vi.useFakeTimers();
    const slow = gate();
    await startApp();
    plan('deactivate ana', { answers: slow.opened });
    await logOut('ana');
    await advance(3100);
    fx.endedLogins.clear();
    await signIn('ana');
    await advance(16_000);
    // Without the permission the check cannot write the token down again.
    fx.permission = 'denied';
    await slow.release();
    expect([phone(), note()?.tokens]).toEqual([{ user: 'ana', active: true }, [one]]);
  });

  it('is only checked when it was not carried out', async () => {
    const slow = await comeBackTooSoon({ fails: 'server trouble' });
    await slow.release();
    await advance(1000);
    expect([phone(), fx.requests]).toEqual([{ user: 'ana', active: true }, ['refresh ana']]);
  });

  it('is put right also when a check was just being answered', async () => {
    const slow = await comeBackTooSoon();
    const answer = gate();
    plan('refresh ana', { answers: answer.opened });
    await comeBack();
    await slow.release();
    expect(phone()?.active).toBe(false);
    // This answer is from before the removal, and says that all is well.
    await answer.release();
    await advance(1000);
    expect(phone()).toEqual({ user: 'ana', active: true });
    expect(fx.requests).toEqual(['refresh ana', 'refresh ana', 'register ana']);
  });

  it('brings nothing back when the person has left again', async () => {
    const slow = await comeBackTooSoon();
    await logOut('ana');
    fx.requests = [];
    await slow.release();
    await advance(20_000);
    expect([phone()?.active, note(), fx.requests]).toEqual([false, null, []]);
  });

  it('is no business of somebody else', async () => {
    const slow = await comeBackTooSoon({ next: 'ben' });
    await slow.release();
    await advance(1000);
    expect([phone(), note(), fx.requests]).toEqual([{ user: 'ben', active: true }, { userId: 'ben', tokens: [one] }, []]);
  });

  it('is put right after a logout that was cut off and finished at the next start', async () => {
    vi.useFakeTimers();
    await startApp();
    await app.act(async () => { screen.unmount(); });
    fx.session = null;
    await startApp();
    const slow = gate();
    plan('deactivate ana', { works: slow.opened });
    await logOut('ana');
    await advance(3100);
    fx.endedLogins.clear();
    await signIn('ana');
    await advance(16_000);
    await slow.release();
    await advance(1000);
    expect(phone()).toEqual({ user: 'ana', active: true });
  });

  it('is put right for an old token that has become the current one again', async () => {
    vi.useFakeTimers();
    const slow = gate();
    await startApp();
    fx.token = two;
    plan('deactivate ana', { works: slow.opened });
    await comeBack();
    expect(removals()).toHaveLength(1);
    await logOut('ana');
    await advance(3100);
    fx.endedLogins.clear();
    fx.token = one;
    await signIn('ana');
    await advance(16_000);
    expect(phone(one)?.active).toBe(true);
    await slow.release();
    await advance(1000);
    expect([phone(one)?.active, phone(two)?.active, note()?.tokens]).toEqual([true, false, [one]]);
  });
});

describe('a removal that fails at logout', () => {
  /** Signed in with two tokens on the list. */
  async function startWithTwo() {
    await startApp();
    fx.token = two;
    plan('deactivate ana', { fails: true });
    await comeBack();
    fx.requests = [];
    expect([phone(one)?.active, phone(two)?.active]).toEqual([true, true]);
  }
  const active = () => [phone(one)?.active ?? false, phone(two)?.active ?? false];

  it.each([['server trouble' as const], [true], ['lost answer' as const]])('is sent once more: %s', async (fails) => {
    await startApp();
    plan('deactivate ana', { fails });
    const { isDone } = await logOut('ana');
    expect([isDone(), phone()?.active, removals().length, note()]).toEqual([true, false, 2, null]);
  });

  it.each([['first', [{ fails: 'server trouble' as const }, {}]], ['second', [{}, { fails: 'server trouble' as const }]]])('does not stop the other one: %s fails', async (_, rules) => {
    await startWithTwo();
    plan('deactivate ana', ...rules);
    await logOut('ana');
    expect([active(), removals().length, note()]).toEqual([[false, false], 3, null]);
  });

  it.each([[0, 1], [1, 0]])('is settled whatever order the answers come in: %i before %i', async (first, last) => {
    await startWithTwo();
    const gates = [gate(), gate()];
    plan('deactivate ana', { answers: gates[0].opened, fails: 'server trouble' }, { answers: gates[1].opened });
    const { isDone } = await logOut('ana');
    await gates[first].release();
    expect(isDone()).toBe(false);
    await gates[last].release();
    expect([isDone(), active(), note()]).toEqual([true, [false, false], null]);
  });

  it('is not sent again when the server refused it', async () => {
    await startApp();
    plan('deactivate ana', { fails: 'refused' });
    const { isDone } = await logOut('ana');
    expect([isDone(), removals().length, note()?.tokens]).toEqual([true, 1, [one]]);
  });

  it('is tried twice and not for ever', async () => {
    await startApp();
    plan('deactivate ana', { fails: true }, { fails: true }, { fails: true });
    const { isDone } = await logOut('ana', { isConfirmed: false });
    expect([isDone(), removals().length]).toEqual([true, 2]);
  });

  it.each(['nobody', 'ben', 'ana'])('is not sent again after the logout has ended, with %s signed in', async (next) => {
    vi.useFakeTimers();
    await startApp();
    const slow = gate();
    plan('deactivate ana', { answers: slow.opened, fails: 'server trouble' });
    const { isDone } = await logOut('ana', { isConfirmed: false });
    await advance(3000);
    expect(isDone()).toBe(true);
    if (next !== 'nobody') await signIn(next);
    await slow.release();
    await advance(20_000);
    expect(removals()).toEqual(['deactivate ana']);
    expect(phone()?.user).toBe(next === 'ben' ? 'ben' : 'ana');
  });

  it('leaves no token in the messages of the app', async () => {
    fx.storeFails = true;
    await startWithTwo();
    await logOut('ana');
    const written = vi.mocked(console.warn).mock.calls.flat().map(String).join();
    expect(written).toContain('The note about this phone could not be used.');
    expect(written).not.toContain('PushToken');
  });
});

describe('when the phone gets another token', () => {

  it('puts the new one on the list and takes only the old one of the same person off', async () => {
    fx.phones.set('ExponentPushToken[bens]', { user: 'ben', active: true });
    await startApp();
    fx.token = two;
    await comeBack();
    expect([phone(one)?.active, phone(two), app.platform.getCurrentExpoPushToken()]).toEqual([false, { user: 'ana', active: true }, two]);
    expect(phone('ExponentPushToken[bens]')?.active).toBe(true);
    // Settled: the next return only checks.
    fx.requests = [];
    await comeBack();
    expect(fx.requests).toEqual(['refresh ana']);
  });

  it('keeps the old one until the new one is really on the list', async () => {
    await startApp();
    fx.token = two;
    plan('register ana', { fails: true });
    await comeBack();
    expect([phone(one)?.active, phone(two)]).toEqual([true, undefined]);
    await comeBack();
    expect([phone(one)?.active, phone(two)?.active]).toEqual([false, true]);
  });

  it('takes the old one off later when that failed the first time', async () => {
    await startApp();
    fx.token = two;
    plan('deactivate ana', { fails: true });
    await comeBack();
    expect([phone(one)?.active, phone(two)?.active]).toEqual([true, true]);
    await comeBack();
    expect([phone(one)?.active, phone(two)?.active]).toEqual([false, true]);
  });

  it('takes the others off although the server refuses one of them', async () => {
    fx.store.set('fincoach.phone-tokens', JSON.stringify({ userId: 'ana', tokens: ['ExponentPushToken[zero]', two] }));
    fx.phones.set(two, { user: 'ana', active: true });
    plan('deactivate ana', { fails: 'refused' });
    await startApp();
    expect([phone(two)?.active, note()?.tokens]).toEqual([false, ['ExponentPushToken[zero]', one]]);
  });

  it('does not go on with the old ones in the name of the next person', async () => {
    fx.store.set('fincoach.phone-tokens', JSON.stringify({ userId: 'ana', tokens: ['ExponentPushToken[zero]', two] }));
    const slow = gate();
    plan('deactivate ana', { works: slow.opened });
    await startApp();
    expect(sent('deactivate ana')).toBe(1);
    await signIn('ben');
    await slow.release();
    expect(fx.requests.filter((request) => request.startsWith('deactivate'))).toEqual(['deactivate ana']);
    expect(phone()).toEqual({ user: 'ben', active: true });
  });

  it('takes both off at a logout in between', async () => {
    await startApp();
    fx.token = two;
    plan('deactivate ana', { fails: true });
    await comeBack();
    fx.leaving = 'ana';
    await signIn(null);
    await app.removeThisPhone('ana');
    expect([phone(one)?.active, phone(two)?.active]).toEqual([false, false]);
  });

  it('is no business of the next person when the old one could not be taken off', async () => {
    await startApp();
    fx.token = two;
    // Once now, and twice for each token at the logout.
    plan('deactivate ana', ...Array.from({ length: 5 }, () => ({ fails: true })));
    await comeBack();
    await logOut('ana');
    expect(phone(one)).toEqual({ user: 'ana', active: true });
    await signIn('ben');
    await comeBack();
    expect(phone(two)).toEqual({ user: 'ben', active: true });
    expect(sent('deactivate ben')).toBe(0);
  });

  it('goes on with the known one while Expo cannot be reached', async () => {
    await startApp();
    phone()!.active = false;
    fx.slowToken = Promise.reject(new Error('offline'));
    await comeBack();
    expect(phone()).toEqual({ user: 'ana', active: true });
  });

  it('leaves everything as it is while notifications are not allowed', async () => {
    await startApp();
    fx.permission = 'denied';
    fx.token = two;
    fx.requests = [];
    await comeBack();
    expect(fx.requests).toEqual([]);
    expect(fx.dialog).not.toHaveBeenCalled();
    fx.permission = 'granted';
    await comeBack();
    expect([phone(one)?.active, phone(two)?.active]).toEqual([false, true]);
  });
});

describe('tapping a notification', () => {
  const bill = (change: Record<string, unknown> = {}) => ({ id: 'a1', user_id: 'ana', type: 'bill_reminder', reminder_id: 'rent', budget_id: null, savings_goal_id: null, source_data: {}, read_at: null, ...change });
  const url = '/alerts/reminders/manage?id=rent';

  it('opens its page once and marks the alert as read', async () => {
    fx.alerts = [bill()];
    await startApp();
    await tap(tapOn('a1', url));
    expect(fx.push.mock.calls).toEqual([[url]]);
    expect(fx.alerts[0].read_at).not.toBeNull();
  });

  it('opens its page once when it started the app', async () => {
    fx.alerts = [bill()];
    fx.lastTap = tapOn('a1', url);
    await startApp();
    await app.act(async () => { fx.tapListeners.forEach((listener) => listener(tapOn('a1', url))); });
    await wait();
    expect(fx.push.mock.calls).toEqual([[url]]);
  });

  it('is not opened again by the next login or the next start', async () => {
    fx.alerts = [bill()];
    await startApp();
    await tap(tapOn('a1', url));
    await app.act(async () => { screen.unmount(); });
    await startApp();
    await signIn(null);
    await signIn('ana');
    expect(fx.push).toHaveBeenCalledTimes(1);
  });

  it('waits until somebody has signed in', async () => {
    fx.alerts = [bill()];
    fx.session = null;
    await startApp();
    await tap(tapOn('a1', url));
    expect(fx.push).not.toHaveBeenCalled();
    await signIn('ana');
    expect(fx.push.mock.calls).toEqual([[url]]);
  });

  it('opens the inbox when the alert belongs to someone else, or its page is gone', async () => {
    fx.alerts = [bill({ user_id: 'ana' }), bill({ id: 'a2', user_id: 'ben', reminder_id: null })];
    fx.session = { user: { id: 'ben' } };
    await startApp();
    await tap(tapOn('a1', url));
    await tap(tapOn('a2', url));
    expect(fx.push.mock.calls).toEqual([['/alerts'], ['/alerts']]);
    expect(fx.alerts[0].read_at).toBeNull();
  });

  it('opens the inbox when nobody can tell whose alert it is', async () => {
    plan('alerts', { fails: true });
    await startApp();
    await tap(tapOn('a1', url));
    await tap(tapOn(null, url));
    expect(fx.push.mock.calls).toEqual([['/alerts'], ['/alerts']]);
  });

  it('opens the inbox after three seconds, and does not move on when the answer comes later', async () => {
    fx.alerts = [bill()];
    const slow = gate();
    await startApp();
    vi.useFakeTimers();
    plan('alerts', { arrives: slow.opened });
    await tap(tapOn('a1', url));
    await advance(2900);
    expect(fx.push).not.toHaveBeenCalled();
    await advance(100);
    await slow.release();
    expect(fx.push.mock.calls).toEqual([['/alerts']]);
    expect(fx.alerts[0].read_at).not.toBeNull();
  });

  it('goes to the newest one when an older one takes longer, and marks both as read', async () => {
    fx.alerts = [bill(), bill({ id: 'a2', reminder_id: 'gym' })];
    const slow = gate();
    plan('alerts', { answers: slow.opened });
    await startApp();
    await tap(tapOn('a1', url));
    await tap(tapOn('a2', ''));
    await slow.release();
    expect(fx.push.mock.calls).toEqual([['/alerts/reminders/manage?id=gym']]);
    expect(fx.alerts.every((alert) => alert.read_at !== null)).toBe(true);
  });

  it('knows an old tap again after a newer one, but not a new notification about the same bill', async () => {
    fx.alerts = [bill(), bill({ id: 'a2', reminder_id: 'gym' })];
    await startApp();
    await tap(tapOn('a1', url));
    await tap(tapOn('a2', ''));
    await tap(tapOn('a1', url));
    expect(fx.push).toHaveBeenCalledTimes(2);
    await tap(tapOn('a1', url, 'a later push'));
    expect(fx.push).toHaveBeenCalledTimes(3);
  });

  it('opens nothing for the next account', async () => {
    fx.alerts = [bill()];
    const slow = gate();
    plan('alerts', { answers: slow.opened });
    await startApp();
    await tap(tapOn('a1', url));
    await signIn('ben');
    await slow.release();
    expect(fx.push).not.toHaveBeenCalled();
  });

  it('opens two different notifications one after the other', async () => {
    fx.alerts = [bill(), bill({ id: 'a2', reminder_id: 'gym' })];
    await startApp();
    await tap(tapOn('a1', url));
    await tap(tapOn('a2', '/alerts/reminders/manage?id=gym'));
    expect(fx.push).toHaveBeenCalledTimes(2);
  });
});
