import { DateTimePicker as ExpoDateTimePicker } from '@expo/ui/community/datetime-picker';
import { MaterialIcons } from '@expo/vector-icons';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Modal, Pressable, ScrollView, StyleSheet, Switch, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AppText as Text } from '@/components/ui/app-text';
import { appDialog } from '@/components/ui/app-dialog';
import { authColors, authFont } from '@/constants/auth-theme';
import { changedSettings, ensureNotificationPreferences, saveNotificationPreferences } from '@/lib/alerts';
import {
  BUDGET_WARNING_PERCENT_OPTIONS,
  DEFAULT_BUDGET_WARNING_PERCENT,
  formatLeadDays,
  formatNotificationTime,
  formatSpendingSchedule,
  normalizeReminderTime,
} from '@/lib/alerts-domain';
import { useAuth } from '@/lib/auth-context';
import { loadBudgetWarningPercent, saveBudgetWarningPercent } from '@/lib/budget-warning-setting';
import { loadNotificationSdk, openNotificationSettings } from '@/lib/notification-platform';
import type {
  NotificationPreferences,
  NotificationPreferencesUpdate,
  SpendingFrequency,
} from '@/lib/types';

const weekdayOptions = [
  { value: 1, label: 'Monday' }, { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' }, { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' }, { value: 6, label: 'Saturday' },
  { value: 0, label: 'Sunday' },
];

const leadDayOptions = [0, 1, 3, 7, 14, 30];

type SheetKind = 'savings' | 'spending';
type SheetPage = 'main' | 'repeat' | 'weekday' | 'leadDays';

function normalizePreferenceTimes(preferences: NotificationPreferences): NotificationPreferences {
  return {
    ...preferences,
    savings_reminder_time: normalizeReminderTime(preferences.savings_reminder_time) ?? preferences.savings_reminder_time,
    spending_reminder_time: normalizeReminderTime(preferences.spending_reminder_time) ?? preferences.spending_reminder_time,
    default_bill_reminder_time: normalizeReminderTime(preferences.default_bill_reminder_time) ?? preferences.default_bill_reminder_time,
  };
}

/** Whether the phone shows notifications of FinCoach, or null when it does not say. */
function readPhonePermission(): Promise<boolean | null> {
  return loadNotificationSdk().then(async (sdk) => (await sdk.getPermissionsAsync()).status === 'granted').catch(() => null);
}

function dateForTime(value: string) {
  const normalized = normalizeReminderTime(value) ?? '09:00';
  const [hour, minute] = normalized.split(':').map(Number);
  const date = new Date();
  date.setHours(hour, minute, 0, 0);
  return date;
}

function timeForDate(value: Date) {
  return `${String(value.getHours()).padStart(2, '0')}:${String(value.getMinutes()).padStart(2, '0')}`;
}

export default function NotificationSettingsScreen() {
  const { session } = useAuth();
  const userId = session?.user.id;
  // Another account gets a new page, so nothing still loading or saving carries over.
  return <NotificationSettings key={userId ?? 'signed-out'} userId={userId} />;
}

