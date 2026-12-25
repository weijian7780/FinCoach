import { Redirect } from 'expo-router';
import { useEffect } from 'react';

import { LoadingState } from '@/components/ui/loading-state';
import { useAuth } from '@/lib/auth-context';

const PROFILE_RETRY_MS = 3000;

export default function IndexRoute() {
  const { loading, profile, refreshProfile, session } = useAuth();
  // A signed-in person whose profile has not been read yet (for example, after opening
  // the app offline) is not a new user: setup would save empty answers over their profile.
  const profileUnread = !loading && Boolean(session) && !profile;

  useEffect(() => {
    if (!profileUnread) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      await refreshProfile().catch(() => {});
      if (active) timer = setTimeout(() => void read(), PROFILE_RETRY_MS);
    };
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [profileUnread, refreshProfile]);

  if (loading || profileUnread) {
    return <LoadingState label="Checking secure session" />;
  }

  if (!session) {
    return <Redirect href="/onboarding" />;
  }

  if (!profile?.onboarding_completed) {
    return <Redirect href="/profile/setup" />;
  }

  return <Redirect href="/(app)" />;
}
