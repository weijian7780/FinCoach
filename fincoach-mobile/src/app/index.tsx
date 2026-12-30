import { Redirect } from 'expo-router';
import { useEffect } from 'react';

import { LoadingState } from '@/components/ui/loading-state';
import { useAuth } from '@/lib/auth-context';
import { retryDelay } from '@/lib/auth-recovery';

export default function IndexRoute() {
  const { loading, profile, refreshProfile, session, sessionEnded } = useAuth();
  // A signed-in person whose profile has not been read yet (for example, after opening
  // the app offline) is not a new user: setup would save empty answers over their profile.
  const profileUnread = !loading && Boolean(session) && !profile;

  useEffect(() => {
    if (!profileUnread) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (attempt: number) => {
      await refreshProfile().catch(() => {});
      if (active) timer = setTimeout(() => void read(attempt + 1), retryDelay(attempt));
    };
    void read(0);
    return () => { active = false; clearTimeout(timer); };
  }, [profileUnread, refreshProfile]);

  if (loading || profileUnread) {
    return <LoadingState label="Checking secure session" />;
  }

  if (!session) {
    // The welcome pages are for visitors; someone whose session ended only has to log in again.
    return <Redirect href={sessionEnded ? '/auth/login' : '/onboarding'} />;
  }

  if (!profile?.onboarding_completed) {
    return <Redirect href="/profile/setup" />;
  }

  return <Redirect href="/(app)" />;
}
