import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Kept outside src/app, where every file becomes a screen.
import ForgotPasswordScreen from '@/app/auth/forgot-password';
import LoginScreen from '@/app/auth/login';
import ResetPasswordScreen from '@/app/auth/reset-password';
import SignUpScreen from '@/app/auth/sign-up';

const fx = vi.hoisted(() => {
  // The login page loads its logo with require(), which Node would try to run as a script.
  const loaders = process.getBuiltinModule('module').Module as unknown as { _extensions: Record<string, (file: { exports: unknown }) => void> };
  loaders._extensions['.png'] = (file) => { file.exports = 1; };
  return { insets: { top: 0, bottom: 0 }, params: {} as Record<string, string>, replace: vi.fn(), exchangeCode: vi.fn(), updateUser: vi.fn(), resetPasswordForEmail: vi.fn(), signInWithEmail: vi.fn(), signInWithGoogle: vi.fn(), signUpWithEmail: vi.fn() };
});

vi.mock('@expo/vector-icons', () => ({ AntDesign: 'AntDesign', MaterialIcons: 'MaterialIcons' }));
vi.mock('expo-router', () => ({ Link: 'Link', router: { replace: fx.replace }, useLocalSearchParams: () => fx.params }));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', Image: 'Image', Pressable: 'Pressable', ScrollView: 'ScrollView', View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => fx.insets }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text', AppTextInput: 'TextInput' }));
vi.mock('@/components/ui/auth-backdrop', () => ({ AuthBackdrop: 'AuthBackdrop' }));
vi.mock('@/components/ui/app-button', () => ({ AppButton: 'AppButton' }));
vi.mock('@/components/ui/auth-card', () => ({ AuthCard: 'AuthCard' }));
vi.mock('@/components/ui/form-error', () => ({ FormError: 'FormError' }));
vi.mock('@/components/ui/text-field', () => ({ TextField: 'TextField' }));
vi.mock('@/lib/supabase', () => ({ supabase: { auth: { exchangeCodeForSession: fx.exchangeCode, updateUser: fx.updateUser } } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => fx }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: ReactTestRenderer;
const words = () => JSON.stringify(renderer.toJSON());
const spinning = () => renderer.root.findAllByType('ActivityIndicator' as never).length > 0;
/** Email is the button that shows the spinner; Google is the one with its logo. */
const buttons = () => renderer.root.findAllByType('Pressable' as never).filter((item) => 'disabled' in item.props);
const press = async (which: 'email' | 'Google') => {
  const isGoogle = (item: ReturnType<typeof buttons>[number]) => item.findAll((child) => child.type === ('AntDesign' as never)).length > 0;
  const button = buttons().find((item) => isGoogle(item) === (which === 'Google'))!;
  let uncaught: unknown;
  await act(async () => { await Promise.resolve(button.props.onPress()).catch((error: unknown) => { uncaught = error; }); });
  return uncaught;
};

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(async () => { await act(async () => { renderer.unmount(); }); vi.restoreAllMocks(); });

describe.each([
  ['login with email', LoginScreen, 'email', fx.signInWithEmail, '/'],
  ['login with Google', LoginScreen, 'Google', fx.signInWithGoogle, '/'],
  ['registration with email', SignUpScreen, 'email', fx.signUpWithEmail, '/profile/setup'],
  ['registration with Google', SignUpScreen, 'Google', fx.signInWithGoogle, '/'],
] as const)('%s', (_case, Screen, which, action, next) => {
  beforeEach(async () => {
    for (const mock of [fx.signInWithEmail, fx.signInWithGoogle, fx.signUpWithEmail]) mock.mockReset();
    await act(async () => { renderer = create(<Screen />); });
  });

  it('stops waiting and explains when the phone cannot save the login, and can be tried again', async () => {
    action.mockRejectedValueOnce(new Error('database or disk is full (code 13 SQLITE_FULL)'));
    expect(await press(which)).toBeUndefined();
    expect(spinning()).toBe(false);
    expect(buttons().every((item) => !item.props.disabled)).toBe(true);
    expect(words()).toContain('free storage space');
    expect(words()).not.toContain('SQLITE_FULL');
    expect(fx.replace).not.toHaveBeenCalled();

    action.mockResolvedValueOnce({ ok: true });
    await press(which);
    expect(words()).not.toContain('free storage space');
    expect(fx.replace).toHaveBeenCalledWith(next);
  });

  it('still shows what the server answered', async () => {
    action.mockResolvedValueOnce({ ok: false, message: 'Invalid login credentials' });
    await press(which);
    expect(words()).toContain('Invalid login credentials');
    expect(spinning()).toBe(false);
    expect(fx.replace).not.toHaveBeenCalled();
  });
});

describe('forgot password', () => {
  beforeEach(async () => {
    fx.resetPasswordForEmail.mockReset();
    await act(async () => { renderer = create(<ForgotPasswordScreen />); });
  });

  it('stops waiting and explains when the phone cannot store the request, and can be tried again', async () => {
    fx.resetPasswordForEmail.mockRejectedValueOnce(new Error('database or disk is full (code 13 SQLITE_FULL)'));
    expect(await press('email')).toBeUndefined();
    expect(spinning()).toBe(false);
    expect(words()).toContain('free storage space');
    expect(words()).not.toContain('SQLITE_FULL');

    fx.resetPasswordForEmail.mockResolvedValueOnce({ ok: true });
    await press('email');
    expect(words()).not.toContain('free storage space');
    expect(words()).toContain('Reset email sent');
  });
});

describe('reset password', () => {
  type Answer = { data: { session: object | null }; error: object | null };
  const confirmed: Answer = { data: { session: { user: { id: 'student' } } }, error: null };
  const refused = (name: string, code: string): Answer => ({ data: { session: null }, error: { name, code, status: 400, message: `raw: ${code}` } });
  const buttonNamed = (label: string) => renderer.root.findAll((item) => item.type === ('AppButton' as never) && item.props.label === label)[0];
  const button = () => buttonNamed('Update password');
  const another = () => buttonNamed('Request new reset email');
  const fields = () => renderer.root.findAllByType('TextField' as never);
  const update = async () => {
    let uncaught: unknown;
    await act(async () => { await Promise.resolve(button().props.onPress()).catch((error: unknown) => { uncaught = error; }); });
    return uncaught;
  };
  const openLink = async (params: Record<string, string>) => {
    fx.params = params;
    await act(async () => { if (renderer?.root) renderer.update(<ResetPasswordScreen />); else renderer = create(<ResetPasswordScreen />); });
  };
  const later = () => {
    let answer!: (value: Answer) => void; let fail!: (error: Error) => void;
    fx.exchangeCode.mockImplementationOnce(() => new Promise<Answer>((resolve, reject) => { answer = resolve; fail = reject; }));
    return { answer: (value: Answer) => act(async () => { answer(value); }), fail: (error: Error) => act(async () => { fail(error); }) };
  };
  const expectRejected = async () => {
    expect(button()).toBeUndefined();
    expect(fields()).toEqual([]);
    expect(words()).toContain('new reset email');
    expect(words()).not.toContain('raw:');
    expect(fx.updateUser).not.toHaveBeenCalled();
    await act(async () => { another().props.onPress(); });
    expect(fx.replace).toHaveBeenCalledWith('/auth/forgot-password');
  };

  beforeEach(() => {
    renderer = undefined as unknown as ReactTestRenderer;
    fx.updateUser.mockReset(); fx.exchangeCode.mockReset().mockResolvedValue(confirmed);
  });
  afterEach(() => { fx.params = {}; });

  describe('before a new password is accepted', () => {
    it('opens a valid link once and then changes the password', async () => {
      await openLink({ code: 'good' });
      expect(fx.exchangeCode.mock.calls).toEqual([['good']]);
      expect(button().props.loading).toBe(false);
      expect(another()).toBeUndefined();
      await act(async () => { fields().forEach((field) => field.props.onChangeText('new-password')); });
      fx.updateUser.mockResolvedValueOnce({ error: null });
      await update();
      expect(fx.updateUser.mock.calls).toEqual([[{ password: 'new-password' }]]);
      expect(fx.replace).toHaveBeenCalledWith('/');
      expect(fx.exchangeCode).toHaveBeenCalledTimes(1);
    });

    it('waits for a slow link, keeps what is typed, and takes no password until it is confirmed', async () => {
      const link = later();
      await openLink({ code: 'slow' });
      expect(button().props.loading).toBe(true);
      expect(words()).toContain('Checking your reset link');
      await act(async () => { fields().forEach((field) => field.props.onChangeText('typed early')); });
      await update();
      expect(fx.updateUser).not.toHaveBeenCalled();

      await link.answer(confirmed);
      expect(button().props.loading).toBe(false);
      expect(words()).not.toContain('Checking your reset link');
      expect(fields().map((field) => field.props.value)).toEqual(['typed early', 'typed early']);
    });

    it('offers a new email when the check takes very long, and still accepts a late confirmation', async () => {
      vi.useFakeTimers();
      try {
        const link = later();
        await openLink({ code: 'very slow' });
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        expect(another()).toBeUndefined();
        await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
        expect(words()).toContain('taking longer than usual');
        expect(another()).toBeDefined();
        expect(button().props.loading).toBe(true);
        await link.answer(confirmed);
        expect(button().props.loading).toBe(false);
        expect(another()).toBeUndefined();
        expect(words()).not.toContain('taking longer than usual');
      } finally { vi.useRealTimers(); }
    });

    it.each([
      ['expired', refused('AuthApiError', 'flow_state_expired')],
      ['already used', refused('AuthApiError', 'flow_state_not_found')],
      ['opened on another phone', refused('AuthPKCECodeVerifierMissingError', 'pkce_code_verifier_not_found')],
      ['answered without a session', { data: { session: null }, error: null }],
    ])('rejects a link that is %s', async (_case, answer) => {
      fx.exchangeCode.mockResolvedValueOnce(answer);
      await openLink({ code: 'bad' });
      expect(words()).toContain('expired');
      await expectRejected();
    });

    it.each([
      ['there is no connection', () => Promise.resolve(refused('AuthRetryableFetchError', 'no_connection'))],
      ['the server is busy', () => Promise.resolve({ data: { session: null }, error: { name: 'AuthApiError', status: 429, message: 'raw: limit' } })],
      ['the phone cannot save the session', () => Promise.reject(new Error('raw: disk is full'))],
    ])('explains that the link could not be checked when %s', async (_case, answer) => {
      fx.exchangeCode.mockImplementationOnce(answer);
      await openLink({ code: 'unlucky' });
      expect(words()).toContain('could not check this reset link');
      await expectRejected();
    });

    it('rejects the page without a link, so it can never change the password of whoever is signed in', async () => {
      await openLink({});
      expect(fx.exchangeCode).not.toHaveBeenCalled();
      expect(words()).toContain('only works from the link');
      await expectRejected();
    });

    it('rejects a link that the server already marked as expired', async () => {
      await openLink({ error: 'access_denied', error_code: 'otp_expired', error_description: 'raw: Email link is invalid or has expired' });
      expect(fx.exchangeCode).not.toHaveBeenCalled();
      expect(words()).toContain('expired');
      await expectRejected();
    });

    it('checks a newer link opened on the same page, and ignores the late answer of the old one', async () => {
      const old = later();
      await openLink({ code: 'old' });
      const newer = later();
      await openLink({ code: 'newer' });
      await old.answer(confirmed);
      expect(button().props.loading).toBe(true);
      await newer.answer(refused('AuthApiError', 'flow_state_expired'));
      await expectRejected();
      fx.exchangeCode.mockResolvedValueOnce(confirmed);
      await openLink({ code: 'newest' });
      expect(button().props.loading).toBe(false);
    });
  });

  it('stops waiting and explains when the phone fails, and can be tried again', async () => {
    await openLink({ code: 'good' });
    fx.updateUser.mockRejectedValueOnce(new Error('database or disk is full (code 13 SQLITE_FULL)'));
    expect(await update()).toBeUndefined();
    expect(button().props.loading).toBe(false);
    expect(words()).toContain('free storage space');
    expect(words()).not.toContain('SQLITE_FULL');
    expect(fx.replace).not.toHaveBeenCalled();

    fx.updateUser.mockResolvedValueOnce({ error: null });
    await update();
    expect(words()).not.toContain('free storage space');
    expect(fx.replace).toHaveBeenCalledWith('/');
  });

  it('asks for a new email when the confirmed session ends before the password is sent', async () => {
    await openLink({ code: 'good' });
    fx.updateUser.mockResolvedValueOnce({ error: { name: 'AuthSessionMissingError', message: 'Auth session missing!' } });
    await update();
    expect(words()).not.toContain('Auth session missing');
    fx.updateUser.mockClear();
    await expectRejected();
  });

  it('still shows what the server answered', async () => {
    await openLink({ code: 'good' });
    fx.updateUser.mockResolvedValueOnce({ error: { name: 'AuthApiError', code: 'same_password', message: 'New password should be different from the old password.' } });
    await update();
    expect(words()).toContain('New password should be different');
    expect(button().props.loading).toBe(false);
  });
});

describe('room for the status bar, camera cutout and navigation bar', () => {
  afterEach(() => { fx.insets = { top: 0, bottom: 0 }; });

  it.each([
    ['login', LoginScreen], ['registration', SignUpScreen], ['forgot password', ForgotPasswordScreen], ['reset password', ResetPasswordScreen],
  ])('%s keeps its content clear of them on any phone, and can scroll', async (_case, Screen) => {
    const padding = () => {
      const style = renderer.root.findByType('ScrollView' as never).props.contentContainerStyle;
      return [style.paddingTop ?? style.paddingVertical ?? style.padding, style.paddingBottom ?? style.paddingVertical ?? style.padding];
    };
    await act(async () => { renderer = create(<Screen />); });
    const [top, bottom] = padding();
    // A large punch hole with three buttons, then a small status bar with a gesture line.
    for (const insets of [{ top: 59, bottom: 48 }, { top: 24, bottom: 16 }]) {
      fx.insets = insets;
      await act(async () => { renderer.unmount(); renderer = create(<Screen />); });
      expect(padding()).toEqual([top + insets.top, bottom + insets.bottom]);
    }
  });
});
