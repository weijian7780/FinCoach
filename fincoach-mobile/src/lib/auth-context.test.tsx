import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real provider, the real client setup and the installed Supabase SDK run here. Only the
// network, the phone's storage and native modules are replaced, so a "restart" is a new client
// and a new provider over the same storage.

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Person = 'student-a' | 'student-b';

const fx = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  // A new project for each test: the SDK's lock is shared by name across the whole process.
  project: 0,
  failRead: false,
  failWrite: false,
  failRemove: false,
  secure: new Map<string, string>(),
  failSecure: false,
  failSecureRead: false,
  noteDamaged: false,
  secureDelay: 0,
  slowSecureWrite: 0,
  googleAccount: 'student-b',
  deactivateDevice: vi.fn(),
  clearExport: vi.fn(),
  fetchProfile: vi.fn(),
  ensureProfile: vi.fn(),
  updateProfileRow: vi.fn(),
  runBackup: vi.fn(async () => {}),
}));

vi.mock('@react-native-async-storage/async-storage', () => {
  const remove = async (keys: string[]) => {
    if (fx.failRemove) throw new Error('disk is full');
    keys.forEach((key) => fx.disk.delete(key));
  };
  return {
    default: {
      getItem: async (key: string) => {
        if (fx.failRead) throw new Error('disk is busy');
        return fx.disk.get(key) ?? null;
      },
      setItem: async (key: string, value: string) => {
        if (fx.failWrite) throw new Error('disk is full');
        fx.disk.set(key, value);
      },
      removeItem: (key: string) => remove([key]),
      multiRemove: remove,
    },
  };
});
vi.mock('expo-secure-store', () => {
  const store = async <T,>(job: () => T) => {
    if (fx.secureDelay) await new Promise((done) => setTimeout(done, fx.secureDelay));
    if (fx.failSecure) throw new Error('keystore is broken');
    return job();
  };
  return {
    getItemAsync: (key: string) => store(() => {
      // Android reads a missing entry without its keys, so a damaged one fails and a missing one does not.
      if (fx.failSecureRead || (fx.noteDamaged && fx.secure.has(key))) throw new Error('note cannot be decrypted');
      return fx.secure.get(key) ?? null;
    }),
    setItemAsync: async (key: string, value: string) => {
      if (fx.slowSecureWrite) await new Promise((done) => setTimeout(done, fx.slowSecureWrite));
      return store(() => { fx.secure.set(key, value); });
    },
    deleteItemAsync: (key: string) => store(() => { fx.secure.delete(key); }),
  };
});
vi.mock('react-native-url-polyfill/auto', () => ({}));
vi.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove: () => {} }) } }));
vi.mock('expo-linking', () => ({ createURL: (path: string) => `fincoach:/${path}` }));
vi.mock('expo-auth-session', () => ({ makeRedirectUri: ({ native }: { native: string }) => native }));
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => {} }));
vi.mock('@react-native-google-signin/google-signin', () => ({
  GoogleSignin: {
    configure: () => {},
    hasPlayServices: async () => true,
    signOut: async () => {},
    signIn: async () => ({ type: 'success', data: { idToken: fx.googleAccount, user: { email: `${fx.googleAccount}@example.test` } } }),
  },
}));
vi.mock('@/lib/env', () => ({
  googleAuthWebClientId: 'test.apps.googleusercontent.com',
  isGoogleOAuthConfigured: true,
  isSupabaseConfigured: true,
  supabasePublishableKey: 'test-publishable-key-for-unit-tests',
  get supabaseUrl() { return `https://testproject${fx.project}.supabase.co`; },
}));
vi.mock('@/lib/alerts', () => ({ deactivateDevice: fx.deactivateDevice }));
vi.mock('@/lib/backup-orchestrator', () => ({ runEligibleAutomaticBackup: fx.runBackup }));
vi.mock('@/lib/export-files', () => ({ clearCurrentExportUnlessOwner: fx.clearExport }));
vi.mock('@/lib/profile', () => ({
  ensureProfile: fx.ensureProfile, fetchProfile: fx.fetchProfile, updateProfileRow: fx.updateProfileRow,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sessionKey = () => `sb-testproject${fx.project}-auth-token`;
const profileOf = (id: string, name = id) => ({ id, full_name: name, monthly_allowance: 100, onboarding_completed: true });
const userOf = (id: string) => ({ id, email: `${id}@example.test`, user_metadata: {}, app_metadata: {}, aud: 'authenticated', created_at: '' });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// ---- The pretend Supabase server ----
const okay = (body: unknown = {}): Reply => ({ status: 200, body });
const down: Reply = { status: 503, body: { message: 'Service unavailable' } };
const refused = (status: number, code: string): Reply => ({ status, body: { error_code: code, msg: code } });
let issued = 0;
let requests: string[] = [];
/** Replaces the answer of one endpoint: login, refresh, user or logout. */
let answers: Partial<Record<'login' | 'refresh' | 'user' | 'logout', () => Reply | Promise<Reply>>> = {};

function newSession(person: string) {
  issued += 1;
  return {
    access_token: `access.${person}.${issued}`, refresh_token: `refresh.${person}.${issued}`, token_type: 'bearer',
    expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: userOf(person),
  };
}

async function answer(url: string, init: { headers?: HeadersInit; body?: string } = {}): Promise<Reply> {
  const body = init.body ? JSON.parse(init.body) as Record<string, string> : {};
  if (url.includes('grant_type=refresh_token')) {
    requests.push('refresh');
    return answers.refresh ? answers.refresh() : okay(newSession(body.refresh_token.split('.')[1]));
  }
  if (url.includes('/auth/v1/token')) {
    requests.push('login');
    return answers.login ? answers.login() : okay(newSession(body.id_token ?? body.email.split('@')[0]));
  }
  if (url.includes('/auth/v1/user')) {
    requests.push('user');
    const token = new Headers(init.headers).get('Authorization') ?? '';
    return answers.user ? answers.user() : okay(userOf(token.split('.')[1]));
  }
  if (url.includes('/auth/v1/logout')) {
    requests.push(`logout:${new URL(url).searchParams.get('scope')}`);
    return answers.logout ? answers.logout() : { status: 204 };
  }
  return okay([]);
}

const logouts = () => requests.filter((item) => item.startsWith('logout'));

// ---- The app ----
type Auth = ReturnType<typeof import('@/lib/auth-context')['useAuth']>;
type Client = typeof import('@/lib/supabase')['supabase'];
let renderer: ReactTestRenderer | null = null;
let auth: Auth;
let client: Client;
/** Every pair any screen was ever given, including the moments in between. */
let shown: { session: string | null; profile: string | null }[] = [];

/** Moves time on in small steps: React only draws at the end of each act(), so one long step would
 * hide a screen that was wrong for a few seconds in between. */
async function advance(ms = 0) {
  for (let left = ms; left >= 0; left -= 500) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, 500)); });
    if (left === 0) return;
  }
}

async function start(prepare?: (supabase: Client) => void | Promise<void>) {
  vi.resetModules();
  ({ supabase: client } = await import('@/lib/supabase'));
  await prepare?.(client);
  const { AuthProvider, useAuth } = await import('@/lib/auth-context');
  function Probe() {
    auth = useAuth();
    shown.push({ session: auth.session?.user.id ?? null, profile: auth.profile?.id ?? null });
    return null;
  }
  await act(async () => { renderer = create(<AuthProvider><Probe /></AuthProvider>); });
  await advance();
}

async function close() {
  await act(async () => { renderer?.unmount(); });
  renderer = null;
  vi.clearAllTimers();
}

async function restart() { await close(); await start(); }

/** Starts something a person taps, without waiting for it to finish. */
async function tap<T>(action: () => Promise<T>) {
  const outcome: { done: boolean; value?: T; error?: unknown } = { done: false };
  await act(async () => {
    action().then((value) => { outcome.done = true; outcome.value = value; }, (error) => { outcome.done = true; outcome.error = error; });
    await vi.advanceTimersByTimeAsync(0);
  });
  return outcome;
}

const logIn = (person: Person) => tap(() => auth.signInWithEmail(`${person}@example.test`, 'test-only'));
const logInWithGoogle = (person: Person) => { fx.googleAccount = person; return tap(() => auth.signInWithGoogle()); };
const now = () => ({ session: auth.session?.user.id ?? null, profile: auth.profile?.id ?? null });
const signedOut = { session: null, profile: null };
const pairOf = (person: Person) => ({ session: person, profile: person });
const savedPerson = () => (fx.disk.has(sessionKey()) ? JSON.parse(fx.disk.get(sessionKey())!).user.id : null);

function expireSavedToken() {
  const saved = JSON.parse(fx.disk.get(sessionKey())!);
  fx.disk.set(sessionKey(), JSON.stringify({ ...saved, expires_at: Math.floor(Date.now() / 1000) - 60 }));
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-27T04:00:00Z') });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fx.project += 1;
  fx.disk.clear(); fx.secure.clear();
  fx.failRead = false; fx.failWrite = false; fx.failRemove = false; fx.failSecure = false;
  fx.failSecureRead = false; fx.noteDamaged = false; fx.secureDelay = 0; fx.slowSecureWrite = 0;
  fx.deactivateDevice.mockReset().mockResolvedValue({});
  fx.fetchProfile.mockReset().mockImplementation(async (id: string) => profileOf(id));
  fx.ensureProfile.mockReset().mockImplementation(async (user: { id: string }) => profileOf(user.id));
  fx.updateProfileRow.mockReset().mockImplementation(async (id: string) => ({ data: profileOf(id, 'edited'), error: null }));
  requests = []; answers = {}; shown = [];
  vi.stubGlobal('fetch', async (input: string, init?: { headers?: HeadersInit; body?: string }) => {
    const { status, body = {}, headers } = await answer(String(input), init);
    return {
      ok: status < 400, status, statusText: '', headers: new Headers(headers),
      json: async () => body, text: async () => JSON.stringify(body),
    };
  });
});

