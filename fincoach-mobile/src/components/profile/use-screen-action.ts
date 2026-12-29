import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BackHandler } from 'react-native';

// A stuck connection gives Back again after this long.
const HOLD_BACK_MS = 30_000;
// The router needs a moment to change the page. Until then another tap would go one page too far.
const LEAVING_MS = 1000;

export type ScreenAction = {
  /** The user has not left, and the account is the same, so more may be sent. */
  isOpen: () => boolean;
  /** From now on Back waits for this action, because a request is on its way. */
  holdBack: () => void;
  /** Goes to another page, unless the user has already gone somewhere else. */
  leave: (go: () => void) => void;
};

/** Runs one action at a time on a screen: a second tap, or another button, does nothing meanwhile. */
export function useScreenAction<Name extends string>() {
  // A ref, not state, so a fast second tap is stopped before the next render.
  const running = useRef<{ name: Name; heldSince: number } | null>(null);
  const focused = useRef(false);
  const leftAt = useRef(-Infinity);
  const [busy, setBusy] = useState<Name | null>(null);

  const isLeaving = useCallback(() => Math.abs(Date.now() - leftAt.current) < LEAVING_MS, []);
  /** Asks the router for another page, once. */
  const navigate = useCallback((go: () => void) => {
    if (isLeaving()) return;
    leftAt.current = Date.now();
    go();
  }, [isLeaving]);

  useEffect(() => () => { running.current = null; }, []);

  /** True while Back has to wait. */
  const isBackHeld = useCallback(() => running.current !== null && Date.now() - running.current.heldSince < HOLD_BACK_MS, []);
  /** True when Back is accepted. That ends what is still waiting here, before the page has even closed:
   * nothing more is sent or opened. A request that was sent already goes on. Should the page stay open
   * after all, it can be used again. */
  const acceptBack = useCallback(() => {
    if (isBackHeld()) return false;
    if (running.current) {
      running.current = null;
      setBusy(null);
    }
    return true;
  }, [isBackHeld]);
  const goBack = useCallback((go: () => void) => { if (acceptBack()) navigate(go); }, [acceptBack, navigate]);

  // Only while this screen is on top: under another page, Back belongs to that page.
  useFocusEffect(useCallback(() => {
    focused.current = true;
    leftAt.current = -Infinity;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => !acceptBack());
    return () => {
      focused.current = false;
      subscription.remove();
    };
  }, [acceptBack]));

  /** The running action, also before the screen has been drawn with it. */
  const current = useCallback(() => running.current?.name ?? null, []);

  const run = useCallback(async (name: Name, work: (action: ScreenAction) => Promise<void>) => {
    if (running.current || isLeaving()) return;
    const mine = { name, heldSince: 0 };
    running.current = mine;
    setBusy(name);
    const isOpen = () => running.current === mine;
    try {
      await work({
        isOpen,
        holdBack: () => { mine.heldSince = Date.now(); },
        leave: (go) => { if (isOpen() && focused.current) navigate(go); },
      });
    } finally {
      if (isOpen()) {
        running.current = null;
        setBusy(null);
      }
    }
  }, [isLeaving, navigate]);

  return { busy, current, goBack, isBackHeld, run };
}
