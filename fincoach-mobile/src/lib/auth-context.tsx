import { GoogleSignin } from '@react-native-google-signin/google-signin';
import type { Session } from '@supabase/supabase-js';
import * as Linking from 'expo-linking';
import { makeRedirectUri } from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { deactivateDevice } from '@/lib/alerts';
import { isSessionEnded, retryDelay, SIGN_IN_NOT_FINISHED } from '@/lib/auth-recovery';
import { clearSession, findUnfinishedSignOut, readSession, savedSessionOwner, within, type SessionRead } from '@/lib/auth-session';
import { runEligibleAutomaticBackup } from '@/lib/backup-orchestrator';
import { googleAuthWebClientId, isGoogleOAuthConfigured, isSupabaseConfigured } from '@/lib/env';
import { clearCurrentExportUnlessOwner } from '@/lib/export-files';
import { getCurrentExpoPushToken, setCurrentExpoPushToken } from '@/lib/notification-platform';
import { forgetPendingSignOut, rememberPendingSignOut, type SignOutScope } from '@/lib/pending-sign-out';
import { ensureProfile, fetchProfile, updateProfileRow } from '@/lib/profile';
import { hadSavedSession, supabase } from '@/lib/supabase';
import type { Profile, ProfileUpdate } from '@/lib/types';

WebBrowser.maybeCompleteAuthSession();

if (isGoogleOAuthConfigured) {
  // webClientId is the Google "Web application" OAuth client. The native Android
  // client (matched by package name + SHA-1) is trusted automatically by Google;
  // the ID token Google returns is addressed to this web client, and Supabase
  // validates it against the same id listed under Authentication > Providers > Google.
  GoogleSignin.configure({ webClientId: googleAuthWebClientId });
}

type ActionResult = { ok: true; requiresEmailConfirmation?: boolean } | { ok: false; message: string };

/** ok: the saved session is gone from this phone. serverConfirmed: the server also signed out every
 * other device; when false, those may still be signed in. */
export type SignOutResult = { ok: true; serverConfirmed: boolean } | { ok: false };

/** 'failed': the saved session is still on this phone, so nothing may be shown until it is gone.
 * 'unchecked': at start, this phone cannot tell whether the saved session was signed out. */
export type SignOutStatus = 'idle' | 'working' | 'failed' | 'unchecked';

type AuthContextValue = {
  /** Asks this phone again whether the last logout was finished, for the status 'unchecked'. */
  checkSignOutAgain: () => void;
  loading: boolean;
  profile: Profile | null;
  refreshProfile: () => Promise<void>;
  resetPasswordForEmail: (email: string) => Promise<ActionResult>;
  session: Session | null;
  /** The last account was closed because its session expired or the server ended it, not by a logout. */
  sessionEnded: boolean;
  signInWithEmail: (email: string, password: string) => Promise<ActionResult>;
  signInWithGoogle: () => Promise<ActionResult>;
  signOut: () => Promise<SignOutResult>;
  /** The server did not confirm the last logout, so other devices may still be signed in. */
  signOutNotice: boolean;
  signOutStatus: SignOutStatus;
  signUpWithEmail: (email: string, password: string, fullName: string) => Promise<ActionResult>;
  updateProfile: (patch: ProfileUpdate) => Promise<ActionResult>;
};

const DEVICE_REMOVAL_WAIT_MS = 3000;
// Longer than the SDK keeps retrying a renewal, so this only runs out on a stuck connection.
const PREVIOUS_SIGN_OUT_WAIT_MS = 30_000;
// Grows with each try, so a slow secure store is waited for in the end.
const SECURE_READ_WAIT_MS = 5000;

const AuthContext = createContext<AuthContextValue | null>(null);

function requireSupabase() {
  if (!isSupabaseConfigured) {
    return 'Missing EXPO_PUBLIC_SUPABASE_URL or EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY.';
  }
  return null;
}

function getAuthRedirect(path: string) {
  return makeRedirectUri({
    native: Linking.createURL(path),
    path,
  });
}

