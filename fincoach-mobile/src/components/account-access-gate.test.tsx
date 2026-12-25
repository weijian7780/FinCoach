import { useEffect } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountAccessGate } from '@/components/account-access-gate';

const fx = vi.hoisted(() => ({
  auth: { session: null as null | { user: { id: string } }, signOut: vi.fn() },
  pathname: '/',
  answer: { data: { status: 'active' } as { status: string } | null, error: null as null | { code: string } },
  connected: true,
  wake: [] as ((state: string) => void)[],
}));

vi.mock('expo-router', () => ({ usePathname: () => fx.pathname }));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', Pressable: 'Pressable', ScrollView: 'ScrollView', View: 'View',
  AppState: { addEventListener: (_: string, listener: (state: string) => void) => { fx.wake.push(listener); return { remove: () => { fx.wake = fx.wake.filter((item) => item !== listener); } }; } },
  BackHandler: { addEventListener: () => ({ remove: () => {} }), exitApp: vi.fn() },
  Keyboard: { dismiss: vi.fn() },
  StyleSheet: { create: (styles: object) => styles, absoluteFill: {} },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@react-native-community/netinfo', () => ({ default: { fetch: async () => ({ isConnected: fx.connected }) } }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text' }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => fx.auth }));
vi.mock('@/lib/supabase', () => ({
  supabase: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => fx.answer }) }) }) },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const signedIn = { user: { id: 'student' } };
const active = { data: { status: 'active' }, error: null };
const serverError = { data: null, error: { code: 'XX000' } };
let renderer: ReactTestRenderer;
let opened = 0;
let closed = 0;

/** Stands for every screen of the app: being closed loses whatever was typed in it. */
function Screens() {
  useEffect(() => { opened += 1; return () => { closed += 1; }; }, []);
  return null;
}

const view = () => <AccountAccessGate background={<>{'notifications-running'}</>}><Screens /></AccountAccessGate>;
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const show = async () => { await act(async () => { renderer.update(view()); }); await settle(); };
const checkAgain = async () => { await act(async () => { fx.wake.forEach((listener) => listener('active')); }); await settle(); };
const words = () => JSON.stringify(renderer.toJSON());

beforeEach(async () => {
  fx.auth = { session: null, signOut: vi.fn() };
  fx.pathname = '/'; fx.answer = active; fx.connected = true; fx.wake = [];
  opened = 0; closed = 0;
  await act(async () => { renderer = create(view()); });
});
afterEach(async () => { await act(async () => { renderer.unmount(); }); });

describe('account access check', () => {
  it('opens the app from its first screen after a normal sign in', async () => {
    fx.auth = { ...fx.auth, session: signedIn };
    await show();
    expect([opened, closed]).toEqual([2, 1]);
    expect(words()).not.toContain('Checking account access');
  });

  it('keeps the open screen and its typing when one later check fails', async () => {
    fx.auth = { ...fx.auth, session: signedIn };
    await show();
    fx.answer = serverError;
    await checkAgain();
    expect(words()).toContain('Account access unavailable');
    fx.answer = active;
    await checkAgain();
    expect(words()).not.toContain('Account access unavailable');
    expect([opened, closed]).toEqual([2, 1]);
  });

  it('keeps the reset-password form while the emailed link signs the person in', async () => {
    fx.pathname = '/auth/reset-password';
    await show();
    fx.auth = { ...fx.auth, session: signedIn };
    await show();
    expect([opened, closed]).toEqual([1, 0]);
    expect(words()).not.toContain('Checking account access');
    expect(words()).not.toContain('notifications-running');

    fx.pathname = '/';
    await show();
    expect([opened, closed]).toEqual([2, 1]);
    expect(words()).toContain('notifications-running');
  });

  it('closes every screen when the account is suspended', async () => {
    fx.auth = { ...fx.auth, session: signedIn };
    await show();
    fx.answer = { data: { status: 'suspended' }, error: null };
    await checkAgain();
    expect(words()).toContain('Account suspended');
    expect(opened).toBe(closed);
  });

  it('never opens the app for an account that could not be checked yet', async () => {
    fx.answer = serverError;
    fx.auth = { ...fx.auth, session: signedIn };
    await show();
    expect(words()).toContain('Account access unavailable');
    expect(opened).toBe(closed);
    expect(words()).not.toContain('notifications-running');
  });

  it('does not leave the covered screens to the next person after signing out', async () => {
    fx.auth = { ...fx.auth, session: signedIn };
    await show();
    fx.answer = serverError;
    await checkAgain();
    fx.auth = { ...fx.auth, session: null };
    await show();
    expect([opened, closed]).toEqual([3, 2]);
    expect(words()).not.toContain('Account access unavailable');
  });
});
