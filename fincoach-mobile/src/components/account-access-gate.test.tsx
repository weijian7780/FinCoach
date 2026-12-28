import { useEffect, useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountAccessGate } from '@/components/account-access-gate';

const fx = vi.hoisted(() => ({
  auth: { session: null as null | { user: { id: string } }, signOut: vi.fn() } as {
    session: null | { user: { id: string } }; signOut: ReturnType<typeof vi.fn>; signOutStatus?: string; checkSignOutAgain?: () => void;
  },
  replace: vi.fn(),
  back: [] as (() => boolean)[],
  exitApp: vi.fn(),
  pathname: '/',
  answer: { data: { status: 'active' } as { status: string } | null, error: null as null | { code: string } },
  connected: true,
  wake: [] as ((state: string) => void)[],
}));

vi.mock('expo-router', () => ({ router: { replace: fx.replace }, usePathname: () => fx.pathname }));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', Pressable: 'Pressable', ScrollView: 'ScrollView', View: 'View',
  AppState: { addEventListener: (_: string, listener: (state: string) => void) => { fx.wake.push(listener); return { remove: () => { fx.wake = fx.wake.filter((item) => item !== listener); } }; } },
  BackHandler: {
    addEventListener: (_: string, listener: () => boolean) => { fx.back.push(listener); return { remove: () => { fx.back = fx.back.filter((item) => item !== listener); } }; },
    exitApp: fx.exitApp,
  },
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
let pages = 'none';
let inherited = 'none';
let notificationStarts = 0;

function Notifications() {
  useEffect(() => { notificationStarts += 1; }, []);
  return <>{'notifications-running'}</>;
}

/** Stands for every screen of the app: being closed loses whatever was typed in it. */
function Screens() {
  // Like the real navigator: it takes over the open pages unless the earlier one is gone by then.
  useState(() => { inherited = pages; });
  useEffect(() => { opened += 1; return () => { closed += 1; pages = 'none'; }; }, []);
  return null;
}

const view = () => <AccountAccessGate background={<Notifications />}><Screens /></AccountAccessGate>;
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const show = async () => { await act(async () => { renderer.update(view()); }); await settle(); };
const checkAgain = async () => { await act(async () => { fx.wake.forEach((listener) => listener('active')); }); await settle(); };
const words = () => JSON.stringify(renderer.toJSON());

beforeEach(async () => {
  fx.auth = { session: null, signOut: vi.fn() };
  fx.pathname = '/'; fx.answer = active; fx.connected = true; fx.wake = []; fx.back = [];
  opened = 0; closed = 0; pages = 'none'; notificationStarts = 0;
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

describe('when the session ends', () => {
  it('leaves none of the open pages behind for the login page', async () => {
    fx.auth = { ...fx.auth, session: signedIn };
    await show();
    pages = 'savings, alerts';
    fx.auth = { ...fx.auth, session: null };
    await show();
    expect(inherited).toBe('none');
    expect(opened).toBe(closed + 1);
  });

  it('does not restart notifications, which would open the last tapped one again', async () => {
    fx.auth = { ...fx.auth, session: signedIn };
    await show();
    const before = notificationStarts;
    fx.auth = { ...fx.auth, session: null };
    await show();
    expect(notificationStarts).toBe(before);
  });

  it('keeps the reset-password form and what was typed in it', async () => {
    fx.pathname = '/auth/reset-password';
    await show();
    fx.auth = { ...fx.auth, session: signedIn };
    await show();
    fx.auth = { ...fx.auth, session: null };
    await show();
    expect([opened, closed]).toEqual([1, 0]);
  });
});

describe('while signing out', () => {
  const touchable = () => renderer.root.findAll((item) => item.props.pointerEvents !== undefined)[0].props.pointerEvents;
  const button = (label: string) => renderer.root.findAll((item) => item.type === ('Pressable' as never)
    && item.findAll((child) => child.props.children === label).length > 0)[0];

  it('covers every screen at once and opens the signed-out pages when it is done', async () => {
    fx.auth = { ...fx.auth, session: signedIn };
    await show();
    fx.auth = { ...fx.auth, session: null, signOutStatus: 'working' };
    await show();
    expect(words()).toContain('Signing out');
    expect(touchable()).toBe('none');
    expect(button('Try again')).toBeUndefined();

    fx.auth = { ...fx.auth, signOutStatus: 'idle' };
    await show();
    expect(words()).not.toContain('Signing out');
    expect(touchable()).toBe('auto');
  });

  it('stays covered with a retry when the saved session could not be removed', async () => {
    const signOut = vi.fn(async () => ({ ok: false }) as { ok: boolean });
    fx.auth = { session: null, signOut, signOutStatus: 'failed' };
    await show();
    expect(words()).toContain('Could not finish signing out');
    expect(touchable()).toBe('none');

    await act(async () => { await button('Try again').props.onPress(); });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(fx.replace).not.toHaveBeenCalled();

    signOut.mockResolvedValue({ ok: true });
    await act(async () => { await button('Try again').props.onPress(); });
    expect(fx.replace).toHaveBeenCalledWith('/auth/login');
  });

  it('offers a new check and a way out when the last logout cannot be checked', async () => {
    const checkSignOutAgain = vi.fn();
    fx.auth = { session: null, signOut: vi.fn(async () => ({ ok: true })), signOutStatus: 'unchecked', checkSignOutAgain };
    await show();
    expect(words()).toContain('Could not check your last sign out');
    expect(touchable()).toBe('none');
    await act(async () => { await button('Try again').props.onPress(); });
    expect(checkSignOutAgain).toHaveBeenCalledTimes(1);
    expect(fx.auth.signOut).not.toHaveBeenCalled();
    await act(async () => { await button('Sign out').props.onPress(); });
    expect(fx.auth.signOut).toHaveBeenCalledTimes(1);
    expect(fx.replace).toHaveBeenCalledWith('/auth/login');
  });

  it('lets Back leave the app but never uncover the screens behind it', async () => {
    for (const signOutStatus of ['working', 'failed']) {
      fx.auth = { ...fx.auth, session: null, signOutStatus };
      await show();
      expect(fx.back.map((press) => press())).toEqual([true]);
    }
    expect(fx.exitApp).toHaveBeenCalledTimes(2);
    fx.auth = { ...fx.auth, signOutStatus: 'idle' };
    await show();
    expect(fx.back).toEqual([]);
  });

  it('covers the reset-password form too, because it may hold the old session', async () => {
    fx.pathname = '/auth/reset-password';
    fx.auth = { ...fx.auth, session: null, signOutStatus: 'failed' };
    await show();
    expect(touchable()).toBe('none');
  });

  it('lets a suspended person sign out', async () => {
    fx.auth = { ...fx.auth, session: signedIn };
    fx.answer = { data: { status: 'suspended' }, error: null };
    await show();
    await act(async () => { await button('Sign out').props.onPress(); });
    expect(fx.auth.signOut).toHaveBeenCalledTimes(1);
  });
});
