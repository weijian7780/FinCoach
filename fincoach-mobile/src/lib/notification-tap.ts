import { readTappedAlert } from '@/lib/alerts';
import { routeForAlert } from '@/lib/alerts-domain';
import { within } from '@/lib/auth-session';
import type { NotificationSdk } from '@/lib/notification-platform';

// Longer than a normal answer takes.
const LOOK_UP_LIMIT_MS = 3000;
const REMEMBERED_TAPS = 50;
const INBOX = '/alerts';

type Tap = {
  actionIdentifier?: string;
  notification?: { date?: number; request?: { identifier?: string; content?: { data?: { alertId?: unknown } } } };
};

// The phone reports the tap that started the app twice, and keeps reporting the last one until it is cleared.
const handledTaps = new Set<string>();
let newestTap = 0;

/** The page a tapped notification leads to, or null when this tap leads nowhere: it was handled
 * already, or another notification was tapped since. Its alert is marked as read. The page itself is
 * only opened for an alert that the server says is this person's. Otherwise it is their inbox. */
export async function followNotificationTap(sdk: NotificationSdk, response: unknown, userId: string): Promise<string | null> {
  const { actionIdentifier, notification } = (response ?? {}) as Tap;
  const tap = [notification?.request?.identifier, notification?.date, actionIdentifier].join('|');
  if (handledTaps.has(tap)) return null;
  handledTaps.add(tap);
  if (handledTaps.size > REMEMBERED_TAPS) handledTaps.delete([...handledTaps][0]);
  newestTap += 1;
  const mine = newestTap;
  try { sdk.clearLastNotificationResponse?.(); } catch { /* This phone cannot forget it, so handledTaps has to. */ }

  const alertId = notification?.request?.content?.data?.alertId;
  const alert = typeof alertId === 'string' ? await within(readTappedAlert(alertId, userId), LOOK_UP_LIMIT_MS) : null;
  if (mine !== newestTap) return null;
  return alert ? routeForAlert(alert) : INBOX;
}
