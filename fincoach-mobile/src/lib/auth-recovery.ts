// Decides what an auth error means and how long to wait before asking again. It holds no session
// and calls nothing, so the first screen and the Supabase client can both use it.

/** Supabase's own codes for "this session can never work again".
 * https://supabase.com/docs/guides/auth/debugging/error-codes */
const ENDED_SESSION_CODES = new Set(['session_not_found', 'session_expired', 'user_not_found']);

/** True only when the server confirmed that this session is over. Everything else (rate limits,
 * timeouts, no connection, server faults, unclear refusals) may pass, so the sign-in is kept. */
export function isSessionEnded(error: unknown): boolean {
  const { code, name } = (error ?? {}) as { code?: string; name?: string };
  // The SDK reports session_not_found under this name, without a code.
  return name === 'AuthSessionMissingError' || ENDED_SESSION_CODES.has(code ?? '');
}

/** Shown when the phone, not the server, stopped a login; the raw error is about its database. */
export const SIGN_IN_NOT_FINISHED = 'FinCoach could not finish signing you in on this phone. Make sure it has free storage space, then try again.';

/** The server was busy or limits requests: it said nothing about the session itself. */
export function isBusyAnswer(status: number): boolean {
  return status === 408 || status === 425 || status === 429;
}

const FIRST_RETRY_MS = 3000;
const LONGEST_RETRY_MS = 60_000;
let askAgainAt = 0;

/** Remembers how long a "too many requests" answer asked the app to wait, when it says so. */
export function noteRetryAfter(response: Pick<Response, 'status' | 'headers'>): void {
  if (response.status !== 429) return;
  const value = response.headers.get('Retry-After');
  if (!value) return;
  const until = /^\d+$/.test(value.trim()) ? Date.now() + Number(value) * 1000 : Date.parse(value);
  if (Number.isFinite(until)) askAgainAt = Math.max(askAgainAt, until);
}

/** Waits 3, 6, 12... seconds, at most a minute, and never less than the server asked for.
 * Without an attempt number it is the longest wait. */
export function retryDelay(attempt = Infinity): number {
  const backoff = Math.min(FIRST_RETRY_MS * 2 ** attempt, LONGEST_RETRY_MS);
  return Math.max(backoff, askAgainAt - Date.now());
}
