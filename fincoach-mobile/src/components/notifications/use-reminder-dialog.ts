import { useCallback, useContext, useLayoutEffect, useRef } from 'react';

import { appDialog } from '@/components/ui/app-dialog';
import { AccountCovered } from '@/lib/account-cover';

type Buttons = Parameters<typeof appDialog.open>[2];

/** Opens dialogs that belong to this screen. The shared dialog sits above the account check, so
 * these are taken away when the screen closes or the access page covers it: nobody else may read
 * about a bill. The result tells whether the user could answer it. */
export function useReminderDialog() {
  const covered = useContext(AccountCovered);
  const screen = useRef<AbortController | null>(null);
  // A layout effect, so that they are gone before the next page is drawn.
  useLayoutEffect(() => {
    const controller = new AbortController();
    if (covered) controller.abort();
    screen.current = controller;
    return () => controller.abort();
  }, [covered]);
  return useCallback(async (title: string, message: string, buttons?: Buttons) => {
    const signal = screen.current?.signal;
    await appDialog.open(title, message, buttons, { signal });
    return !signal?.aborted;
  }, []);
}