function NotificationSettings({ userId }: { userId?: string }) {
  const insets = useSafeAreaInsets();
  /** The settings as the server last gave them. */
  const [confirmed, setConfirmed] = useState<NotificationPreferences | null>(null);
  /** A choice that is being saved, and the version of the settings it was made on. */
  const [pending, setPending] = useState<{ patch: NotificationPreferencesUpdate; version: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [phoneEnabled, setPhoneEnabled] = useState<boolean | null>(null);
  const [sheetKind, setSheetKind] = useState<SheetKind | null>(null);
  const [sheetPage, setSheetPage] = useState<SheetPage>('main');
  const [draft, setDraft] = useState<NotificationPreferences | null>(null);
  /** The settings the sheet was opened with, to tell what was changed on it. */
  const [opened, setOpened] = useState<NotificationPreferences | null>(null);
  const [warningPercent, setWarningPercent] = useState(DEFAULT_BUDGET_WARNING_PERCENT);
  const [warningSheetOpen, setWarningSheetOpen] = useState(false);
  // Only the newest read counts.
  const lastRead = useRef(0);
  // Counts requests and answers, to know which of them overlapped.
  const clock = useRef(0);
  const lastAnswer = useRef({ at: 0, version: '' });
  const lastPermissionRead = useRef(0);
  const shown = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // The choice is shown before the answer comes. Once the server has another version, that one tells
  // what is true: it has this choice already, or somebody else has changed the settings.
  const preferences = confirmed && pending?.version === confirmed.updated_at ? { ...confirmed, ...pending.patch } : confirmed;
  const saving = pending !== null;

  /** Shows settings from the server, unless a newer answer is there already. An answer to a request
   * that began after the last one is newer. When they overlapped, the version decides: its text sorts
   * by time down to the microsecond, which a Date would lose. */
  const showAnswer = useCallback((row: NotificationPreferences, began: number) => {
    if (began < lastAnswer.current.at && row.updated_at < lastAnswer.current.version) return;
    lastAnswer.current = { at: ++clock.current, version: row.updated_at };
    setConfirmed(normalizePreferenceTimes(row));
  }, []);

  const readPermission = useCallback(async () => {
    const read = ++lastPermissionRead.current;
    const permission = await readPhonePermission();
    if (read === lastPermissionRead.current) setPhoneEnabled(permission);
  }, []);

  /** `quietly` changes only the values: nothing blinks, and what is shown stays when it fails. */
  const load = useCallback(async (quietly = false) => {
    if (!userId) return;
    const read = ++lastRead.current;
    const began = ++clock.current;
    if (!quietly) {
      setLoading(true);
      setError(null);
    }
    try {
      const [savedPreferences, savedWarningPercent] = await Promise.all([
        ensureNotificationPreferences(userId),
        loadBudgetWarningPercent(userId),
        readPermission(),
      ]);
      if (read !== lastRead.current) return;
      shown.current = true;
      showAnswer(savedPreferences, began);
      setWarningPercent(savedWarningPercent);
      setError(null);
    }
    catch {
      if (read === lastRead.current && !(quietly && shown.current)) setError('Could not load notification settings. Check your connection and try again.');
    }
    finally { if (read === lastRead.current) setLoading(false); }
  }, [readPermission, showAnswer, userId]);

  useFocusEffect(useCallback(() => {
    void load();
    return () => { lastRead.current += 1; };
  }, [load]));

  // Back from the phone's settings, or after a while: the permission and the settings may have changed.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => { if (state === 'active') void load(true); });
    return () => subscription.remove();
  }, [load]);

  function updateDraft<K extends keyof NotificationPreferences>(
    key: K,
    value: NotificationPreferences[K],
  ) {
    // Not after Done was tapped, because that save would leave it out.
    if (!saving) setDraft((current) => current ? { ...current, [key]: value } : current);
  }

  /** Saves these settings for the user who was looking at `seen`. The answer is null when they are
   * saved, and otherwise the settings as they are now, as far as anybody knows. */
  async function persistPatch(patch: NotificationPreferencesUpdate, seen: NotificationPreferences | null = preferences) {
    if (!userId || !seen || !confirmed || saving) return seen;
    const began = ++clock.current;
    setPending({ patch, version: confirmed.updated_at });
    const result = await saveNotificationPreferences(seen, patch, { stillOpen: () => mounted.current });
    if (!mounted.current) return null;
    const answer = result.status === 'saved' ? result.settings : result.latest;
    if (answer) showAnswer(answer, began);
    setPending(null);
    if (result.status === 'saved') return null;
    appDialog.open('Could not save', 'Check your connection and try again.');
    return answer ? normalizePreferenceTimes(answer) : seen;
  }

  async function chooseWarningPercent(percent: number) {
    if (!userId) return;
    const previous = warningPercent;
    lastRead.current += 1;
    setWarningPercent(percent);
    setWarningSheetOpen(false);
    try {
      setWarningPercent(await saveBudgetWarningPercent(userId, percent));
    } catch {
      setWarningPercent(previous);
      appDialog.open('Could not save', 'Try choosing the warning level again.');
    }
  }

  function openSheet(kind: SheetKind) {
    if (!preferences) return;
    setDraft({ ...preferences });
    setOpened(preferences);
    setSheetPage('main');
    setSheetKind(kind);
  }

  function closeSheet() {
    if (saving) return;
    setSheetKind(null);
    setSheetPage('main');
    setDraft(null);
  }

  async function saveSheet() {
    if (!draft || !opened || !sheetKind) return;
    const reminderTime = normalizeReminderTime(
      sheetKind === 'savings'
        ? draft.savings_reminder_time
        : draft.spending_reminder_time,
    );
    if (!reminderTime) {
      appDialog.open('Check reminder time', 'Choose a valid reminder time.');
      return;
    }

    const answers: NotificationPreferencesUpdate = sheetKind === 'savings'
      ? {
        savings_enabled: draft.savings_enabled,
        savings_lead_days: draft.savings_lead_days,
        savings_reminder_time: reminderTime,
      }
      : {
        spending_enabled: draft.spending_enabled,
        spending_frequency: draft.spending_frequency,
        spending_weekday: draft.spending_frequency === 'weekly'
          ? (draft.spending_weekday ?? 1)
          : null,
        spending_reminder_time: reminderTime,
      };

    // Only what was changed here, so that another phone's change to the rest stays.
    const patch = changedSettings(opened, answers);
    const latest = Object.keys(patch).length ? await persistPatch(patch, opened) : null;
    if (!latest) {
      closeSheet();
      return;
    }
    // The sheet stays open on the newest settings, with the user's own choices, so Done is a new decision.
    setOpened(latest);
    setDraft({ ...latest, ...patch });
  }

  return (
    <View style={styles.screen}>
      <View style={[styles.topBar, { paddingTop: insets.top + 8 }]}>
        <Pressable accessibilityLabel="Go back" onPress={() => router.back()} style={styles.roundButton}><MaterialIcons name="arrow-back" size={24} color={authColors.onSurface} /></Pressable>
        <Text style={styles.heading}>Notification settings</Text>
        <View style={styles.roundButton} />
      </View>

      {loading ? <View style={styles.center}><ActivityIndicator color={authColors.primary} /><Text style={styles.helper}>Loading settings…</Text></View> : error || !preferences ? (
        <View style={styles.center}><MaterialIcons name="cloud-off" size={30} color={authColors.error} /><Text style={styles.error}>{error ?? 'Settings are unavailable.'}</Text><Pressable onPress={() => void load()} style={styles.primaryButton}><Text style={styles.primaryText}>Retry</Text></Pressable></View>
      ) : (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{
            paddingHorizontal: 20,
            paddingTop: 8,
            paddingBottom: insets.bottom + 32,
            gap: 14,
          }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Manage phone notification permission"
            onPress={() => void openNotificationSettings()}
            style={({ pressed }) => [styles.phoneCard, pressed && styles.pressed]}>
            <View style={[styles.iconCircle, { backgroundColor: '#E7F7EE' }]}>
              <MaterialIcons name="notifications-none" size={23} color="#2EAD6B" />
            </View>
            <View style={styles.rowText}>
              <Text style={styles.rowTitle}>Phone notifications</Text>
              <Text style={styles.rowDescription}>
                {phoneEnabled === null ? 'Check device settings' : phoneEnabled ? 'Enabled' : 'Off'}
              </Text>
            </View>
            <Text style={styles.manageLink}>Manage</Text>
          </Pressable>

          <Text style={styles.sectionTitle}>Alerts</Text>
          <View style={styles.groupCard}>
            <PreferenceRow
              icon="account-balance-wallet"
              iconColor="#BA1A1A"
              iconBackground="#FCE8E8"
              title="Budget alerts"
              description={`${warningPercent}% warning and limit exceeded`}
              enabled={preferences.budget_enabled}
              disabled={saving}
              onToggle={(value) => void persistPatch({ budget_enabled: value })}
              onOpen={() => setWarningSheetOpen(true)}
            />
            <View style={styles.divider} />
            <PreferenceRow
              icon="savings"
              iconColor="#06A96B"
              iconBackground="#E5F8EF"
              title="Savings reminders"
              description={`${preferences.savings_lead_days === 0 ? 'On deadline day' : `${formatLeadDays(preferences.savings_lead_days)} before`} · ${formatNotificationTime(preferences.savings_reminder_time)}`}
              enabled={preferences.savings_enabled}
              disabled={saving}
              onToggle={(value) => void persistPatch({ savings_enabled: value })}
              onOpen={() => openSheet('savings')}
            />
          </View>

          <Text style={styles.sectionTitle}>Reminders</Text>
          <View style={styles.groupCard}>
            <PreferenceRow
              icon="insights"
              iconColor="#7C4DFF"
              iconBackground="#EEE9FF"
              title="Spending check-in"
              description={formatSpendingSchedule(
                preferences.spending_frequency,
                preferences.spending_weekday,
                preferences.spending_reminder_time,
              )}
              enabled={preferences.spending_enabled}
              disabled={saving}
              onToggle={(value) => void persistPatch({ spending_enabled: value })}
              onOpen={() => openSheet('spending')}
            />
            <View style={styles.divider} />
            <PreferenceRow
              icon="format-list-bulleted"
              iconColor={authColors.primary}
              iconBackground={authColors.primaryFixed}
              title="Manage reminders"
              description="Bills, payments and other due dates"
              onOpen={() => router.push('/alerts/reminders' as never)}
            />
          </View>

          <View style={styles.autoSave}>
            {saving
              ? <ActivityIndicator size="small" color={authColors.primary} />
              : <View style={styles.savedIcon}><MaterialIcons name="check" size={15} color={authColors.primary} /></View>}
            <Text style={styles.autoSaveText}>{saving ? 'Saving changes…' : 'Changes save automatically'}</Text>
          </View>
        </ScrollView>
      )}

      <PreferenceSheet
        visible={sheetKind !== null}
        kind={sheetKind}
        page={sheetPage}
        draft={draft}
        saving={saving}
        bottomInset={insets.bottom}
        onClose={closeSheet}
        onPageChange={setSheetPage}
        onUpdate={updateDraft}
        onDone={() => void saveSheet()}
      />

      <BudgetWarningSheet
        visible={warningSheetOpen}
        selected={warningPercent}
        bottomInset={insets.bottom}
        onClose={() => setWarningSheetOpen(false)}
        onSelect={(percent) => void chooseWarningPercent(percent)}
      />
    </View>
  );
}

