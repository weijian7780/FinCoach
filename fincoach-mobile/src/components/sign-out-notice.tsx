import { useEffect } from 'react';

import { appDialog } from '@/components/ui/app-dialog';
import { useAuth } from '@/lib/auth-context';

/** Sits outside the screens, which are all closed by the time a logout finishes. */
export function SignOutNotice() {
  const { signOutNotice } = useAuth();

  useEffect(() => {
    if (!signOutNotice) return;
    void appDialog.open(
      'Signed out on this phone',
      'The server did not confirm it, so your other devices may still be signed in.',
    );
  }, [signOutNotice]);

  return null;
}