afterEach(async () => {
  await close();
  // The rule behind every test here: no screen is ever given one person's profile with another
  // person's session, or any profile while signed out.
  const mixed = shown.filter((pair) => pair.profile && pair.profile !== pair.session);
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers();
  expect(mixed).toEqual([]);
});

describe('one account never sees another account\'s profile', () => {
  it('ignores A\'s slow profile once B has signed in with Google', async () => {
    const slow = deferred<ReturnType<typeof profileOf>>();
    fx.fetchProfile.mockImplementationOnce(() => slow.promise);
    await start();
    await logIn('student-a');
    expect(now()).toEqual(pairOf('student-a'));
    await tap(() => auth.signOut());
    await logInWithGoogle('student-b');
    expect(now()).toEqual(pairOf('student-b'));

    slow.resolve(profileOf('student-a'));
    await advance();
    expect(now()).toEqual(pairOf('student-b'));
  });

  it('ignores A\'s profile from before the logout when A signs in again', async () => {
    const slow = deferred<ReturnType<typeof profileOf>>();
    fx.fetchProfile.mockImplementationOnce(() => slow.promise);
    await start();
    await logIn('student-a');
    await tap(() => auth.signOut());
    fx.ensureProfile.mockImplementation(async () => profileOf('student-a', 'after'));
    fx.fetchProfile.mockImplementation(async () => profileOf('student-a', 'after'));
    await logIn('student-a');
    slow.resolve(profileOf('student-a', 'before'));
    await advance();
    expect(auth.profile?.full_name).toBe('after');
  });

  it('does not show A\'s saved edit to B when the save finishes late', async () => {
    const slow = deferred<{ data: ReturnType<typeof profileOf>; error: null }>();
    fx.updateProfileRow.mockImplementationOnce(() => slow.promise);
    await start();
    await logIn('student-a');
    const save = await tap(() => auth.updateProfile({ full_name: 'edited' }));
    await tap(() => auth.signOut());
    await logIn('student-b');
    slow.resolve({ data: profileOf('student-a', 'edited'), error: null });
    await advance();
    expect(now()).toEqual(pairOf('student-b'));
    // Success would let A's closed screen move B's app to another page.
    expect(save.value).toMatchObject({ ok: false });
  });

  it('never brings back the account a slow start was still reading', async () => {
    const slow = deferred<unknown>();
    await start((supabase) => {
      vi.spyOn(supabase.auth, 'getSession').mockImplementationOnce(() => slow.promise as never);
    });
    await logIn('student-b');
    expect(now()).toEqual(pairOf('student-b'));
    slow.resolve({ data: { session: newSession('student-a') }, error: null });
    await advance();
    expect(now()).toEqual(pairOf('student-b'));
  });

  it('does not pair A\'s session with B when the server confirms a different person', async () => {
    answers.user = () => okay(userOf('student-b'));
    await start();
    await logIn('student-a');
    expect(now()).toEqual(pairOf('student-a'));
  });

  it('drops the old profile at once when an emailed link signs in someone else', async () => {
    await start();
    await logIn('student-a');
    const slow = deferred<ReturnType<typeof profileOf>>();
    fx.fetchProfile.mockImplementationOnce(() => slow.promise);
    await tap(() => client.auth.signInWithPassword({ email: 'student-b@example.test', password: 'test-only' }));
    expect(now()).toEqual({ session: 'student-b', profile: null });
    slow.resolve(profileOf('student-b'));
    await advance();
    expect(now()).toEqual(pairOf('student-b'));
  });

  it('keeps the profile on screen while the same person\'s token is renewed', async () => {
    await start();
    await logIn('student-a');
    shown = [];
    fx.fetchProfile.mockResolvedValue(null);
    await tap(() => client.auth.refreshSession());
    expect(requests).toContain('refresh');
    expect(now()).toEqual(pairOf('student-a'));
    expect(shown.filter((pair) => pair.profile === null)).toEqual([]);
  });
});

describe('switching and offline', () => {
  it('always shows the last person when accounts are switched quickly', async () => {
    await start();
    for (const person of ['student-a', 'student-b', 'student-a', 'student-b'] as const) {
      expect((await logIn(person)).value).toEqual({ ok: true });
      expect(now()).toEqual(pairOf(person));
      await tap(() => auth.signOut());
      expect(now()).toEqual(signedOut);
    }
    await logIn('student-b');
    await advance(60_000);
    expect([now(), savedPerson()]).toEqual([pairOf('student-b'), 'student-b']);
  });

  it('reports a login without a connection, and works once it is back', async () => {
    await start();
    answers.login = () => { throw new TypeError('Network request failed'); };
    expect((await logIn('student-a')).value).toMatchObject({ ok: false });
    expect([now(), savedPerson()]).toEqual([signedOut, null]);
    answers = {};
    expect((await logIn('student-a')).value).toEqual({ ok: true });
    expect(now()).toEqual(pairOf('student-a'));
  });
});

