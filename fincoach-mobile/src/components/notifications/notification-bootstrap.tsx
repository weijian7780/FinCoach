import Constants from 'expo-constants';
import * as Device from 'expo-device';
import { router } from 'expo-router';
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { ensureNotificationPreferences } from '@/lib/alerts';
import { appDialog } from '@/components/ui/app-dialog';
import { useAuth } from '@/lib/auth-context';
import { configureForegroundNotificationHandler, loadNotificationSdk, subscribeToNotificationEvents } from '@/lib/notification-platform';
import { followNotificationTap } from '@/lib/notification-tap';
import { keepPhoneRegistered } from '@/lib/phone-registration';

function askForNotificationPermission(): Promise<boolean> {
  return new Promise((resolve) => {
    appDialog.open(
      'Stay on track with FinCoach',
      'Allow reminders for budgets, savings, spending records and bills. You can configure each type separately.',
      [
        { text: 'Not now', style: 'cancel', onPress: () => resolve(false) },
        { text: 'Allow notifications', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

export function NotificationBootstrap() {
  const { session } = useAuth();
  const userId = session?.user.id ?? null;

  useEffect(() => {
    let disposed = false;
    let removeListeners: (() => void) | undefined;

    loadNotificationSdk()
      .then((sdk) => {
        if (disposed) return;
        configureForegroundNotificationHandler(sdk);
        // The phone keeps the last tap, so one from before the login is followed after it.
        if (!userId) return;

        const follow = async (response: unknown) => {
          const route = await followNotificationTap(sdk, response, userId);
          if (route && !disposed) router.push(route as never);
        };
        removeListeners = subscribeToNotificationEvents(sdk, () => {}, (response) => void follow(response));

        const initialResponse = sdk.getLastNotificationResponse?.();
        if (initialResponse) void follow(initialResponse);
      })
      .catch(() => {
        // Native notification support becomes available after rebuilding the app binary.
      });

    return () => {
      disposed = true;
      removeListeners?.();
    };
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    // The settings decide what is sent, not whether this phone can receive it, so neither waits for the other.
    ensureNotificationPreferences(userId).catch(() => { /* The settings page makes them too. */ });

    const phone = keepPhoneRegistered({
      askPermission: askForNotificationPermission,
      deviceName: Device.modelName,
      loadSdk: loadNotificationSdk,
      platform: process.env.EXPO_OS ?? 'android',
      projectId: Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId ?? '',
      userId,
    });
    void phone.check();
    const appState = AppState.addEventListener('change', (state) => { if (state === 'active') void phone.check(); });

    return () => {
      phone.stop();
      appState.remove();
    };
  }, [userId]);

  return null;
}
