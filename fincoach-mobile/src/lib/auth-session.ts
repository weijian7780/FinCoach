import type { Session } from '@supabase/supabase-js';

import { forgetPendingSignOut, readPendingSignOuts, type SignOutScope } from '@/lib/pending-sign-out';
import { readStoredSession, removeStoredSession, supabase, takeGlobalLogoutAnswer } from '@/lib/supabase';

/** How long logout waits for the SDK. An expired token offline keeps it busy for about 25 seconds. */
const SDK_SIGN_OUT_WAIT_MS = 8000;
const LAST_CHECK_WAIT_MS = 1000;

/** The result, or undefined when the work fails or takes longer than the limit. */
export function within<T>(work: Promise<T>, limitMs: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), limitMs);
    const finish = (value?: T) => { clearTimeout(timer); resolve(value); };
    work.then(finish, () => finish());
  });
}

/** The saved session, or null when the entry is damaged and names nobody. */
function parseSession(saved: string): Session | null {
  try {
    const session = JSON.parse(saved) as Partial<Session> | null;
    return session?.user?.id ? session as Session : null;
  } catch {
    return null;
  }
}

export type SessionRead =
  | { status: 'ready'; session: Session }
  | { status: 'empty' }
  /** Someone is signed in, but their expired token could not be renewed just now. */
  | { status: 'unavailable'; session: Session | null };

/** getSession() also answers "no session" when a renewal fails, so an empty answer with an error
 * is checked against the phone's storage. Throws when the storage itself cannot be read. */
export async function readSession(): Promise<SessionRead> {
  const { data, error } = await supabase.auth.getSession();
  if (data.session) return { status: 'ready', session: data.session };
  const saved = error ? await readStoredSession() : null;
  return saved === null ? { status: 'empty' } : { status: 'unavailable', session: parseSession(saved) };
}

/** Whose session is saved on the phone, or null when there is none or it cannot be read. */
export async function savedSessionOwner(): Promise<string | null> {
  const saved = await readStoredSession().catch(() => null);
  return saved === null ? null : parseSession(saved)?.user.id ?? null;
}

/** The kind of logout that was cut off, or failed, while its session is still on the phone.
 * 'unknown': the secure store may hold a note about this session but cannot be read just now.
 * Throws when the main storage cannot be read, because then nobody can tell. */
export async function findUnfinishedSignOut(secureWaitMs: number): Promise<SignOutScope | 'none' | 'unknown'> {
  const { notes, complete } = await readPendingSignOuts(secureWaitMs);
  const saved = await readStoredSession();
  if (saved !== null) {
    const owner = parseSession(saved)?.user.id;
    const leaving = notes.filter((note) => !owner || note.userId === owner);
    if (leaving.length > 0) return leaving.some((note) => note.scope === 'global') ? 'global' : 'local';
    if (!complete) return 'unknown';
  }
  // The session is gone already, or someone else has signed in since.
  if (notes.length > 0) await forgetPendingSignOut();
  return 'none';
}

export type ClearedSession = {
  /** Checked in the phone's storage, not assumed from the SDK's answer. */
  removed: boolean;
  /** The server accepted a global logout, so other devices are signed out too. An answer such as
   * "unknown token" does not count: this phone may be clean while another device is still signed in. */
  serverConfirmed: boolean;
  /** Ends when no earlier request can touch the saved session any more. A new login waits for it. */
  settled: Promise<unknown>;
};

/** Signs out and makes sure the saved session is gone. Never throws. */
export async function clearSession(scope: SignOutScope): Promise<ClearedSession> {
  takeGlobalLogoutAnswer();
  const request = supabase.auth.signOut({ scope }).then(({ error }) => !error, () => false);
  const answer = await within(request, SDK_SIGN_OUT_WAIT_MS);
  const serverConfirmed = takeGlobalLogoutAnswer();
  let settled: Promise<unknown> = request;
  let removed = false;
  try {
    // The SDK gives up before removing anything when it cannot renew an expired token.
    if (answer === undefined || (await readStoredSession()) !== null) {
      await removeStoredSession();
      // The SDK runs its work in order. This second call comes after any renewal that is still
      // running, and removes the old session again should that renewal have saved it.
      settled = supabase.auth.signOut({ scope: 'local' }).catch(() => {});
      await within(settled, LAST_CHECK_WAIT_MS);
    }
    removed = (await readStoredSession()) === null;
  } catch (caught) {
    console.warn('The saved session could not be removed from this phone.', caught);
  }
  return { removed, serverConfirmed, settled };
}