describe('logout removes the saved session', () => {
  beforeEach(() => { fx.disk.set('fincoach.other-setting', 'keep me'); });

  const expectStaysSignedOut = async () => {
    expect(savedPerson()).toBeNull();
    answers = {};
    shown = [];
    await restart();
    await advance(120_000);
    expect(now()).toEqual(signedOut);
    expect(shown.filter((pair) => pair.session)).toEqual([]);
    expect(fx.disk.get('fincoach.other-setting')).toBe('keep me');
    await logIn('student-b');
    expect(now()).toEqual(pairOf('student-b'));
  };

  it('signs out everywhere on a normal logout', async () => {
    await start();
    await logIn('student-a');
    await tap(() => auth.signOut());
    expect(now()).toEqual(signedOut);
    expect(logouts()).toEqual(['logout:global']);
    await expectStaysSignedOut();
  });

  it('still signs this phone out when the server refuses the logout', async () => {
    await start();
    await logIn('student-a');
    answers.logout = () => down;
    const logout = await tap(() => auth.signOut());
    expect(logout.value).toEqual({ ok: true, serverConfirmed: false });
    expect(auth.signOutNotice).toBe(true);
    await expectStaysSignedOut();
  });

  it('stays signed out after a restart when the token had expired and could not be renewed', async () => {
    await start();
    await logIn('student-a');
    expireSavedToken();
    answers = { refresh: () => down, logout: () => down, user: () => down };
    const logout = await tap(() => auth.signOut());
    await advance(60_000);
    expect(logout.done).toBe(true);
    expect(now()).toEqual(signedOut);
    await expectStaysSignedOut();
  });

  it('hides the person\'s screens at once, before the server answers', async () => {
    await start();
    await logIn('student-a');
    const slow = deferred<Reply>();
    answers.logout = () => slow.promise;
    const logout = await tap(() => auth.signOut());
    expect(logout.done).toBe(false);
    expect(now()).toEqual(signedOut);
    expect(auth.signOutStatus).toBe('working');
    slow.resolve({ status: 204 });
    await advance();
    expect(logout.value).toEqual({ ok: true, serverConfirmed: true });
    expect(auth.signOutStatus).toBe('idle');
    expect(auth.signOutNotice).toBe(false);
  });

  it('says so when the saved session cannot be removed, and finishes on a second try', async () => {
    await start();
    await logIn('student-a');
    fx.failRemove = true;
    const logout = await tap(() => auth.signOut());
    await advance(60_000);
    expect(logout.error).toBeUndefined();
    expect(logout.value).toEqual({ ok: false });
    expect(auth.signOutStatus).toBe('failed');
    expect(now()).toEqual(signedOut);

    // Reading again while the old session is still on the phone must not reopen it.
    await tap(() => auth.refreshProfile());
    await tap(() => client.auth.refreshSession());
    expect(now()).toEqual(signedOut);

    fx.failRemove = false;
    const retry = await tap(() => auth.signOut());
    await advance(60_000);
    expect(retry.value).toMatchObject({ ok: true });
    expect(auth.signOutStatus).toBe('idle');
    await expectStaysSignedOut();
  });

  describe('when the app closes before logout has finished', () => {
    const neverShown = (person: Person) => expect(shown.filter((pair) => pair.session === person)).toEqual([]);

    it('does not reopen the account while the phone still cannot remove the session', async () => {
      await start();
      await logIn('student-a');
      fx.failRemove = true;
      await tap(() => auth.signOut());
      await advance(60_000);
      expect(savedPerson()).toBe('student-a');

      shown = [];
      await restart();
      await advance(60_000);
      neverShown('student-a');
      expect(auth.loading).toBe(false);
      expect(auth.signOutStatus).toBe('failed');
      await restart();
      await advance(60_000);
      neverShown('student-a');

      fx.failRemove = false;
      const retry = await tap(() => auth.signOut());
      await advance(60_000);
      expect(retry.value).toMatchObject({ ok: true });
      expect(auth.signOutStatus).toBe('idle');
      await expectStaysSignedOut();
    });

    it('finishes the logout by itself once the phone can remove the session', async () => {
      await start();
      await logIn('student-a');
      fx.failRemove = true;
      await tap(() => auth.signOut());
      await advance(60_000);
      fx.failRemove = false;
      requests = [];
      shown = [];
      await restart();
      await advance(1_000);
      neverShown('student-a');
      expect(logouts()).toEqual(['logout:global']);
      expect(auth.signOutStatus).toBe('idle');
      expect(auth.loading).toBe(false);
      await expectStaysSignedOut();
    });

    it('finishes a logout that was cut off halfway', async () => {
      const { setCurrentExpoPushToken } = await startWithPushToken();
      await logIn('student-a');
      setCurrentExpoPushToken('push-token');
      fx.deactivateDevice.mockImplementation(() => new Promise(() => {}));
      const logout = await tap(() => auth.signOut());
      expect(logout.done).toBe(false);
      expect(savedPerson()).toBe('student-a');
      shown = [];
      await restart();
      await advance(1_000);
      neverShown('student-a');
      await expectStaysSignedOut();
    });

    it.each([
      ['main storage', () => { fx.failWrite = true; }],
      ['secure storage', () => { fx.failSecure = true; }],
    ])('remembers the logout even when the %s cannot be written', async (_case, breakIt) => {
      await start();
      await logIn('student-a');
      fx.failRemove = true;
      breakIt();
      await tap(() => auth.signOut());
      await advance(60_000);
      expect(auth.signOutStatus).toBe('failed');
      shown = [];
      await restart();
      await advance(60_000);
      neverShown('student-a');
      expect(auth.signOutStatus).toBe('failed');
    });

    it('waits for the storage instead of guessing when it cannot be read at the next start', async () => {
      await start();
      await logIn('student-a');
      fx.failRemove = true;
      fx.failSecure = true;
      await tap(() => auth.signOut());
      await advance(60_000);
      fx.failRead = true;
      shown = [];
      await restart();
      await advance(10_000);
      expect(auth.loading).toBe(true);
      fx.failRead = false; fx.failRemove = false; fx.failSecure = false;
      await advance(60_000);
      neverShown('student-a');
      await expectStaysSignedOut();
    });

    it('also removes a saved session that is damaged', async () => {
      await start();
      await logIn('student-a');
      fx.failRemove = true;
      await tap(() => auth.signOut());
      await advance(60_000);
      fx.failRemove = false;
      fx.disk.set(sessionKey(), '{"access_token":"cut of');
      await restart();
      await advance(1_000);
      expect(auth.loading).toBe(false);
      expect(now()).toEqual(signedOut);
      expect(fx.disk.has(sessionKey())).toBe(false);
    });

    it('leaves the next login alone, also when it is the same person', async () => {
      await start();
      await logIn('student-a');
      fx.failRemove = true;
      await tap(() => auth.signOut());
      await advance(60_000);
      fx.failRemove = false;
      await restart();
      await advance(1_000);
      await logIn('student-a');
      await restart();
      await advance(1_000);
      expect(now()).toEqual(pairOf('student-a'));
    });

    it('does not sign B out because of an old note about A', async () => {
      await start();
      await logIn('student-a');
      fx.failRemove = true;
      await tap(() => auth.signOut());
      await advance(60_000);
      fx.failRemove = false;
      // Someone else's session has replaced A's in the meantime, for example from an emailed link.
      fx.disk.set(sessionKey(), JSON.stringify(newSession('student-b')));
      await restart();
      await advance(1_000);
      expect(now()).toEqual(pairOf('student-b'));
      expect(savedPerson()).toBe('student-b');
    });
  });

  describe('when only the secure storage holds the logout note', () => {
    const neverShown = (person: Person) => expect(shown.filter((pair) => pair.session === person)).toEqual([]);
    /** The main storage is full: nothing can be written or removed there. */
    const logOutOnFullDisk = async () => {
      await start();
      await logIn('student-a');
      fx.failWrite = true; fx.failRemove = true;
      await tap(() => auth.signOut());
      await advance(60_000);
      expect([savedPerson(), auth.signOutStatus]).toEqual(['student-a', 'failed']);
      shown = [];
    };
    const diskWorksAgain = () => { fx.failWrite = false; fx.failRemove = false; };

    it.each([2_500, 8_000])('waits for the note when the secure storage needs %i ms', async (delay) => {
      await logOutOnFullDisk();
      fx.secureDelay = delay;
      await restart();
      await advance(120_000);
      neverShown('student-a');
      expect(auth.signOutStatus).toBe('failed');
      diskWorksAgain();
      const retry = await tap(() => auth.signOut());
      await advance(60_000);
      expect(retry.value).toMatchObject({ ok: true });
      fx.secureDelay = 0;
      await expectStaysSignedOut();
    });

    it('does not take one failed read for "no note"', async () => {
      await logOutOnFullDisk();
      diskWorksAgain();
      fx.failSecureRead = true;
      await restart();
      await advance(1_000);
      neverShown('student-a');
      expect(auth.loading).toBe(true);
      fx.failSecureRead = false;
      await advance(20_000);
      neverShown('student-a');
      expect([auth.loading, auth.signOutStatus]).toEqual([false, 'idle']);
      await expectStaysSignedOut();
    });

    it('asks the person when the note stays unreadable, and a check again finishes the logout', async () => {
      await logOutOnFullDisk();
      diskWorksAgain();
      fx.failSecureRead = true;
      await restart();
      await advance(30_000);
      neverShown('student-a');
      expect(auth.signOutStatus).toBe('unchecked');
      expect(savedPerson()).toBe('student-a');

      fx.failSecureRead = false;
      await act(async () => { auth.checkSignOutAgain(); });
      await advance(5_000);
      neverShown('student-a');
      expect(auth.signOutStatus).toBe('idle');
      await expectStaysSignedOut();
    });

    it.each([['fails', () => { fx.failSecureRead = true; }], ['never answers', () => { fx.secureDelay = 10_000_000; }]])(
      'lets the person sign out and in again when the secure storage always %s', async (_case, breakIt) => {
        await logOutOnFullDisk();
        diskWorksAgain();
        breakIt();
        await restart();
        await advance(60_000);
        expect(auth.signOutStatus).toBe('unchecked');
        const out = await tap(() => auth.signOut());
        await advance(20_000);
        expect(out.value).toMatchObject({ ok: true });
        expect([savedPerson(), auth.loading, auth.signOutStatus]).toEqual([null, false, 'idle']);
        neverShown('student-a');

        const login = await logIn('student-a');
        await advance(20_000);
        expect(login.value).toEqual({ ok: true });
        await advance(120_000);
        expect([now(), auth.signOutStatus]).toEqual([pairOf('student-a'), 'idle']);
      });

    it('keeps a sign out from that page when the app is closed halfway', async () => {
      await logOutOnFullDisk();
      diskWorksAgain();
      fx.secure.clear();
      fx.failSecureRead = true;
      await restart();
      await advance(30_000);
      expect(auth.signOutStatus).toBe('unchecked');
      answers.logout = () => new Promise(() => {});
      await tap(() => auth.signOut());
      expect(savedPerson()).toBe('student-a');
      expect([...fx.disk.keys()]).toContain('fincoach.pending-sign-out');
    });
  });

  it.each<[string, boolean, () => void]>([
    ['works', false, () => {}],
    ['failed during the login', true, () => {}],
    ['is slow at the next start', false, () => { fx.secureDelay = 8_000; }],
    ['failed during the login and is slow at the next start', true, () => { fx.secureDelay = 8_000; }],
    ['failed during the login and cannot decrypt the note at the next start', true, () => { fx.noteDamaged = true; }],
    ['failed during the login and fails every read at the next start', true, () => { fx.failSecureRead = true; }],
    ['failed during the login and fails altogether at the next start', true, () => { fx.failSecure = true; }],
    ['fails altogether at the next start', false, () => { fx.failSecure = true; }],
    ...[false, true].flatMap((failedAtLogin) => [100, 2_500, 5_000, 30_000, 10_000_000].map((delay) => (
      [`${failedAtLogin ? 'failed during the login and ' : ''}needs ${delay} ms at the next start`, failedAtLogin, () => { fx.secureDelay = delay; }] as [string, boolean, () => void]
    ))),
  ])('keeps a logout on a full disk when the secure storage %s', async (_case, failedAtLogin, nextStart) => {
    await start();
    fx.failSecure = failedAtLogin;
    await logIn('student-a');
    fx.failSecure = false;
    fx.failWrite = true; fx.failRemove = true;
    await tap(() => auth.signOut());
    await advance(60_000);
    expect([auth.signOutStatus, fx.secure.get('fincoach.pending-sign-out')]).toEqual(['failed', 'global:student-a']);
    nextStart();
    shown = [];
    await restart();
    await advance(60_000);
    expect(shown.filter((pair) => pair.session)).toEqual([]);
    expect(['failed', 'unchecked']).toContain(auth.signOutStatus);

    // Once the phone works again the logout can be finished, by itself or from the page on screen.
    fx.failWrite = false; fx.failRemove = false; fx.failSecure = false; fx.failSecureRead = false;
    fx.noteDamaged = false; fx.secureDelay = 0;
    await tap(() => auth.signOut());
    await advance(60_000);
    expect([savedPerson(), auth.signOutStatus]).toEqual([null, 'idle']);
    expect(shown.filter((pair) => pair.session)).toEqual([]);
  });

  it('finishes by itself when reading the note takes 30 seconds', async () => {
    await start();
    await logIn('student-a');
    fx.failWrite = true; fx.failRemove = true;
    await tap(() => auth.signOut());
    await advance(60_000);
    fx.failWrite = false; fx.failRemove = false;
    fx.secureDelay = 30_000;
    shown = [];
    await restart();
    await advance(75_000);
    expect(shown.filter((pair) => pair.session)).toEqual([]);
    expect([savedPerson(), auth.signOutStatus]).toEqual([null, 'idle']);
  });

  describe('a sign out from the page that asks about the last one', () => {
    const openThatPage = async () => {
      await start();
      await logIn('student-a');
      fx.failSecureRead = true;
      await restart();
      await advance(5_000);
      expect(auth.signOutStatus).toBe('unchecked');
      fx.failSecureRead = false;
      shown = [];
    };
    const neverOpened = () => expect(shown.filter((pair) => pair.session)).toEqual([]);

    it('is not undone by a check that was still running', async () => {
      await openThatPage();
      fx.secureDelay = 3_000;
      await advance(6_000);
      answers.logout = () => new Promise((done) => setTimeout(() => done({ status: 204 }), 6_000));
      await tap(() => auth.signOut());
      await advance(60_000);
      neverOpened();
      expect([savedPerson(), auth.signOutStatus, auth.loading]).toEqual([null, 'idle', false]);
    });

    it('is not forgotten when the main storage could not be read at that moment', async () => {
      await openThatPage();
      fx.failRead = true;
      const out = await tap(() => auth.signOut());
      await advance(30_000);
      expect([out.value, auth.signOutStatus]).toEqual([{ ok: false }, 'failed']);
      fx.failRead = false;
      await advance(120_000);
      neverOpened();
      expect(auth.signOutStatus).toBe('failed');
      await tap(() => auth.signOut());
      await advance(30_000);
      expect([savedPerson(), auth.signOutStatus]).toEqual([null, 'idle']);
    });
  });

  describe('someone who did not sign out', () => {
    it('is let in by itself after the secure storage failed once', async () => {
      await start();
      await logIn('student-a');
      requests = [];
      fx.failSecureRead = true;
      await restart();
      await advance(1_000);
      expect(now()).toEqual(signedOut);
      fx.failSecureRead = false;
      await advance(20_000);
      expect([now(), auth.signOutStatus]).toEqual([pairOf('student-a'), 'idle']);
      expect(logouts()).toEqual([]);
    });

    it('has to log in again, but is never locked out, when the secure storage never works', async () => {
      // The phone cannot tell this from a logout note it fails to read, so it must not guess.
      fx.failSecure = true;
      await start();
      await advance(1_000);
      expect([auth.loading, auth.signOutStatus]).toEqual([false, 'idle']);
      await logIn('student-a');
      for (let day = 0; day < 2; day += 1) {
        await restart();
        await advance(5_000);
        expect([now(), auth.signOutStatus, savedPerson()]).toEqual([signedOut, 'unchecked', 'student-a']);
        await tap(() => auth.signOut());
        expect((await logIn('student-a')).value).toEqual({ ok: true });
        expect([now(), auth.signOutStatus]).toEqual([pairOf('student-a'), 'idle']);
      }
      // Once it works, the next start opens normally again.
      fx.failSecure = false;
      await restart();
      await advance(1_000);
      expect([now(), auth.signOutStatus]).toEqual([pairOf('student-a'), 'idle']);
    });

    it('stays signed in when a slow note is written after the logout it belonged to', async () => {
      await start();
      await logIn('student-a');
      fx.slowSecureWrite = 6_000;
      await tap(() => auth.signOut());
      await advance(5_000);
      expect(auth.signOutStatus).toBe('idle');
      await logIn('student-a');
      await advance(30_000);
      expect(now()).toEqual(pairOf('student-a'));
      await restart();
      await advance(1_000);
      expect(now()).toEqual(pairOf('student-a'));
    });
  });

  describe('the kind of logout', () => {
    const serverEndsSessionOnFullDisk = async () => {
      await start();
      await logIn('student-a');
      fx.failRemove = true;
      answers.user = () => refused(403, 'user_not_found');
      requests = [];
      await tap(() => auth.refreshProfile());
      await advance(60_000);
      expect(auth.signOutStatus).toBe('failed');
      fx.failRemove = false;
    };
    const onlyThisPhone = () => {
      expect(logouts().length).toBeGreaterThan(0);
      expect(logouts().filter((item) => item !== 'logout:local')).toEqual([]);
      expect([auth.sessionEnded, auth.signOutNotice, auth.signOutStatus]).toEqual([true, false, 'idle']);
      expect(savedPerson()).toBeNull();
    };

    it('stays local when the clean-up of an ended session is tried again', async () => {
      await serverEndsSessionOnFullDisk();
      await tap(() => auth.signOut());
      await advance(60_000);
      onlyThisPhone();
    });

    it('stays local when that clean-up is finished after a restart', async () => {
      await serverEndsSessionOnFullDisk();
      await restart();
      await advance(60_000);
      onlyThisPhone();
    });

    it('stays global when the person asked to sign out, also on a second try', async () => {
      await start();
      await logIn('student-a');
      fx.failRemove = true;
      await tap(() => auth.signOut());
      await advance(60_000);
      fx.failRemove = false;
      requests = [];
      await tap(() => auth.signOut());
      await advance(60_000);
      expect(logouts()).toEqual(['logout:global']);
      // The next logout is a new one, whatever the last one was.
      await logIn('student-b');
      requests = [];
      await tap(() => auth.signOut());
      expect(logouts()).toEqual(['logout:global']);
    });

    it('reads a note from before the kind was written down as a logout the person asked for', async () => {
      await start();
      await logIn('student-a');
      await close();
      fx.disk.set('fincoach.pending-sign-out', 'student-a');
      requests = [];
      await start();
      await advance(1_000);
      expect(logouts()).toEqual(['logout:global']);
      expect(savedPerson()).toBeNull();
    });
  });

  it('does not claim success when the storage cannot be read during the logout', async () => {
    await start();
    await logIn('student-a');
    fx.failRead = true;
    const logout = await tap(() => auth.signOut());
    await advance(60_000);
    expect(logout.value).toEqual({ ok: false });
    expect(auth.signOutStatus).toBe('failed');
    expect(now()).toEqual(signedOut);
    fx.failRead = false;
    await advance(10_000);
    const retry = await tap(() => auth.signOut());
    await advance(60_000);
    expect(retry.value).toMatchObject({ ok: true });
    await expectStaysSignedOut();
  });

  it('remembers that the server confirmed when only the phone needed a second try', async () => {
    await start();
    await logIn('student-a');
    fx.failRemove = true;
    const logout = await tap(() => auth.signOut());
    await advance(60_000);
    expect(logout.value).toEqual({ ok: false });
    expect(logouts()).toContain('logout:global');
    fx.failRemove = false;
    answers.logout = () => refused(403, 'session_not_found');
    const retry = await tap(() => auth.signOut());
    await advance(60_000);
    expect(retry.value).toEqual({ ok: true, serverConfirmed: true });
    expect(auth.signOutNotice).toBe(false);
  });

  it.each([401, 403, 404])('does not claim other devices are signed out when the server answers %i', async (status) => {
    await start();
    await logIn('student-a');
    answers.logout = () => refused(status, 'bad_jwt');
    const logout = await tap(() => auth.signOut());
    expect(logout.value).toEqual({ ok: true, serverConfirmed: false });
    expect(auth.signOutNotice).toBe(true);
    await expectStaysSignedOut();
  });

  it('does not claim it either when there was no session left to send', async () => {
    await start();
    await logIn('student-a');
    fx.disk.delete(sessionKey());
    const logout = await tap(() => auth.signOut());
    expect(logouts()).toEqual([]);
    expect(logout.value).toEqual({ ok: true, serverConfirmed: false });
  });

  it('treats repeated taps as one logout', async () => {
    const { setCurrentExpoPushToken } = await startWithPushToken();
    await logIn('student-a');
    setCurrentExpoPushToken('push-token');
    await tap(() => Promise.all([auth.signOut(), auth.signOut(), auth.signOut()]));
    expect(fx.deactivateDevice).toHaveBeenCalledTimes(1);
    expect(logouts()).toEqual(['logout:global']);
    await expectStaysSignedOut();
  });

  it('is not undone by a token renewal that was already running', async () => {
    await start();
    await logIn('student-a');
    const slow = deferred<Reply>();
    answers.refresh = () => slow.promise;
    await tap(() => client.auth.refreshSession());
    const logout = await tap(() => auth.signOut());
    expect(now()).toEqual(signedOut);
    slow.resolve(okay(newSession('student-a')));
    await advance(60_000);
    expect(logout.done).toBe(true);
    expect(now()).toEqual(signedOut);
    await expectStaysSignedOut();
  });

  it('finishes without a stuck connection, and that connection cannot sign B out later', async () => {
    await start();
    await logIn('student-a');
    const stuck = deferred<Reply>();
    answers.refresh = () => stuck.promise;
    await tap(() => client.auth.refreshSession());
    const logout = await tap(() => auth.signOut());
    await advance(15_000);
    expect(logout.value).toEqual({ ok: true, serverConfirmed: false });
    expect(savedPerson()).toBeNull();

    const login = await logIn('student-b');
    expect(login.done).toBe(false);
    stuck.resolve(okay(newSession('student-a')));
    await advance(1_000);
    expect(login.value).toEqual({ ok: true });
    await advance(120_000);
    expect(now()).toEqual(pairOf('student-b'));
    expect(savedPerson()).toBe('student-b');
  });

  it('tells the person to try again when the last logout is still stuck', async () => {
    await start();
    await logIn('student-a');
    const stuck = deferred<Reply>();
    answers.refresh = () => stuck.promise;
    await tap(() => client.auth.refreshSession());
    await tap(() => auth.signOut());
    await advance(15_000);
    const login = await logIn('student-b');
    await advance(60_000);
    expect(login.value).toMatchObject({ ok: false });
    expect(requests.filter((item) => item === 'login')).toHaveLength(1);
    stuck.resolve(down);
    await advance(60_000);
  });

  async function startWithPushToken() {
    await start();
    return import('@/lib/notification-platform');
  }

  it.each([
    ['fails', async () => { throw new Error('offline'); }],
    ['never answers', () => new Promise(() => {})],
  ])('still completes when removing this phone from notifications %s', async (_case, deactivate) => {
    const { getCurrentExpoPushToken, setCurrentExpoPushToken } = await startWithPushToken();
    await logIn('student-a');
    setCurrentExpoPushToken('push-token');
    fx.deactivateDevice.mockImplementation(deactivate as never);
    const logout = await tap(() => auth.signOut());
    await advance(10_000);
    expect(logout.done).toBe(true);
    expect(fx.deactivateDevice).toHaveBeenCalledWith('push-token');
    expect(getCurrentExpoPushToken()).toBeNull();
    expect(fx.clearExport).toHaveBeenLastCalledWith(null);
    await expectStaysSignedOut();
  });

  it('uses the same storage key as the installed SDK does by default', async () => {
    await start();
    const { authStorageKey } = await import('@/lib/supabase');
    const { createClient } = await import('@supabase/supabase-js');
    const byDefault = new Map<string, string>();
    const plain = createClient(`https://testproject${fx.project}.supabase.co`, 'test-publishable-key-for-unit-tests', {
      auth: {
        autoRefreshToken: false,
        storage: {
          getItem: (key) => byDefault.get(key) ?? null,
          setItem: (key, value) => { byDefault.set(key, value); },
          removeItem: (key) => { byDefault.delete(key); },
        },
      },
    });
    await tap(() => plain.auth.signInWithPassword({ email: 'student-a@example.test', password: 'test-only' }));
    expect([...byDefault.keys()]).toEqual([authStorageKey]);
    expect(authStorageKey).toBe(sessionKey());
  });
});

