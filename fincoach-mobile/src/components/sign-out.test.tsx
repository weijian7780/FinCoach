import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Kept outside src/app, where every file becomes a screen.
import ProfileScreen from '@/app/(app)/profile';
import { SignOutNotice } from '@/components/sign-out-notice';

const fx = vi.hoisted(() => ({ auth: {} as Record<string, unknown>, open: vi.fn(), replace: vi.fn() }));

vi.mock('@expo/vector-icons', () => ({ MaterialIcons: 'MaterialIcons' }));
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('expo-router', () => ({ router: { replace: fx.replace, push: vi.fn() } }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' }, Pressable: 'Pressable', ScrollView: 'ScrollView', StatusBar: { currentHeight: 24 }, View: 'View',
}));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text' }));
vi.mock('@/components/ui/app-dialog', () => ({ appDialog: { open: fx.open } }));
vi.mock('@/components/notifications/notification-bell', () => ({ NotificationBell: 'NotificationBell' }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => fx.auth }));
vi.mock('@/lib/finance', () => ({ setTrackedCategories: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: ReactTestRenderer;
const show = (page: React.ReactElement) => act(async () => {
  if (renderer) renderer.update(page); else renderer = create(page);
});

beforeEach(() => { fx.auth = {}; });
afterEach(async () => {
  await act(async () => { renderer.unmount(); });
  renderer = undefined as unknown as ReactTestRenderer;
});

describe('logout on the profile page', () => {
  const pressLogout = async (result: unknown) => {
    fx.auth = { profile: null, session: { user: { id: 'student' } }, signOut: vi.fn(async () => result) };
    await show(<ProfileScreen />);
    const button = renderer.root.findAll((item) => item.type === ('Pressable' as never)
      && item.findAll((child) => child.props.children === 'Logout').length > 0)[0];
    await act(async () => { await button.props.onPress(); });
  };

  it('goes to the login page once the phone is signed out', async () => {
    await pressLogout({ ok: true, serverConfirmed: false });
    expect(fx.replace).toHaveBeenCalledWith('/auth/login');
  });

  it('does not go to the login page while the saved session is still on the phone', async () => {
    await pressLogout({ ok: false });
    expect(fx.replace).not.toHaveBeenCalled();
  });
});

describe('notice after a logout the server did not confirm', () => {
  it('explains once per logout that other devices may still be signed in', async () => {
    const say = async (signOutNotice: boolean) => { fx.auth = { signOutNotice }; await show(<SignOutNotice />); };
    await say(false);
    expect(fx.open).not.toHaveBeenCalled();
    await say(true);
    await say(true);
    expect(fx.open).toHaveBeenCalledTimes(1);
    expect(fx.open.mock.calls[0].join(' ')).toContain('other devices may still be signed in');
    await say(false);
    await say(true);
    expect(fx.open).toHaveBeenCalledTimes(2);
  });
});
