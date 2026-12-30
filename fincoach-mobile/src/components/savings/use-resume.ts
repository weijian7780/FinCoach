import { useFocusEffect } from 'expo-router';
import { useCallback } from 'react';
import { AppState } from 'react-native';

/** Runs `refresh` when the app comes back to the front while this page is on top. */
export function useResume(refresh: () => void) {
  useFocusEffect(useCallback(() => {
    const subscription = AppState.addEventListener('change', (state) => { if (state === 'active') refresh(); });
    return () => subscription.remove();
  }, [refresh]));
}
