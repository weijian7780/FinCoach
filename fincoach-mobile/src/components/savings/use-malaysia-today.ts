import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';

import { useResume } from '@/components/savings/use-resume';
import { malaysiaToday } from '@/lib/transaction-date';

/** Today in Malaysia, read again when the page or the app comes back to the front, so a page that
 * stays open past midnight does not keep yesterday. `refresh` reads it right before it is used. */
export function useMalaysiaToday() {
  const [today, setToday] = useState(() => malaysiaToday());
  const refresh = useCallback(() => {
    const now = malaysiaToday();
    setToday(now);
    return now;
  }, []);
  useFocusEffect(useCallback(() => { refresh(); }, [refresh]));
  useResume(refresh);
  return { today, refresh };
}