describe('when the phone cannot save', () => {
  it('keeps using a renewed session and saves it as soon as the phone can', async () => {
    await start();
    await logIn('student-a');
    const before = JSON.parse(fx.disk.get(sessionKey())!).refresh_token;
    fx.failWrite = true;
    const renewal = await tap(() => client.auth.refreshSession());
    await advance(1_000);
    const renewed = renewal.value?.data.session?.refresh_token;
    expect(renewed).toBeTruthy();
    expect(renewed).not.toBe(before);
    expect(now()).toEqual(pairOf('student-a'));
    // The old token no longer works on the server, so the new one must not be lost.
    expect((await client.auth.getSession()).data.session?.refresh_token).toBe(renewed);
    expect(JSON.parse(fx.disk.get(sessionKey())!).refresh_token).toBe(before);

    fx.failWrite = false;
    await tap(() => client.auth.getSession());
    expect(JSON.parse(fx.disk.get(sessionKey())!).refresh_token).toBe(renewed);
    await restart();
    await advance(1_000);
    expect(now()).toEqual(pairOf('student-a'));
  });

  it('does not bring back a renewed session that was never saved after a logout', async () => {
    await start();
    await logIn('student-a');
    fx.failWrite = true;
    await tap(() => client.auth.refreshSession());
    const logout = await tap(() => auth.signOut());
    await advance(1_000);
    expect(logout.value).toMatchObject({ ok: true });
    fx.failWrite = false;
    expect((await client.auth.getSession()).data.session).toBeNull();
    await advance(120_000);
    expect([now(), savedPerson()]).toEqual([signedOut, null]);
  });

  it('drops an unsaved renewed session when the server ends it', async () => {
    await start();
    await logIn('student-a');
    fx.failWrite = true;
    await tap(() => client.auth.refreshSession());
    answers.user = () => refused(403, 'session_not_found');
    await tap(() => auth.refreshProfile());
    await advance(1_000);
    expect([now(), auth.sessionEnded]).toEqual([signedOut, true]);
    expect((await client.auth.getSession()).data.session).toBeNull();
  });

  it('leaves nothing behind when a logout overlaps with saving the renewed session', async () => {
    await start();
    await logIn('student-a');
    fx.failWrite = true;
    await tap(() => client.auth.refreshSession());
    const { removeStoredSession } = await import('@/lib/supabase');
    const read = client.auth.getSession();
    await tap(() => removeStoredSession());
    await read;
    fx.failWrite = false;
    expect((await client.auth.getSession()).data.session).toBeNull();
    expect(savedPerson()).toBeNull();
  });

  it.each([
    ['email', () => logIn('student-a')], ['Google', () => logInWithGoogle('student-a')],
  ])('does not pretend that a new %s login worked, and lets the person try again', async (_case, attempt) => {
    await start();
    fx.failWrite = true;
    const failed = await attempt();
    expect(failed.value ?? { ok: false }).toMatchObject({ ok: false });
    expect(JSON.stringify(failed.value ?? '')).not.toContain('disk is full');
    expect([now(), savedPerson()]).toEqual([signedOut, null]);
    fx.failWrite = false;
    expect((await attempt()).value).toEqual({ ok: true });
    expect(now()).toEqual(pairOf('student-a'));
  });
});