function BudgetWarningSheet({
  visible,
  selected,
  bottomInset,
  onClose,
  onSelect,
}: {
  visible: boolean;
  selected: number;
  bottomInset: number;
  onClose: () => void;
  onSelect: (percent: number) => void;
}) {
  return (
    <Modal
      animationType="slide"
      hardwareAccelerated
      onRequestClose={onClose}
      presentationStyle="overFullScreen"
      statusBarTranslucent
      transparent
      visible={visible}>
      <View style={styles.modalRoot}>
        <Pressable accessibilityLabel="Close budget warning settings" onPress={onClose} style={styles.backdrop} />
        <View style={[styles.sheet, { paddingBottom: Math.max(bottomInset, 14) }]}>
          <View style={styles.grabber} />
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            showsVerticalScrollIndicator={false}
            contentContainerStyle={styles.sheetContent}>
            <View style={styles.sheetTitleBlock}>
              <Text style={styles.sheetTitle}>Warn me at</Text>
              <Text style={styles.sheetDescription}>
                Get a warning when spending reaches this share of a budget limit. You are always told when a limit is exceeded. Saved on this phone.
              </Text>
            </View>
            <View style={[styles.optionList, { paddingHorizontal: 0 }]}>
              {BUDGET_WARNING_PERCENT_OPTIONS.map((percent) => (
                <SelectionOption
                  key={percent}
                  label={`${percent}% of the limit`}
                  selected={selected === percent}
                  onPress={() => onSelect(percent)}
                />
              ))}
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

type PreferenceRowProps = {
  icon: keyof typeof MaterialIcons.glyphMap;
  iconColor: string;
  iconBackground: string;
  title: string;
  description: string;
  enabled?: boolean;
  disabled?: boolean;
  onToggle?: (value: boolean) => void;
  onOpen?: () => void;
};

function PreferenceRow({
  icon,
  iconColor,
  iconBackground,
  title,
  description,
  enabled,
  disabled = false,
  onToggle,
  onOpen,
}: PreferenceRowProps) {
  const identity = (
    <>
      <View style={[styles.iconCircle, { backgroundColor: iconBackground }]}>
        <MaterialIcons name={icon} size={22} color={iconColor} />
      </View>
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        <Text style={styles.rowDescription}>{description}</Text>
      </View>
    </>
  );

  return (
    <View style={styles.preferenceRow}>
      {onOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open ${title} settings`}
          onPress={onOpen}
          style={({ pressed }) => [styles.preferenceMain, pressed && styles.pressed]}>
          {identity}
        </Pressable>
      ) : (
        <View style={styles.preferenceMain}>{identity}</View>
      )}
      {enabled !== undefined && onToggle ? (
        <Switch
          accessibilityLabel={`${title} ${enabled ? 'enabled' : 'disabled'}`}
          disabled={disabled}
          value={enabled}
          onValueChange={onToggle}
          trackColor={{ false: authColors.surfaceContainerHigh, true: authColors.primary }}
          thumbColor="#FFFFFF"
        />
      ) : null}
      {onOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open ${title} settings`}
          hitSlop={8}
          onPress={onOpen}
          style={styles.chevronButton}>
          <MaterialIcons name="chevron-right" size={26} color={authColors.outline} />
        </Pressable>
      ) : null}
    </View>
  );
}

