import { useIsFocused } from 'expo-router';
import { useCallback, useContext, useLayoutEffect, useRef } from 'react';

import { appDialog } from '@/components/ui/app-dialog';
import { AccountCovered } from '@/lib/account-cover';

type Buttons = Parameters<typeof appDialog.open>[2];

/** Opens dialogs that belong to this page. The shared dialog sits above every page, so these are
 * taken away when another page opens, this one closes, or the account access page covers it. The
 * result is false when this page is not in front, so that nothing was asked. */
export function useScreenDialog() {
  const covered = useContext(AccountCovered);
  const inFront = useIsFocused() && !covered;
  const screen = useRef<AbortController | null>(null);
  // A layout effect, so that they are gone before the next page is drawn.
  useLayoutEffect(() => {
    const controller = new AbortController();
    if (!inFront) controller.abort();
    screen.current = controller;
    return () => controller.abort();
  }, [inFront]);
  return useCallback((title: string, message: string, buttons?: Buttons) => {
    const signal = screen.current?.signal;
    if (!signal || signal.aborted) return false;
    void appDialog.open(title, message, buttons, { signal });
    return true;
  }, []);
}
