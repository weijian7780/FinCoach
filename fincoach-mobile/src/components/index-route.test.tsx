import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// This test is kept outside src/app, where every file becomes a screen.
import IndexRoute from '@/app/index';

const fx = vi.hoisted(() => ({ auth: {} as Record<string, unknown> }));

vi.mock('expo-router', () => ({ Redirect: 'Redirect' }));
vi.mock('@/components/ui/loading-state', () => ({ LoadingState: 'LoadingState' }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => fx.auth }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = { user: { id: 'student' } };
let renderer: ReactTestRenderer;

const open = async (auth: Record<string, unknown>) => {
  fx.auth = { loading: false, profile: null, refreshProfile: vi.fn(async () => {}), session: null, ...auth };
  await act(async () => { renderer = create(<IndexRoute />); });
};
const target = () => renderer.root.findAllByType('Redirect' as never).map((item) => item.props.href);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => { await act(async () => { renderer.unmount(); }); vi.useRealTimers(); });

describe('first screen', () => {
  it('never sends a signed-in person to setup while their profile is unread', async () => {
    const refreshProfile = vi.fn(async () => {});
    await open({ session, refreshProfile });
    expect(target()).toEqual([]);
    expect(refreshProfile).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(refreshProfile).toHaveBeenCalledTimes(2);

    fx.auth = { ...fx.auth, profile: { onboarding_completed: true } };
    await act(async () => { renderer.update(<IndexRoute />); });
    expect(target()).toEqual(['/(app)']);
    await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
    expect(refreshProfile).toHaveBeenCalledTimes(2);
  });

  it('asks less and less often while the profile stays unread', async () => {
    const refreshProfile = vi.fn(async () => {});
    await open({ session, refreshProfile });
    const calls: number[] = [];
    for (let minute = 0; minute < 5; minute += 1) {
      const before = refreshProfile.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      calls.push(refreshProfile.mock.calls.length - before);
    }
    expect(calls[0]).toBeLessThanOrEqual(4);
    expect(calls.slice(1).every((count) => count === 1)).toBe(true);
  });

  it('asks a person whose session ended to log in instead of showing the welcome pages', async () => {
    await open({ sessionEnded: true });
    expect(target()).toEqual(['/auth/login']);
  });

  it('still sends a new user to setup and a visitor to the welcome pages', async () => {
    await open({ session, profile: { onboarding_completed: false } });
    expect(target()).toEqual(['/profile/setup']);
    await act(async () => { renderer.unmount(); });
    await open({});
    expect(target()).toEqual(['/onboarding']);
  });
});
