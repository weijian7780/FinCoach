import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient, processLock } from '@supabase/supabase-js';
import 'react-native-url-polyfill/auto';

import { isBusyAnswer, noteRetryAfter, retryDelay } from '@/lib/auth-recovery';
import { isSupabaseConfigured, supabasePublishableKey, supabaseUrl } from '@/lib/env';
import { withMalaysiaDay } from '@/lib/transaction-date';

const fallbackUrl = 'https://placeholder.supabase.co';
const fallbackKey = 'placeholder-publishable-key';
const projectUrl = isSupabaseConfigured ? supabaseUrl : fallbackUrl;

/** Where the SDK keeps the signed-in session. This is the SDK's own default name, so people who
 * are already signed in stay signed in; logout needs it to check that the session is gone. */
export const authStorageKey = `sb-${new URL(projectUrl).hostname.split('.')[0]}-auth-token`;

// The session entry as the SDK last saw it, and a renewed session the phone could not save yet.
let lastSession: string | null = null;
let unsavedSession: string | null = null;

/** Whether someone was signed in when the app started. Asked before the SDK starts, because the
 * SDK removes a session that the server has ended before any screen can see it. */
export const hadSavedSession: Promise<boolean> = readStoredSession().then((saved) => saved !== null, () => false);

function samePerson(one: string | null, other: string): boolean {
  const id = (saved: string) => (JSON.parse(saved) as { user?: { id?: string } }).user?.id;
  return one !== null && id(one) !== undefined && id(one) === id(other);
}

/** When a renewed session cannot be saved, the SDK (auth-js 2.110.8) drops it, although the server
 * has already replaced the old one, and rejects an internal promise that nobody handles. So a renewal
 * of the same person's session is kept in memory instead, and saved at a later read. A new login
 * still fails, because the person has to know that this phone cannot keep them signed in. */
async function saveForSdk(key: string, value: string): Promise<void> {
  try {
    await AsyncStorage.setItem(key, value);
  } catch (caught) {
    if (key !== authStorageKey || !samePerson(lastSession, value)) throw caught;
    console.warn('The renewed session is kept in memory until the phone can save it.', caught);
    unsavedSession = value;
    return;
  }
  if (key !== authStorageKey) return;
  unsavedSession = null;
  lastSession = value;
}

function forgetSession(): void {
  unsavedSession = null;
  lastSession = null;
}

const LONGEST_READ_WAIT_MS = 3000;

/** A failed read says nothing about who is signed in, so the SDK waits until the storage answers.
 * Passing the failure on would leave uncaught errors: the SDK reads the session for its listeners
 * without anyone waiting for the result. Answering "nothing saved" would sign the person out. */
async function readForSdk(key: string): Promise<string | null> {
  const renewed = key === authStorageKey ? unsavedSession : null;
  if (renewed !== null) {
    await AsyncStorage.setItem(key, renewed).then(() => {
      if (unsavedSession === renewed) unsavedSession = null;
    }, () => {});
    // Null again when it was saved just now, or when a logout removed it meanwhile.
    if (unsavedSession !== null) return unsavedSession;
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      const saved = await AsyncStorage.getItem(key);
      if (key === authStorageKey) lastSession = saved;
      return saved;
    } catch (caught) {
      if (attempt === 0) console.warn('The phone\'s storage cannot be read; waiting for it.', caught);
      await new Promise((resolve) => setTimeout(resolve, Math.min(250 * 2 ** attempt, LONGEST_READ_WAIT_MS)));
    }
  }
}

/** processLock also keeps each job's result in a promise that nobody reads, so a failed job became
 * an uncaught error as well as the caller's. Here the lock only sees jobs that succeed, and the
 * failure still reaches the caller. */
const sessionLock: typeof processLock = async (name, waitMs, job) => {
  const outcome = await processLock(name, waitMs, () => job().then(
    (value) => ({ failed: false as const, value }),
    (error: unknown) => ({ failed: true as const, error }),
  ));
  if (outcome.failed) throw outcome.error;
  return outcome.value;
};

let globalLogoutAccepted = false;

/** Whether the server accepted the last global logout, and forgets the answer. The SDK itself
 * reports success for 401, 403 and 404 too, where the server did not sign anyone out. */
export function takeGlobalLogoutAnswer(): boolean {
  const accepted = globalLogoutAccepted;
  globalLogoutAccepted = false;
  return accepted;
}

let renewalsPausedUntil = 0;

/** The SDK deletes an expired session after any refusal of its renewal, even "too many requests".
 * A busy server has not rejected the session, so that answer is reported as a failed connection,
 * which the SDK treats as temporary. It repeats those within seconds; the pause keeps the repeats
 * on the phone. A real rejection, and a token that still works, are left to the SDK. */
async function sendRequest(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const renewal = String(input).includes('/auth/v1/token?grant_type=refresh_token');
  if (renewal && Date.now() < renewalsPausedUntil) throw new Error('Session renewal is waiting for the server.');
  const response = await fetch(input, init);
  noteRetryAfter(response);
  if (String(input).includes('/auth/v1/logout?scope=global')) globalLogoutAccepted = response.ok;
  if (renewal && isBusyAnswer(response.status) && (await savedTokenExpired())) {
    renewalsPausedUntil = Date.now() + retryDelay();
    throw new Error('The server is too busy to renew the session.');
  }
  return response;
}

async function savedTokenExpired(): Promise<boolean> {
  const { expires_at: expiresAt = 0 } = JSON.parse((await readStoredSession()) ?? '{}') as { expires_at?: number };
  return expiresAt * 1000 <= Date.now();
}

export const supabase = createClient(
  projectUrl,
  isSupabaseConfigured ? supabasePublishableKey : fallbackKey,
  {
    auth: {
      autoRefreshToken: true,
      detectSessionInUrl: false,
      flowType: 'pkce',
      lock: sessionLock,
      persistSession: true,
      storage: {
        getItem: readForSdk,
        setItem: saveForSdk,
        removeItem: (key) => {
          if (key === authStorageKey) forgetSession();
          return AsyncStorage.removeItem(key);
        },
      },
      storageKey: authStorageKey,
    },
    global: { fetch: withMalaysiaDay(sendRequest) },
  },
);

/** The saved session exactly as stored, or null when there is none. */
export async function readStoredSession(): Promise<string | null> {
  return unsavedSession ?? AsyncStorage.getItem(authStorageKey);
}

/** Removes only the entries the SDK itself removes on logout; everything else on the phone stays. */
export async function removeStoredSession(): Promise<void> {
  forgetSession();
  await AsyncStorage.multiRemove([authStorageKey, `${authStorageKey}-code-verifier`, `${authStorageKey}-user`]);
}