describe('a session that ended by itself', () => {
  const endWhileOpen = async () => {
    expireSavedToken();
    answers.refresh = () => refused(400, 'refresh_token_not_found');
    await tap(() => client.auth.getSession());
    await advance(1_000);
  };

  it('is told apart from a logout when the token can no longer be renewed', async () => {
    await start();
    await logIn('student-a');
    expect(auth.sessionEnded).toBe(false);
    await endWhileOpen();
    expect(now()).toEqual(signedOut);
    expect(auth.sessionEnded).toBe(true);

    answers = {};
    await logIn('student-b');
    expect(auth.sessionEnded).toBe(false);
    await tap(() => auth.signOut());
    expect(now()).toEqual(signedOut);
    expect(auth.sessionEnded).toBe(false);
  });

  it.each(['session_not_found', 'session_expired', 'user_not_found'])('is noticed when the server answers %s', async (code) => {
    await start();
    await logIn('student-a');
    answers.user = () => refused(403, code);
    await tap(() => auth.refreshProfile());
    await advance(20_000);
    expect(now()).toEqual(signedOut);
    expect(auth.sessionEnded).toBe(true);
    expect(auth.signOutNotice).toBe(false);
  });

  it.each([
    ['before the first screen', 5_000], ['after the first screen', 0],
  ])('is noticed when it ended while the app was closed, and the server says so %s', async (_case, headStart) => {
    await start();
    await logIn('student-a');
    await close();
    expireSavedToken();
    answers.refresh = () => refused(400, 'refresh_token_not_found');
    await start(async () => { await vi.advanceTimersByTimeAsync(headStart); });
    await advance(1_000);
    expect(now()).toEqual(signedOut);
    expect(auth.sessionEnded).toBe(true);
  });

  it('is not reported to a visitor, after a logout, or on a temporary error', async () => {
    await start();
    expect(auth.sessionEnded).toBe(false);
    await logIn('student-a');
    answers.user = () => down;
    await tap(() => auth.refreshProfile());
    expect(auth.sessionEnded).toBe(false);
    answers = {};
    await tap(() => auth.signOut());
    await restart();
    expect(auth.sessionEnded).toBe(false);
  });
});