type PreferenceSheetProps = {
  visible: boolean;
  kind: SheetKind | null;
  page: SheetPage;
  draft: NotificationPreferences | null;
  saving: boolean;
  bottomInset: number;
  onClose: () => void;
  onPageChange: (page: SheetPage) => void;
  onUpdate: <K extends keyof NotificationPreferences>(
    key: K,
    value: NotificationPreferences[K],
  ) => void;
  onDone: () => void;
};

function PreferenceSheet({
  visible,
  kind,
  page,
  draft,
  saving,
  bottomInset,
  onClose,
  onPageChange,
  onUpdate,
  onDone,
}: PreferenceSheetProps) {
  const [showTimePicker, setShowTimePicker] = useState(false);
  const isSavings = kind === 'savings';
  const currentTime = isSavings
    ? draft?.savings_reminder_time ?? '09:00'
    : draft?.spending_reminder_time ?? '20:00';

  function selectAndReturn<K extends keyof NotificationPreferences>(
    key: K,
    value: NotificationPreferences[K],
  ) {
    onUpdate(key, value);
    onPageChange('main');
  }

  function renderSelectionPage() {
    if (!draft || page === 'main') return null;

    const title = page === 'repeat'
      ? 'Repeat'
      : page === 'weekday'
        ? 'Day'
        : 'Remind before deadline';

    return (
      <>
        <View style={styles.sheetSubHeader}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back to reminder settings"
            onPress={() => onPageChange('main')}
            style={styles.sheetBackButton}>
            <MaterialIcons name="arrow-back" size={22} color={authColors.onSurface} />
          </Pressable>
          <Text style={styles.sheetSubTitle}>{title}</Text>
          <View style={styles.sheetBackButton} />
        </View>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.optionList}>
          {page === 'repeat'
            ? (['daily', 'weekly'] as SpendingFrequency[]).map((value) => (
              <SelectionOption
                key={value}
                label={value === 'daily' ? 'Daily' : 'Weekly'}
                selected={draft.spending_frequency === value}
                onPress={() => selectAndReturn('spending_frequency', value)}
              />
            ))
            : null}
          {page === 'weekday'
            ? weekdayOptions.map((day) => (
              <SelectionOption
                key={day.value}
                label={day.label}
                selected={draft.spending_weekday === day.value}
                onPress={() => selectAndReturn('spending_weekday', day.value)}
              />
            ))
            : null}
          {page === 'leadDays'
            ? leadDayOptions.map((days) => (
              <SelectionOption
                key={days}
                label={formatLeadDays(days)}
                selected={draft.savings_lead_days === days}
                onPress={() => selectAndReturn('savings_lead_days', days)}
              />
            ))
            : null}
        </ScrollView>
      </>
    );
  }

  return (
    <Modal
      animationType="slide"
      hardwareAccelerated
      onRequestClose={onClose}
      presentationStyle="overFullScreen"
      statusBarTranslucent
      transparent
      visible={visible && Boolean(kind && draft)}>
      <View style={styles.modalRoot}>
        <Pressable
          accessibilityLabel="Close reminder settings"
          onPress={onClose}
          style={styles.backdrop}
        />
        <View style={[styles.sheet, { paddingBottom: Math.max(bottomInset, 14) }]}>
          <View style={styles.grabber} />
          {page !== 'main' ? renderSelectionPage() : draft && kind ? (
            <>
              <ScrollView
                contentInsetAdjustmentBehavior="automatic"
                showsVerticalScrollIndicator={false}
                contentContainerStyle={styles.sheetContent}>
                <View style={styles.sheetHeader}>
                  <View style={styles.sheetTitleBlock}>
                    <Text style={styles.sheetTitle}>
                      {isSavings ? 'Savings reminders' : 'Spending check-in'}
                    </Text>
                    <Text style={styles.sheetDescription}>
                      {isSavings
                        ? 'Get notified before a savings goal is due.'
                        : 'A short reminder to review and record spending.'}
                    </Text>
                  </View>
                  <Switch
                    accessibilityLabel={`${isSavings ? 'Savings reminders' : 'Spending check-in'} enabled`}
                    value={isSavings ? draft.savings_enabled : draft.spending_enabled}
                    onValueChange={(value) => onUpdate(
                      isSavings ? 'savings_enabled' : 'spending_enabled',
                      value,
                    )}
                    trackColor={{ false: authColors.surfaceContainerHigh, true: authColors.primary }}
                    thumbColor="#FFFFFF"
                  />
                </View>

                <View style={styles.sheetRows}>
                  {isSavings ? (
                    <SheetRow
                      label="Remind before deadline"
                      value={formatLeadDays(draft.savings_lead_days)}
                      onPress={() => onPageChange('leadDays')}
                    />
                  ) : (
                    <>
                      <SheetRow
                        label="Repeat"
                        value={draft.spending_frequency === 'daily' ? 'Daily' : 'Weekly'}
                        onPress={() => onPageChange('repeat')}
                      />
                      {draft.spending_frequency === 'weekly' ? (
                        <SheetRow
                          label="Day"
                          value={weekdayOptions.find((day) => day.value === draft.spending_weekday)?.label ?? 'Monday'}
                          onPress={() => onPageChange('weekday')}
                        />
                      ) : null}
                    </>
                  )}
                  <SheetRow
                    label="Time"
                    value={formatNotificationTime(currentTime)}
                    onPress={() => setShowTimePicker(true)}
                  />
                </View>
              </ScrollView>

              <Pressable
                accessibilityRole="button"
                disabled={saving}
                onPress={onDone}
                style={({ pressed }) => [
                  styles.doneButton,
                  (pressed || saving) && { opacity: 0.72 },
                ]}>
                {saving
                  ? <ActivityIndicator color={authColors.onPrimary} />
                  : <Text style={styles.doneText}>Done</Text>}
              </Pressable>
            </>
          ) : null}

          {showTimePicker ? (
            <ExpoDateTimePicker
              value={dateForTime(currentTime)}
              mode="time"
              presentation="dialog"
              is24Hour={false}
              accentColor={authColors.primary}
              positiveButton={{ label: 'OK' }}
              negativeButton={{ label: 'Cancel' }}
              onValueChange={(_, selectedTime) => {
                setShowTimePicker(false);
                onUpdate(
                  isSavings ? 'savings_reminder_time' : 'spending_reminder_time',
                  timeForDate(selectedTime),
                );
              }}
              onDismiss={() => setShowTimePicker(false)}
            />
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

function SheetRow({ label, value, onPress }: { label: string; value: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${value}`}
      onPress={onPress}
      style={({ pressed }) => [styles.sheetRow, pressed && styles.pressed]}>
      <Text style={styles.sheetRowLabel}>{label}</Text>
      <View style={styles.sheetRowValue}>
        <Text style={styles.sheetRowValueText}>{value}</Text>
        <MaterialIcons name="chevron-right" size={24} color={authColors.outline} />
      </View>
    </Pressable>
  );
}

function SelectionOption({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.selectionOption,
        selected && styles.selectionOptionSelected,
        pressed && styles.pressed,
      ]}>
      <Text style={[styles.selectionLabel, selected && styles.selectionLabelSelected]}>
        {label}
      </Text>
      {selected ? <MaterialIcons name="check" size={21} color={authColors.primary} /> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: authColors.surface },
  topBar: { minHeight: 64, paddingHorizontal: 20, paddingBottom: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  roundButton: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  heading: { fontFamily: authFont.semibold, fontSize: 18, color: authColors.onSurface },
  center: { margin: 20, padding: 28, borderRadius: 22, alignItems: 'center', gap: 12, backgroundColor: authColors.surfaceContainerLowest },
  helper: { fontFamily: authFont.regular, color: authColors.onSurfaceVariant },
  error: { fontFamily: authFont.regular, fontSize: 14, lineHeight: 20, color: authColors.error, textAlign: 'center' },
  primaryButton: { minHeight: 40, paddingHorizontal: 22, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.primary },
  primaryText: { fontFamily: authFont.semibold, color: authColors.onPrimary },
  phoneCard: {
    minHeight: 78,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: 22,
    borderCurve: 'continuous',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: authColors.surfaceContainerLowest,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: authColors.outlineVariant,
    boxShadow: '0 3px 12px rgba(27, 27, 35, 0.06)',
  },
  sectionTitle: {
    paddingTop: 8,
    paddingHorizontal: 4,
    fontFamily: authFont.bold,
    fontSize: 12,
    lineHeight: 16,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    color: authColors.onSurfaceVariant,
  },
  groupCard: {
    borderRadius: 22,
    borderCurve: 'continuous',
    overflow: 'hidden',
    backgroundColor: authColors.surfaceContainerLowest,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: authColors.outlineVariant,
    boxShadow: '0 3px 12px rgba(27, 27, 35, 0.06)',
  },
  preferenceRow: {
    minHeight: 88,
    paddingLeft: 16,
    paddingRight: 10,
    flexDirection: 'row',
    alignItems: 'center',
  },
  preferenceMain: {
    minHeight: 88,
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  iconCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowText: { flex: 1, gap: 2 },
  rowTitle: {
    fontFamily: authFont.semibold,
    fontSize: 16,
    lineHeight: 21,
    color: authColors.onSurface,
  },
  rowDescription: {
    fontFamily: authFont.regular,
    fontSize: 13,
    lineHeight: 18,
    color: authColors.onSurfaceVariant,
  },
  manageLink: {
    paddingHorizontal: 4,
    fontFamily: authFont.semibold,
    fontSize: 14,
    color: authColors.primary,
  },
  chevronButton: {
    width: 32,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 72,
    marginRight: 16,
    backgroundColor: authColors.outlineVariant,
  },
  pressed: { opacity: 0.68 },
  autoSave: {
    minHeight: 42,
    paddingTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  savedIcon: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: authColors.primaryFixed,
  },
  autoSaveText: {
    fontFamily: authFont.regular,
    fontSize: 13,
    color: authColors.onSurfaceVariant,
  },
  modalRoot: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(28, 29, 43, 0.48)',
  },
  sheet: {
    maxHeight: '92%',
    minHeight: 420,
    paddingTop: 10,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    borderCurve: 'continuous',
    backgroundColor: authColors.surfaceContainerLowest,
    boxShadow: '0 -8px 30px rgba(27, 27, 35, 0.16)',
  },
  grabber: {
    width: 42,
    height: 5,
    borderRadius: 3,
    alignSelf: 'center',
    backgroundColor: authColors.outlineVariant,
  },
  sheetContent: {
    paddingHorizontal: 20,
    paddingTop: 24,
    paddingBottom: 8,
    gap: 22,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  sheetTitleBlock: { flex: 1, gap: 4 },
  sheetTitle: {
    fontFamily: authFont.semibold,
    fontSize: 22,
    lineHeight: 28,
    color: authColors.onSurface,
  },
  sheetDescription: {
    fontFamily: authFont.regular,
    fontSize: 14,
    lineHeight: 20,
    color: authColors.onSurfaceVariant,
  },
  sheetRows: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: authColors.outlineVariant,
  },
  sheetRow: {
    minHeight: 66,
    paddingHorizontal: 4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: authColors.outlineVariant,
  },
  sheetRowLabel: {
    flex: 1,
    fontFamily: authFont.regular,
    fontSize: 16,
    color: authColors.onSurface,
  },
  sheetRowValue: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sheetRowValueText: {
    fontFamily: authFont.semibold,
    fontSize: 15,
    color: authColors.onSurfaceVariant,
  },
  doneButton: {
    height: 54,
    marginHorizontal: 20,
    marginTop: 16,
    borderRadius: 18,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: authColors.primary,
  },
  doneText: {
    fontFamily: authFont.semibold,
    fontSize: 16,
    color: authColors.onPrimary,
  },
  sheetSubHeader: {
    minHeight: 60,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sheetBackButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetSubTitle: {
    fontFamily: authFont.semibold,
    fontSize: 18,
    color: authColors.onSurface,
  },
  optionList: {
    paddingHorizontal: 20,
    paddingBottom: 18,
    gap: 8,
  },
  selectionOption: {
    minHeight: 52,
    paddingHorizontal: 16,
    borderRadius: 16,
    borderCurve: 'continuous',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: authColors.outlineVariant,
    backgroundColor: authColors.surfaceContainerLowest,
  },
  selectionOptionSelected: {
    borderColor: authColors.primary,
    backgroundColor: authColors.primaryFixed,
  },
  selectionLabel: {
    fontFamily: authFont.regular,
    fontSize: 15,
    color: authColors.onSurface,
  },
  selectionLabelSelected: {
    fontFamily: authFont.semibold,
    color: authColors.primary,
  },
});