// Which auth providers an email is already registered under (e.g. ['email'], ['google']).
// Used to prompt the user to sign in with their original method (account-collision pattern #2).
async function fetchAuthMethods(email: string): Promise<string[]> {
  const { data, error } = await supabase.rpc('auth_methods_for_email', {
    p_email: email.trim().toLowerCase(),
  });
  if (error) throw error;
  return (data as string[] | null) ?? [];
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [savedProfile, setProfile] = useState<Profile | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [signOutStatus, setSignOutStatus] = useState<SignOutStatus>('idle');
  const [signOutNotice, setSignOutNotice] = useState(false);
  const [sessionEnded, setSessionEnded] = useState(false);

  // Whose account is open: undefined until the phone's storage has been read, null when signed out.
  const owner = useRef<string | null | undefined>(undefined);
  // Goes up whenever the account changes. Slow work remembers the number it started with and
  // drops its result when the number has moved on, even if the same person signed in again.
  const generation = useRef(0);
  // While true no session may be shown: until the start has checked for an unfinished logout, and
  // from the tap on Logout until the saved session is confirmed gone.
  const locked = useRef(true);
  // The logout that is not finished yet, and whether the server confirmed it, kept for a second try.
  // The person is unknown (null) only when signing out before this phone could be read.
  const leaving = useRef<{ userId: string | null; scope: SignOutScope } | null>(null);
  const confirmed = useRef(false);
  const signOutOperation = useRef<Promise<SignOutResult> | null>(null);
  const previousSignOut = useRef<Promise<unknown>>(Promise.resolve());
  const continueStart = useRef(() => {});

  const showSession = useCallback((next: Session | null) => {
    const nextOwner = next?.user.id ?? null;
    if (nextOwner !== owner.current) {
      // The first account found at start replaces nobody, so the start's own work stays valid.
      if (owner.current !== undefined) generation.current += 1;
      owner.current = nextOwner;
      setProfile(null);
    }
    // A held export file belongs to one account; drop it on sign-out or account switch.
    // Token refreshes keep the same user id, so they leave it alone.
    clearCurrentExportUnlessOwner(nextOwner);
    setSession(next);
    if (next) setSessionEnded(false);
  }, []);

  /** The one way out of an account. Repeated calls join the logout that is already running. */
  const endSession = useCallback((requested: SignOutScope): Promise<SignOutResult> => {
    if (signOutOperation.current) return signOutOperation.current;
    if (owner.current) {
      leaving.current = { userId: owner.current, scope: requested };
      confirmed.current = false;
    }
    // A second try finishes the same logout. Cleaning up an ended session here must not turn into
    // signing the person out on their other devices.
    leaving.current ??= { userId: null, scope: requested };
    const { scope } = leaving.current;
    let { userId } = leaving.current;
    locked.current = true;
    generation.current += 1;
    showSession(null);
    setSessionEnded(scope === 'local');
    setSignOutStatus('working');
    setSignOutNotice(false);

    const run = async (): Promise<SignOutResult> => {
      // First of all, so that closing the app at any moment from here on cannot undo the logout.
      userId ??= await savedSessionOwner();
      if (userId) await rememberPendingSignOut({ userId, scope });
      const pushToken = getCurrentExpoPushToken();
      if (scope === 'global' && pushToken) {
        // Logout must still complete while offline; token reassignment is also enforced on next login.
        await within(deactivateDevice(pushToken), DEVICE_REMOVAL_WAIT_MS);
      }
      const { removed, serverConfirmed, settled } = await clearSession(scope);
      previousSignOut.current = settled;
      confirmed.current ||= serverConfirmed;
      if (!removed) {
        setSignOutStatus('failed');
        return { ok: false };
      }
      setCurrentExpoPushToken(null);
      leaving.current = null;
      await forgetPendingSignOut();
      locked.current = false;
      setSignOutStatus('idle');
      setSignOutNotice(scope === 'global' && !confirmed.current);
      return { ok: true, serverConfirmed: confirmed.current };
    };
    signOutOperation.current = run().finally(() => { signOutOperation.current = null; });
    return signOutOperation.current;
  }, [showSession]);

  /** Reads the saved session, checks it with the server and loads its profile.
   * Answers false only when the phone's storage could not be read. */
  const loadAccount = useCallback(async (): Promise<boolean> => {
    if (locked.current) return true;
    const started = generation.current;
    let read: SessionRead;
    try {
      read = await readSession();
    } catch (caught) {
      console.warn('The saved session could not be read yet; will retry.', caught);
      return false;
    }
    if (generation.current !== started) return true;
    if (read.status === 'empty') {
      const ended = owner.current === undefined ? await hadSavedSession : owner.current !== null;
      if (generation.current !== started) return true;
      showSession(null);
      if (ended) setSessionEnded(true);
      return true;
    }
    if (read.session) showSession(read.session);
    // The saved sign-in stays; the account check and the next refresh decide what may open.
    if (read.status === 'unavailable') return true;

    // getSession() only reads the locally-cached token; it never proves the token is
    // still valid. So we revalidate against the auth server with getUser() before
    // touching the profile. This is the single guard against stale sessions (project
    // switched, user deleted, token revoked) instead of reacting to a downstream FK error.
    const work = generation.current;
    const { data: verified, error } = await supabase.auth.getUser()
      .catch((caught: unknown) => ({ data: { user: null }, error: caught }));
    if (generation.current !== work) return true;

    if (isSessionEnded(error)) {
      // This is the only case where we clear the session.
      await endSession('local');
      return true;
    }
    // Any other error may pass (offline, rate limit, server hiccup) — keep the session and try
    // again later. A different person's answer must never be shown with this session.
    if (error || verified.user?.id !== owner.current || !verified.user) return true;

    // User is confirmed to exist in this project, so the profiles FK is guaranteed safe.
    try {
      const ensured = await ensureProfile(verified.user);
      if (generation.current === work) setProfile(ensured);
    } catch (caught) {
      // User is valid; a profile-load failure here is transient (network/RLS), not a
      // bad session — surface nothing destructive, leave profile for the next refresh.
      console.warn('Profile load failed for a valid user; will retry.', caught);
    }
    return true;
  }, [endSession, showSession]);

  const refreshProfile = useCallback(async () => { await loadAccount(); }, [loadAccount]);

  useEffect(() => {
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopListening: (() => void) | undefined;
    let latest = 0;

    // Starts only once an unfinished logout is ruled out or dealt with, because the SDK's first
    // report is the session saved on the phone.
    const listen = () => {
      const started = generation.current;
      const { data } = supabase.auth.onAuthStateChange((event, nextSession) => {
        // While signing out, a renewal that was already running may still report the old session.
        if (locked.current) return;
        // The bootstrap below decides the first state: here "no session" can also mean that a
        // renewal failed, and a late answer may be about an account that was closed meanwhile.
        if (event === 'INITIAL_SESSION' && (!nextSession || generation.current !== started)) return;
        if (!nextSession) {
          // Nobody asked for this: the session expired or the server ended it.
          if (owner.current !== null) setSessionEnded(true);
          showSession(null);
          return;
        }
        showSession(nextSession);

        const work = generation.current;
        // The SDK is still busy while it calls this listener, so its next request waits a moment.
        setTimeout(() => {
          if (generation.current !== work) return;
          fetchProfile(nextSession.user.id).then((row) => {
            if (row && generation.current === work) setProfile(row);
          }).catch(() => {});
        }, 0);
      });
      stopListening = () => data.subscription.unsubscribe();
    };

    // Authentication bootstrap intentionally hydrates provider state from Supabase.
    const bootstrap = async (attempt: number) => {
      latest += 1;
      const run = latest;
      const replaced = () => disposed || run !== latest;
      let read = false;
      try {
        // An unfinished logout comes first: its session is still on the phone but must stay closed.
        // Once the person has signed out from the page below, there is nothing left to check.
        let unfinished: SignOutScope | 'none' | 'unknown' = 'none';
        if (locked.current && !leaving.current) {
          unfinished = await findUnfinishedSignOut(SECURE_READ_WAIT_MS * (attempt + 1));
          if (replaced()) return;
          if (leaving.current) {
            // The person signed out from the page below while this check was running.
            unfinished = 'none';
          } else if (unfinished === 'none') {
            locked.current = false;
            setSignOutStatus('idle');
          } else if (unfinished !== 'unknown') {
            await endSession(unfinished);
          } else if (attempt > 0) {
            // One failed read may pass. After that the person can check again or sign out.
            setSignOutStatus('unchecked');
          }
        }
        if (replaced()) return;
        if (unfinished !== 'unknown') {
          if (!stopListening) listen();
          read = await loadAccount();
        }
      } catch (caught) {
        console.warn('The phone\'s storage could not be read yet; will retry.', caught);
      }
      if (replaced()) return;
      if (read || owner.current !== undefined) setLoading(false);
      else retry = setTimeout(() => void bootstrap(attempt + 1), retryDelay(attempt));
    };
    continueStart.current = () => {
      if (stopListening) return;
      clearTimeout(retry);
      void bootstrap(1);
    };
    void bootstrap(0);

    const appStateSubscription = AppState.addEventListener('change', (state) => {
      // Supabase recommends pausing token refresh when React Native is backgrounded.
      if (state === 'active') {
        supabase.auth.startAutoRefresh();
      } else {
        supabase.auth.stopAutoRefresh();
      }
    });

    return () => {
      disposed = true;
      generation.current += 1;
      clearTimeout(retry);
      stopListening?.();
      appStateSubscription.remove();
    };
  }, [endSession, loadAccount, showSession]);

  useEffect(() => {
    const userId = session?.user.id;
    if (!userId) return;

    const run = () => {
      void runEligibleAutomaticBackup(userId).catch((error) => {
        // Backup failure is persisted by the orchestrator and must never block login.
        console.warn('Automatic backup will retry after the next eligible foreground session.', error);
      });
    };

    run();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') run();
    });
    return () => subscription.remove();
  }, [session?.user.id]);

  /** A new login must not start while the last logout can still remove a saved session. */
  const readyToSignIn = useCallback(async (): Promise<ActionResult> => {
    await signOutOperation.current;
    const settled = await within(previousSignOut.current.then(() => true), PREVIOUS_SIGN_OUT_WAIT_MS);
    if (!settled || locked.current) {
      return { ok: false, message: 'FinCoach is still finishing your last sign out. Check your connection and try again.' };
    }
    // Should an old logout note have stayed behind, it must not sign this person out later.
    await forgetPendingSignOut();
    // Whatever a slow start is still reading is out of date from here on.
    if (!owner.current) generation.current += 1;
    return { ok: true };
  }, []);

  const signUpWithEmail = useCallback(
    async (email: string, password: string, fullName: string): Promise<ActionResult> => {
      const setupError = requireSupabase();
      if (setupError) {
        return { ok: false, message: setupError };
      }

      const ready = await readyToSignIn();
      if (!ready.ok) return ready;

      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          data: { full_name: fullName },
          emailRedirectTo: getAuthRedirect('/auth/callback'),
        },
      });

      if (error) {
        return { ok: false, message: error.message };
      }

      // Supabase hides "email already registered" to prevent email enumeration: instead
      // of an error it returns a user with an EMPTY identities array (and no session).
      // Detect that so we warn the user to log in, rather than the misleading "check your email".
      if (data.user && (data.user.identities?.length ?? 0) === 0) {
        let message = 'This email is already registered. Please log in instead.';
        try {
          const methods = await fetchAuthMethods(email);
          if (methods.includes('google') && !methods.includes('email')) {
            message = 'This email is registered with Google. Please continue with Google.';
          }
        } catch {
          // Keep the generic message if the lookup fails.
        }
        return { ok: false, message };
      }

      if (!data.session) {
        return { ok: true, requiresEmailConfirmation: true };
      }

      await refreshProfile();
      return { ok: true };
    },
    [readyToSignIn, refreshProfile],
  );

  const signInWithEmail = useCallback(
    async (email: string, password: string): Promise<ActionResult> => {
      const setupError = requireSupabase();
      if (setupError) {
        return { ok: false, message: setupError };
      }

      const ready = await readyToSignIn();
      if (!ready.ok) return ready;

      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) {
        let message = error.message;
        try {
          const methods = await fetchAuthMethods(email);
          if (methods.includes('google') && !methods.includes('email')) {
            message = 'This email is registered with Google. Please continue with Google.';
          }
        } catch {
          // Keep the original error if the lookup fails.
        }
        return { ok: false, message };
      }

      await refreshProfile();
      return { ok: true };
    },
    [readyToSignIn, refreshProfile],
  );

  const signInWithGoogle = useCallback(async (): Promise<ActionResult> => {
    const setupError = requireSupabase();
    if (setupError) {
      return { ok: false, message: setupError };
    }
    if (!isGoogleOAuthConfigured) {
      return { ok: false, message: 'Missing EXPO_PUBLIC_GOOGLE_AUTH_WEB_CLIENT_ID.' };
    }

    const ready = await readyToSignIn();
    if (!ready.ok) return ready;

    try {
      await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
      // Clear the cached account so the picker always lets the user choose.
      await GoogleSignin.signOut();
      const response = await GoogleSignin.signIn();

      if (response.type === 'cancelled' || !response.data?.idToken) {
        return { ok: false, message: 'Google sign in was cancelled.' };
      }

      // Account-collision pattern #2: if this email already has a password account but no
      // Google identity, don't silently create/link — ask them to use their original method.
      const googleEmail = response.data.user?.email;
      if (googleEmail) {
        try {
          const methods = await fetchAuthMethods(googleEmail);
          if (methods.includes('email') && !methods.includes('google')) {
            return {
              ok: false,
              message: 'You already have an account with this email. Please sign in with your email and password.',
            };
          }
        } catch {
          // If the lookup fails, fall through and let normal sign-in proceed.
        }
      }

      const { error } = await supabase.auth.signInWithIdToken({
        provider: 'google',
        token: response.data.idToken,
      }).catch((caught: unknown) => {
        // Supabase answers a refusal; it only throws when the phone cannot save the login.
        console.warn('The login could not be saved.', caught);
        throw new Error(SIGN_IN_NOT_FINISHED);
      });

      if (error) {
        return { ok: false, message: error.message };
      }

      await refreshProfile();
      return { ok: true };
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : 'Google sign in failed.';
      return { ok: false, message };
    }
  }, [readyToSignIn, refreshProfile]);

  const resetPasswordForEmail = useCallback(async (email: string): Promise<ActionResult> => {
    const setupError = requireSupabase();
    if (setupError) {
      return { ok: false, message: setupError };
    }

    const ready = await readyToSignIn();
    if (!ready.ok) return ready;

    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: getAuthRedirect('/auth/reset-password'),
    });
    return error ? { ok: false, message: error.message } : { ok: true };
  }, [readyToSignIn]);

  const updateProfile = useCallback(
    async (patch: ProfileUpdate): Promise<ActionResult> => {
      const userId = session?.user.id;
      if (!userId || userId !== owner.current) {
        return { ok: false, message: 'No active session found.' };
      }

      const work = generation.current;
      const { data, error } = await updateProfileRow(userId, patch);
      if (generation.current !== work) {
        // The save reached this person's own record, but their screens are closed by now.
        return { ok: false, message: 'No active session found.' };
      }
      if (error) {
        return { ok: false, message: error.message };
      }

      setProfile(data);
      return { ok: true };
    },
    [session],
  );

  const signOut = useCallback(async () => {
    const result = await endSession('global');
    continueStart.current();
    return result;
  }, [endSession]);

  const checkSignOutAgain = useCallback(() => {
    setSignOutStatus('idle');
    continueStart.current();
  }, []);

  // Checked on every render, so a profile can never appear with someone else's session.
  const profile = savedProfile && savedProfile.id === session?.user.id ? savedProfile : null;

  const value = useMemo(
    () => ({
      checkSignOutAgain,
      loading,
      profile,
      refreshProfile,
      resetPasswordForEmail,
      session,
      sessionEnded,
      signInWithEmail,
      signInWithGoogle,
      signOut,
      signOutNotice,
      signOutStatus,
      signUpWithEmail,
      updateProfile,
    }),
    [
      checkSignOutAgain,
      loading,
      profile,
      refreshProfile,
      resetPasswordForEmail,
      session,
      sessionEnded,
      signInWithEmail,
      signInWithGoogle,
      signOut,
      signOutNotice,
      signOutStatus,
      signUpWithEmail,
      updateProfile,
    ],
  );

  return <AuthContext value={value}>{children}</AuthContext>;
}

export function useAuth() {
  const context = use(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used inside AuthProvider.');
  }
  return context;
}