describe('a temporary error never signs the person out', () => {
  it('keeps the account when the server is rate limiting, then recovers', async () => {
    fx.fetchProfile.mockRejectedValue(new Error('offline'));
    answers.user = () => refused(429, 'over_request_rate_limit');
    await start();
    await logIn('student-a');
    expect(now()).toEqual({ session: 'student-a', profile: null });
    expect(logouts()).toEqual([]);
    expect(savedPerson()).toBe('student-a');

    answers = {};
    await tap(() => auth.refreshProfile());
    expect(now()).toEqual(pairOf('student-a'));
  });

  it.each([
    ['the server is down', () => down],
    ['the request times out', () => refused(408, 'request_timeout')],
    ['the phone is offline', () => { throw new TypeError('Network request failed'); }],
    ['the reason is unclear', () => refused(403, 'bad_jwt')],
  ])('keeps the account when %s', async (_case, reply) => {
    await start();
    await logIn('student-a');
    answers.user = reply;
    await tap(() => auth.refreshProfile());
    expect(now()).toEqual(pairOf('student-a'));
    expect(logouts()).toEqual([]);
    expect(savedPerson()).toBe('student-a');
  });

  it.each([
    ['is limiting requests', () => refused(429, 'over_request_rate_limit')], ['cannot check the session', () => down],
  ])('still opens the app with its profile when it starts while the server %s', async (_case, reply) => {
    await start();
    await logIn('student-a');
    answers.user = reply;
    await restart();
    await advance(1_000);
    expect(auth.loading).toBe(false);
    expect(now()).toEqual(pairOf('student-a'));
    expect(logouts()).toEqual([]);
  });

  it('keeps the account when the app opens offline with an expired token, then recovers', async () => {
    await start();
    await logIn('student-a');
    await close();
    expireSavedToken();
    answers = { refresh: () => down, user: () => down };
    fx.fetchProfile.mockRejectedValue(new Error('offline'));
    shown = [];
    await start();
    await advance(60_000);
    expect(auth.loading).toBe(false);
    expect(now()).toEqual({ session: 'student-a', profile: null });
    expect(savedPerson()).toBe('student-a');
    expect(logouts()).toEqual([]);

    answers = {};
    await advance(90_000);
    await tap(() => auth.refreshProfile());
    await advance();
    expect(now()).toEqual(pairOf('student-a'));
  });

  it.each([
    ['is limiting requests', 429, 'over_request_rate_limit'], ['takes too long', 408, 'request_timeout'],
  ])('keeps the account when an expired token cannot be renewed because the server %s', async (_case, status, code) => {
    await start();
    await logIn('student-a');
    expireSavedToken();
    requests = [];
    answers.refresh = () => refused(status, code);
    await tap(() => auth.refreshProfile());
    await advance(50_000);
    expect(now()).toEqual(pairOf('student-a'));
    expect(savedPerson()).toBe('student-a');
    // The SDK repeats a failed renewal within seconds; a busy server must not feel that.
    expect(requests.filter((item) => item === 'refresh')).toHaveLength(1);

    answers = {};
    await advance(90_000);
    await tap(() => auth.refreshProfile());
    expect(requests.filter((item) => item === 'refresh')).toHaveLength(2);
    expect(now()).toEqual(pairOf('student-a'));
    expect((await client.auth.getSession()).data.session?.user.id).toBe('student-a');
  });

  it('does not hold the app up when the token still works while renewals are limited', async () => {
    await start();
    await logIn('student-a');
    const saved = JSON.parse(fx.disk.get(sessionKey())!);
    fx.disk.set(sessionKey(), JSON.stringify({ ...saved, expires_at: Math.floor(Date.now() / 1000) + 60 }));
    answers.refresh = () => refused(429, 'over_request_rate_limit');
    const read = await tap(() => client.auth.getSession());
    expect(read.value?.data.session?.user.id).toBe('student-a');
  });

  it('still signs out when the server rejects the renewal itself', async () => {
    await start();
    await logIn('student-a');
    expireSavedToken();
    answers.refresh = () => refused(400, 'refresh_token_not_found');
    await tap(() => auth.refreshProfile());
    await advance(20_000);
    expect(now()).toEqual(signedOut);
    expect(savedPerson()).toBeNull();
  });

  it('waits instead of showing the signed-out pages when the phone\'s storage cannot be read yet', async () => {
    await start();
    await logIn('student-a');
    await close();
    fx.failRead = true;
    await start();
    await advance(1_000);
    expect(auth.loading).toBe(true);
    fx.failRead = false;
    await advance(60_000);
    expect(auth.loading).toBe(false);
    expect(now()).toEqual(pairOf('student-a'));
  });

  it.each([
    ['session_not_found', 403], ['session_expired', 403], ['user_not_found', 403],
  ])('does sign out when the server confirms %s', async (code, status) => {
    await start();
    await logIn('student-a');
    answers.user = () => refused(status, code);
    await tap(() => auth.refreshProfile());
    await advance(20_000);
    expect(now()).toEqual(signedOut);
    expect(savedPerson()).toBeNull();
    expect(logouts()).not.toContain('logout:global');
  });

  it('does not sign B out when A\'s rejection arrives late', async () => {
    await start();
    await logIn('student-a');
    const slow = deferred<unknown>();
    vi.spyOn(client.auth, 'getUser').mockImplementationOnce(() => slow.promise as never);
    await tap(() => auth.refreshProfile());
    await tap(() => auth.signOut());
    await logIn('student-b');
    requests = [];
    slow.resolve({ data: { user: null }, error: { name: 'AuthApiError', status: 403, code: 'user_not_found' } });
    await advance(20_000);
    expect(logouts()).toEqual([]);
    expect(now()).toEqual(pairOf('student-b'));
    expect(savedPerson()).toBe('student-b');
  });
});

