import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isBusyAnswer, isSessionEnded, noteRetryAfter, retryDelay } from '@/lib/auth-recovery';

beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-12-27T04:00:00Z') }); });
afterEach(() => { vi.useRealTimers(); });

const limited = (retryAfter?: string, status = 429) => ({
  status, headers: new Headers(retryAfter === undefined ? {} : { 'Retry-After': retryAfter }),
});

describe('what an auth error means', () => {
  it.each(['session_not_found', 'session_expired', 'user_not_found'])('ends the session on %s', (code) => {
    expect(isSessionEnded({ name: 'AuthApiError', status: 403, code })).toBe(true);
  });

  it('ends the session when the SDK reports it as missing', () => {
    expect(isSessionEnded({ name: 'AuthSessionMissingError', status: 400 })).toBe(true);
  });

  it.each([
    ['no error', null], ['a rate limit', { status: 429, code: 'over_request_rate_limit' }],
    ['a timeout', { status: 408, code: 'request_timeout' }], ['no connection', { name: 'AuthRetryableFetchError', status: 0 }],
    ['a server fault', { status: 503 }], ['an unclear token refusal', { status: 403, code: 'bad_jwt' }],
    ['a refusal without a code', { status: 401 }], ['something that is not an auth error', new Error('disk is busy')],
  ])('keeps the session on %s', (_case, error) => { expect(isSessionEnded(error)).toBe(false); });

  it('knows a busy server from one that refuses', () => {
    expect([408, 425, 429].every(isBusyAnswer)).toBe(true);
    expect([200, 400, 401, 403, 404].some(isBusyAnswer)).toBe(false);
  });
});

describe('waiting before the next try', () => {
  it('waits longer each time, at most a minute, and as long as the server asks', () => {
    expect([0, 1, 2, 3, 4, 5, 500].map(retryDelay)).toEqual([3000, 6000, 12_000, 24_000, 48_000, 60_000, 60_000]);
    expect(retryDelay()).toBe(60_000);

    for (const ignored of [limited(), limited('soon'), limited('90', 503)]) noteRetryAfter(ignored);
    expect(retryDelay(0)).toBe(3000);

    noteRetryAfter(limited('90'));
    noteRetryAfter(limited('5'));
    expect(retryDelay(0)).toBe(90_000);
    vi.setSystemTime(Date.now() + 89_000);
    expect(retryDelay(0)).toBe(3000);

    noteRetryAfter(limited(new Date(Date.now() + 120_000).toUTCString()));
    expect(retryDelay(0)).toBe(120_000);
  });
});