describe('an old answer never replaces a newer saved profile', () => {
  const allowance = (amount: number, id = 'student-a') => ({ ...profileOf(id), monthly_allowance: amount });
  const saved = (row: unknown) => ({ data: row, error: null });

  it('ignores a profile read that started before a save', async () => {
    await start();
    await logIn('student-a');
    const slowRefresh = deferred<ReturnType<typeof profileOf>>();
    const slowRenewal = deferred<ReturnType<typeof profileOf>>();
    fx.ensureProfile.mockImplementationOnce(() => slowRefresh.promise);
    fx.fetchProfile.mockImplementationOnce(() => slowRenewal.promise);
    await tap(() => auth.refreshProfile());
    await tap(() => client.auth.refreshSession());
    fx.updateProfileRow.mockResolvedValueOnce(saved(allowance(900)));
    await tap(() => auth.updateProfile({ monthly_allowance: 900 }));
    slowRefresh.resolve(allowance(100));
    slowRenewal.resolve(allowance(100));
    await advance();
    expect(auth.profile?.monthly_allowance).toBe(900);
  });

  it('ignores the slower of two reads when the newer one has been shown', async () => {
    await start();
    await logIn('student-a');
    const slow = deferred<ReturnType<typeof profileOf>>();
    fx.ensureProfile.mockImplementationOnce(() => slow.promise);
    await tap(() => auth.refreshProfile());
    fx.ensureProfile.mockResolvedValueOnce(allowance(900));
    await tap(() => auth.refreshProfile());
    slow.resolve(allowance(100));
    await advance();
    expect(auth.profile?.monthly_allowance).toBe(900);
  });

  it('still shows a read when a later one failed', async () => {
    await start();
    await logIn('student-a');
    const slow = deferred<ReturnType<typeof profileOf>>();
    fx.ensureProfile.mockImplementationOnce(() => slow.promise).mockRejectedValueOnce(new Error('offline'));
    await tap(() => auth.refreshProfile());
    await tap(() => auth.refreshProfile());
    slow.resolve(allowance(900));
    await advance();
    expect(auth.profile?.monthly_allowance).toBe(900);
  });

  it('sends saves one after another, so a slow photo cannot bring back an old allowance', async () => {
    await start();
    await logIn('student-a');
    const slow = deferred<ReturnType<typeof saved>>();
    fx.updateProfileRow.mockImplementationOnce(() => slow.promise).mockResolvedValueOnce(saved(allowance(900)));
    const photo = await tap(() => auth.updateProfile({ avatar_url: 'new' }));
    const amount = await tap(() => auth.updateProfile({ monthly_allowance: 900 }));
    expect(fx.updateProfileRow).toHaveBeenCalledTimes(1);
    slow.resolve(saved({ ...allowance(100), avatar_url: 'new' }));
    await advance();
    expect([photo.value, amount.value]).toMatchObject([{ ok: true }, { ok: true }]);
    expect(auth.profile?.monthly_allowance).toBe(900);
  });

  /** A server that keeps what it is sent. The first save reaches it only when `arrive` is called. */
  function slowServer() {
    const stored = { ...allowance(100), spending_records_consent: 'unset' } as Record<string, unknown>;
    const gate = deferred<void>();
    let first = true;
    const read = async () => ({ ...stored }) as never;
    fx.ensureProfile.mockImplementation(read);
    fx.fetchProfile.mockImplementation(read);
    fx.updateProfileRow.mockImplementation(async (_: string, patch: Record<string, unknown>, seen: Record<string, unknown> = {}) => {
      if (first) { first = false; await gate.promise; }
      if (Object.entries(seen).some(([field, value]) => stored[field] !== value)) return { data: null, error: { message: 'no rows', code: 'PGRST116' } };
      Object.assign(stored, patch);
      return saved({ ...stored });
    });
    return { stored, arrive: async () => { gate.resolve(); await advance(); } };
  }

  it.each([500, 31_000])('shows a save that needed more than %i ms, also when the profile was read meanwhile', async (ms) => {
    await start();
    await logIn('student-a');
    const { stored, arrive } = slowServer();
    const save = await tap(() => auth.updateProfile({ monthly_allowance: 900 }, { monthly_allowance: 100 }));
    const refresh = await tap(() => auth.refreshProfile());
    await advance(ms);
    expect(refresh.done).toBe(true);
    // Another phone changes something else before the save arrives.
    stored.full_name = 'changed elsewhere';
    await arrive();
    expect(save.value).toMatchObject({ ok: true });
    expect(auth.profile).toMatchObject({ monthly_allowance: 900, full_name: 'changed elsewhere' });
    expect(auth.profile).toMatchObject(stored);
  });

  it('does not go back to the values of a save whose answer was slower than a newer read', async () => {
    await start();
    await logIn('student-a');
    const answered = deferred<void>();
    let stored = allowance(100);
    fx.ensureProfile.mockImplementation(async () => stored);
    fx.updateProfileRow.mockImplementationOnce(async () => {
      stored = allowance(900);
      const row = stored;
      await answered.promise;
      return saved(row);
    });
    await tap(() => auth.updateProfile({ monthly_allowance: 900 }, { monthly_allowance: 100 }));
    stored = { ...stored, full_name: 'changed elsewhere' };
    await tap(() => auth.refreshProfile());
    expect(auth.profile?.full_name).toBe('changed elsewhere');
    answered.resolve();
    await advance();
    expect(auth.profile).toMatchObject(stored);
  });

  describe('when a read during a save and the answer to that save disagree', () => {
    /** The save stores RM800, another phone stores RM950, and the phone hears of RM950 first. */
    async function disagree(seen?: { monthly_allowance: number }) {
      await start();
      await logIn('student-a');
      const answered = deferred<void>();
      let stored = allowance(100);
      fx.fetchProfile.mockReset().mockImplementation(async () => stored);
      fx.ensureProfile.mockReset().mockImplementation(async () => stored);
      fx.updateProfileRow.mockImplementationOnce(async () => {
        stored = allowance(800);
        const row = stored;
        await answered.promise;
        return saved(row);
      });
      const save = await tap(() => auth.updateProfile({ monthly_allowance: 800 }, seen));
      stored = allowance(950);
      await tap(() => auth.refreshProfile());
      expect(auth.profile?.monthly_allowance).toBe(950);
      return { save, answer: async () => { answered.resolve(); await advance(); } };
    }
    const seen = { monthly_allowance: 100 };

    it('looks again, and the save and the check agree', async () => {
      const { save, answer } = await disagree(seen);
      await answer();
      expect(save.value).toMatchObject({ ok: false, reason: 'changed', latest: { monthly_allowance: 950 } });
      expect((await tap(() => auth.confirmProfile())).value).toMatchObject({ ok: true, latest: { monthly_allowance: 950 } });
      expect(auth.profile?.monthly_allowance).toBe(950);
    });

    it.each([
      ['fails', async () => { throw new Error('offline'); }], ['is empty', async () => null],
    ])('stays unconfirmed while the next read %s', async (_, read) => {
      const { save, answer } = await disagree(seen);
      const working = fx.ensureProfile.getMockImplementation()!;
      fx.fetchProfile.mockImplementation(read);
      fx.ensureProfile.mockImplementation(read);
      await answer();
      expect(save.value).toMatchObject({ ok: false, reason: 'unconfirmed' });
      expect(auth.profile?.monthly_allowance).toBe(950);
      expect((await tap(() => auth.confirmProfile())).value).toMatchObject({ ok: false, reason: 'unconfirmed' });
      fx.fetchProfile.mockImplementation(working);
      expect((await tap(() => auth.confirmProfile())).value).toMatchObject({ ok: true, latest: { monthly_allowance: 950 } });
    });

    it('goes by a newer read when its own is overtaken', async () => {
      const { save, answer } = await disagree(seen);
      const slow = deferred<ReturnType<typeof profileOf>>();
      fx.ensureProfile.mockImplementationOnce(() => slow.promise);
      await answer();
      expect(save.done).toBe(false);
      await tap(() => client.auth.refreshSession());
      expect(auth.profile?.monthly_allowance).toBe(950);
      slow.resolve(allowance(800));
      await advance();
      expect(save.value).toMatchObject({ ok: false, reason: 'changed' });
      expect(auth.profile?.monthly_allowance).toBe(950);
    });

    it('lets a caller without seen values go on at once, but does not call the profile certain', async () => {
      const { save, answer } = await disagree();
      fx.fetchProfile.mockRejectedValue(new Error('offline'));
      fx.ensureProfile.mockRejectedValue(new Error('offline'));
      await answer();
      expect(save.value).toMatchObject({ ok: true });
      expect((await tap(() => auth.confirmProfile())).value).toMatchObject({ ok: false, reason: 'unconfirmed' });
    });

    it('is not certain either when the same person signed in again during the save', async () => {
      const { answer } = await disagree(seen);
      await tap(() => auth.signOut());
      // These reads answer with the values from before the save.
      fx.ensureProfile.mockImplementation(async () => allowance(100));
      fx.fetchProfile.mockImplementation(async () => allowance(100));
      await logIn('student-a');
      expect(auth.profile?.monthly_allowance).toBe(100);
      fx.fetchProfile.mockRejectedValue(new Error('offline'));
      fx.ensureProfile.mockRejectedValue(new Error('offline'));
      await answer();
      expect((await tap(() => auth.confirmProfile())).value).toMatchObject({ ok: false, reason: 'unconfirmed' });
    });

    it('does not look again when both say the same', async () => {
      await start();
      await logIn('student-a');
      const answered = deferred<void>();
      // The table also has a list column; two equal lists are different objects.
      const row = { ...allowance(800), spending_categories: ['Food'] };
      fx.fetchProfile.mockClear();
      fx.ensureProfile.mockClear().mockResolvedValue(row);
      fx.updateProfileRow.mockImplementationOnce(async () => { await answered.promise; return saved({ ...row, spending_categories: ['Food'] }); });
      const save = await tap(() => auth.updateProfile({ monthly_allowance: 800 }, seen));
      await tap(() => auth.refreshProfile());
      fx.ensureProfile.mockRejectedValue(new Error('offline'));
      answered.resolve();
      await advance();
      expect(save.value).toMatchObject({ ok: true });
      expect((await tap(() => auth.confirmProfile())).value).toMatchObject({ ok: true });
    });
  });

  it('reads again when asked for a fresh profile', async () => {
    await start();
    await logIn('student-a');
    fx.fetchProfile.mockReset().mockResolvedValueOnce(allowance(950)).mockRejectedValueOnce(new Error('offline'));
    expect((await tap(() => auth.confirmProfile(true))).value).toMatchObject({ ok: true, latest: { monthly_allowance: 950 } });
    expect(auth.profile?.monthly_allowance).toBe(950);
    expect((await tap(() => auth.confirmProfile(true))).value).toMatchObject({ ok: false, reason: 'unconfirmed' });
  });

  it('asks the screen again right before sending a save that had to wait', async () => {
    await start();
    await logIn('student-a');
    const slow = deferred<ReturnType<typeof saved>>();
    fx.updateProfileRow.mockImplementationOnce(() => slow.promise);
    await tap(() => auth.updateProfile({ avatar_url: 'new' }));
    let open = true;
    const waiting = await tap(() => auth.updateProfile({ monthly_allowance: 900 }, { monthly_allowance: 100 }, () => open));
    open = false;
    slow.resolve(saved(allowance(100)));
    await advance();
    expect(waiting.value).toMatchObject({ ok: false, reason: 'abandoned' });
    expect(fx.updateProfileRow).toHaveBeenCalledTimes(1);
  });

  it('keeps no profile in memory after a logout', async () => {
    const kept = vi.spyOn(Map.prototype, 'set');
    await start();
    await logIn('student-a');
    for (const amount of [101, 102, 103]) {
      fx.updateProfileRow.mockResolvedValueOnce(saved(allowance(amount)));
      await tap(() => auth.updateProfile({ monthly_allowance: amount }));
    }
    const saves = kept.mock.calls.filter(([key]) => key === 'student-a').map(([, value]) => value as Record<string, unknown>);
    kept.mockRestore();
    await tap(() => auth.signOut());
    expect(saves.length).toBeGreaterThan(0);
    for (const entry of saves) {
      const values = await Promise.all(Object.values(entry));
      expect(JSON.stringify(values)).not.toContain('monthly_allowance');
    }
  });

  it('still has to look a lost save up when a read from before it answers late', async () => {
    await start();
    await logIn('student-a');
    const early = deferred<ReturnType<typeof profileOf>>();
    const lost = deferred<{ data: null; error: { message: string; code: string } }>();
    fx.updateProfileRow.mockImplementationOnce(() => lost.promise);
    fx.ensureProfile.mockImplementationOnce(() => early.promise);
    fx.fetchProfile.mockRejectedValue(new Error('offline'));
    fx.ensureProfile.mockRejectedValue(new Error('offline'));
    await tap(() => auth.updateProfile({ monthly_allowance: 900 }, { monthly_allowance: 100 }));
    await tap(() => auth.refreshProfile());
    lost.resolve({ data: null, error: { message: 'Network request failed', code: '' } });
    await advance();
    early.resolve(allowance(100));
    await advance();
    fx.fetchProfile.mockReset().mockResolvedValue(allowance(900));
    expect((await tap(() => auth.confirmProfile())).value).toMatchObject({ ok: true, latest: { monthly_allowance: 900 } });
  });

  it('never sends a later save before an earlier one has ended, however long that takes', async () => {
    await start();
    await logIn('student-a');
    const { stored, arrive } = slowServer();
    const grant = await tap(() => auth.updateProfile({ spending_records_consent: 'granted' }));
    const withdraw = await tap(() => auth.updateProfile({ spending_records_consent: 'withdrawn' }));
    await advance(120_000);
    expect(withdraw.done).toBe(false);
    await arrive();
    expect([grant.value, withdraw.value]).toMatchObject([{ ok: true }, { ok: true }]);
    expect(stored.spending_records_consent).toBe('withdrawn');
    expect(auth.profile?.spending_records_consent).toBe('withdrawn');
  });

  it('tells a screen that waits too long, sends nothing for it, and works again afterwards', async () => {
    await start();
    await logIn('student-a');
    const { stored, arrive } = slowServer();
    const photo = await tap(() => auth.updateProfile({ avatar_url: 'new' }, {}));
    const amount = await tap(() => auth.updateProfile({ monthly_allowance: 900 }, { monthly_allowance: 100 }));
    const check = await tap(() => auth.confirmProfile());
    await advance(31_000);
    expect(amount.value).toMatchObject({ ok: false, reason: 'pending' });
    expect(check.value).toMatchObject({ ok: false, reason: 'pending' });
    // Giving up on waiting is not the end of the first save: a third one still has to wait for it.
    const third = await tap(() => auth.updateProfile({ full_name: 'third' }, { full_name: 'student-a' }));
    expect(fx.updateProfileRow).toHaveBeenCalledTimes(1);
    await arrive();
    expect([photo.value, third.value]).toMatchObject([{ ok: true }, { ok: true }]);
    expect(stored).toMatchObject({ avatar_url: 'new', monthly_allowance: 100, full_name: 'third' });
    expect(auth.profile).toMatchObject(stored);
  });

  it('shows what is stored when the same person is back before the old save has arrived', async () => {
    await start();
    await logIn('student-a');
    const { stored, arrive } = slowServer();
    await tap(() => auth.updateProfile({ monthly_allowance: 900 }, { monthly_allowance: 100 }));
    await tap(() => auth.signOut());
    await logIn('student-a');
    expect(auth.profile?.monthly_allowance).toBe(100);
    await tap(() => auth.updateProfile({ monthly_allowance: 700 }));
    expect(fx.updateProfileRow).toHaveBeenCalledTimes(1);
    await arrive();
    expect(stored.monthly_allowance).toBe(700);
    expect(auth.profile?.monthly_allowance).toBe(700);
  });

  it('reads once to confirm a lost save, and not at all when nothing is open', async () => {
    await start();
    await logIn('student-a');
    fx.fetchProfile.mockClear();
    expect((await tap(() => auth.confirmProfile())).value).toMatchObject({ ok: true, latest: { id: 'student-a' } });
    expect(fx.fetchProfile).not.toHaveBeenCalled();

    fx.updateProfileRow.mockResolvedValueOnce({ data: null, error: { message: 'Network request failed', code: '' } });
    fx.fetchProfile.mockRejectedValue(new Error('offline'));
    const save = await tap(() => auth.updateProfile({ monthly_allowance: 900 }, { monthly_allowance: 100 }));
    expect(save.value).toMatchObject({ ok: false, reason: 'unconfirmed' });
    expect((await tap(() => auth.confirmProfile())).value).toMatchObject({ ok: false, reason: 'unconfirmed' });

    fx.fetchProfile.mockReset().mockResolvedValue(allowance(900));
    expect((await tap(() => auth.confirmProfile())).value).toMatchObject({ ok: true, latest: { monthly_allowance: 900 } });
    await tap(() => auth.confirmProfile());
    expect(fx.fetchProfile).toHaveBeenCalledTimes(1);
    expect(auth.profile?.monthly_allowance).toBe(900);
  });

  it('never sends a waiting save after a logout, and does not hold up the next account', async () => {
    await start();
    await logIn('student-a');
    const stuck = deferred<ReturnType<typeof saved>>();
    fx.updateProfileRow.mockImplementationOnce(() => stuck.promise);
    await tap(() => auth.updateProfile({ avatar_url: 'new' }));
    const waiting = await tap(() => auth.updateProfile({ monthly_allowance: 900 }));
    await tap(() => auth.signOut());
    await logIn('student-b');
    expect((await tap(() => auth.updateProfile({ monthly_allowance: 50 }))).value).toMatchObject({ ok: true });
    stuck.resolve(saved(allowance(100)));
    await advance(31_000);
    expect(waiting.value).toMatchObject({ ok: false });
    expect(fx.updateProfileRow.mock.calls.map(([id, patch]) => [id, patch])).toEqual([
      ['student-a', { avatar_url: 'new' }], ['student-b', { monthly_allowance: 50 }],
    ]);
    expect(now()).toEqual(pairOf('student-b'));
  });

  it('reads the profile once more when saves failed, because an earlier read was dropped', async () => {
    await start();
    await logIn('student-a');
    fx.fetchProfile.mockClear().mockResolvedValue(allowance(700));
    const refusedSave = { data: null, error: { message: 'permission denied', code: '42501' } };
    fx.updateProfileRow.mockResolvedValue(refusedSave);
    const saves = await tap(() => Promise.all([auth.updateProfile({ full_name: 'A' }), auth.updateProfile({ full_name: 'B' })]));
    await advance();
    expect(saves.value).toMatchObject([{ ok: false, message: 'permission denied' }, { ok: false, message: 'permission denied' }]);
    expect(fx.fetchProfile).toHaveBeenCalledTimes(1);
    expect(auth.profile?.monthly_allowance).toBe(700);
  });

  it('reports a change made elsewhere and shows it, instead of saving over it', async () => {
    await start();
    await logIn('student-a');
    fx.updateProfileRow.mockResolvedValueOnce({ data: null, error: { message: 'no rows', code: 'PGRST116' } });
    fx.fetchProfile.mockResolvedValueOnce(allowance(900));
    const save = await tap(() => auth.updateProfile({ monthly_allowance: 800 }, { monthly_allowance: 100 }));
    expect(fx.updateProfileRow).toHaveBeenLastCalledWith('student-a', { monthly_allowance: 800 }, { monthly_allowance: 100 });
    expect(save.value).toMatchObject({ ok: false, reason: 'changed', latest: { monthly_allowance: 900 } });
    expect(auth.profile?.monthly_allowance).toBe(900);
  });
});

// Many short stories in random order: saves that arrive late, answers that come back late or never,
// reads in between, another phone, and signing out and in again.
describe('random mixes of saves, reads, slow answers and another phone', () => {
  const first = Number(process.env.PROFILE_MIX_FROM ?? 1);
  const count = Number(process.env.PROFILE_MIXES ?? 40);

  it.each(Array.from({ length: count }, (_, index) => first + index))('provider mix %i', async (seed) => {
    let state = seed * 2654435761;
    const random = () => { state = Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9 | 0; return ((state ^ (state >>> 13)) >>> 0) / 2 ** 32; };
    const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
    type StoredRow = ReturnType<typeof profileOf> & { version: number };
    const stored: StoredRow = { ...profileOf('student-a'), version: 1 };
    const story: string[] = [];
    let gates: ReturnType<typeof deferred<void>>[] = [];
    let calm = false;
    let offline = false;
    const slowly = async () => { if (!calm && random() < 0.5) { const gate = deferred<void>(); gates.push(gate); await gate.promise; } };

    const read = async () => {
      const row = { ...stored };
      const fails = offline || (!calm && random() < 0.25);
      await slowly();
      if (fails) throw new Error('offline');
      return row as never;
    };
    fx.fetchProfile.mockReset().mockImplementation(read);
    fx.ensureProfile.mockReset().mockImplementation(read);
    const asked: unknown[] = [];
    const arrived: number[] = [];
    fx.updateProfileRow.mockReset().mockImplementation(async (_: string, patch: Record<string, number>, seen: Record<string, unknown> = {}) => {
      await slowly();
      arrived.push(asked.indexOf(patch));
      const lost = !calm && random() < 0.25;
      const fits = Object.entries(seen).every(([field, value]) => stored[field as keyof StoredRow] === value);
      if (fits) Object.assign(stored, { monthly_allowance: patch.monthly_allowance, version: stored.version + 1 });
      const row = { ...stored };
      await slowly();
      if (lost) return { data: null, error: { message: 'Network request failed', code: '' } };
      return fits ? { data: row, error: null } : { data: null, error: { message: 'no rows', code: 'PGRST116' } };
    });

    await start();
    await logIn('student-a');
    let newest = 0;
    const look = () => {
      const version = (auth.profile as unknown as StoredRow | null)?.version ?? 0;
      newest = Math.max(newest, version);
      return version;
    };
    for (let step = 0; step < 16; step += 1) {
      const move = pick(['save', 'save', 'save blind', 'refresh', 'renew', 'other phone', 'answer', 'answer', 'answer', 'again']);
      story.push(move);
      if (move === 'save' || move === 'save blind') {
        const patch = { monthly_allowance: pick([700, 800, 900]) };
        asked.push(patch);
        const seen = move === 'save' && auth.profile ? { monthly_allowance: auth.profile.monthly_allowance } : undefined;
        await tap(() => auth.updateProfile(patch, seen));
      } else if (move === 'refresh') await tap(() => auth.refreshProfile());
      else if (move === 'renew') await tap(() => client.auth.refreshSession());
      else if (move === 'other phone') Object.assign(stored, { monthly_allowance: pick([700, 800, 900, 950]), version: stored.version + 1 });
      else if (move === 'answer' && gates.length) { gates.splice(Math.floor(random() * gates.length), 1)[0].resolve(); await advance(); }
      else if (move === 'again' && random() < 0.3) { await tap(() => auth.signOut()); await logIn('student-a'); newest = 0; }
      look();
    }
    calm = true;
    offline = random() < 0.5;
    while (gates.length) { const open = gates; gates = []; open.forEach((gate) => gate.resolve()); await advance(); look(); }

    // It may say that it does not know, but never call something older certain than it has shown before.
    const text = story.join(', ');
    const check = await tap(() => auth.confirmProfile());
    if (check.value?.ok) expect((check.value.latest as unknown as StoredRow | undefined)?.version ?? 0, text).toBeGreaterThanOrEqual(newest);
    offline = false;
    expect((await tap(() => auth.confirmProfile(true))).value, text).toMatchObject({ ok: true, latest: { version: stored.version } });
    expect(look(), text).toBe(stored.version);
    // Saves reach the server in the order in which they were asked for.
    expect(arrived, text).toEqual([...arrived].sort((one, other) => one - other));
  });
});
