import { MaterialIcons } from '@expo/vector-icons';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, BackHandler, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useReminderDialog } from '@/components/notifications/use-reminder-dialog';
import { AppText as Text } from '@/components/ui/app-text';
import { authColors, authFont } from '@/constants/auth-theme';
import { AccountCovered } from '@/lib/account-cover';
import { fetchReminders } from '@/lib/alerts';
import { formatReminderDue, groupUpcomingReminders, timingProblem, type TimingProblem } from '@/lib/alerts-domain';
import { useAuth } from '@/lib/auth-context';
import { describeSaved, noticeLateMessage } from '@/lib/reminder-form';
import { acknowledgeShown } from '@/lib/reminder-memory';
import { announceLateSave, onLateSave, switchReminder, type ReminderSwitch, type ReminderSwitchResult } from '@/lib/reminder-saves';
import type { BillReminder, ReminderRecurrence } from '@/lib/types';

// A stuck connection gives Back again after this long.
const HOLD_BACK_MS = 30_000;

function formatMoney(amount: number | null) {
  if (amount == null) return null;
  return `RM ${amount.toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function recurrenceLabel(value: ReminderRecurrence) {
  if (value === 'none') return null;
  return value[0].toUpperCase() + value.slice(1);
}

export function RemindersListScreen() {
  const { session } = useAuth();
  const userId = session?.user.id;
  // Another account gets a new list, so nothing still loading or saving carries over.
  return <RemindersList key={userId ?? 'signed-out'} userId={userId} />;
}

function RemindersList({ userId }: { userId?: string }) {
  const insets = useSafeAreaInsets();
  const covered = useContext(AccountCovered);
  const openDialog = useReminderDialog();
  /** The reminders as the server last confirmed them. */
  const [items, setItems] = useState<BillReminder[]>([]);
  /** What the user chose on the switches that are still being saved. */
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Refs, so that a fast second tap and a late answer see them before the next render.
  const saving = useRef(new Map<string, { sent: ReminderSwitch; next: ReminderSwitch; since: number }>());
  const finishedSaves = useRef(0);
  const lastRead = useRef(0);
  const shownReads = useRef(0);
  // Nothing is written, said or opened for an account or screen that the user has left.
  const mounted = useRef(false);
  const focused = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  /** 'quiet' reads again without a spinner, when something else has changed the reminders. */
  const load = useCallback(async (mode: 'open' | 'pull' | 'quiet' = 'open') => {
    if (!userId) return;
    const read = ++lastRead.current;
    const isLast = () => read === lastRead.current;
    if (mode === 'open') setLoading(true);
    if (mode === 'pull') setRefreshing(true);
    if (mode !== 'quiet') setError(null);
    try {
      let reminders: BillReminder[];
      let before: number;
      // A list that was read before a switch was saved is older than what the screen shows.
      do {
        before = finishedSaves.current;
        reminders = await fetchReminders(userId);
      } while (isLast() && before !== finishedSaves.current);
      if (!isLast()) return;
      setItems(reminders);
      setError(null);
      shownReads.current += 1;
      void acknowledgeShown(userId, reminders);
    } catch {
      if (isLast() && (mode !== 'quiet' || !shownReads.current)) setError('Could not load reminders. Check your connection and try again.');
    } finally {
      if (isLast()) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [userId]);

  useFocusEffect(useCallback(() => {
    // Below the account access page nobody sees the list. It is read again when that page is gone.
    if (covered) return;
    focused.current = true;
    void load();
    const stopListening = userId ? onLateSave(userId, () => void load('quiet')) : () => {};
    // A list that arrives while another page covers it was not seen, so it counts for nothing.
    return () => { focused.current = false; stopListening(); lastRead.current += 1; };
  }, [covered, load, userId]));

  /** Back waits for a last tap that still has to be sent, because leaving would drop it. */
  const isBackHeld = useCallback(() => [...saving.current.values()].some(({ next, sent, since }) => next !== sent && Date.now() - since < HOLD_BACK_MS), []);
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', isBackHeld);
    return () => subscription.remove();
  }, [isBackHeld]);

  const grouped = useMemo(() => groupUpcomingReminders(items), [items]);
  const upcomingCount = items.filter((item) => item.enabled).length;

  const openReminder = useCallback((item?: BillReminder, turnOn = false) => {
    if (item) {
      router.push({ pathname: '/alerts/reminders/manage', params: { id: item.id, ...(turnOn && { turnOn: '1' }) } } as never);
      return;
    }
    router.push('/alerts/reminders/manage' as never);
  }, []);

  function askForTiming(item: BillReminder, problem: TimingProblem) {
    const cancel = { text: 'Cancel', style: 'cancel' as const };
    const change = () => { if (mounted.current) openReminder(item, true); };
    if (problem === 'due passed') {
      void openDialog('Choose a new date', 'This reminder is past its due time. Choose a new date to turn it on again.', [cancel, { text: 'Change date', onPress: change }]);
      return;
    }
    void openDialog('Reminder time has passed', noticeLateMessage(item), [
      cancel,
      { text: 'Change timing', onPress: change },
      { text: 'Notify on due date', onPress: () => { if (mounted.current) void toggle(item, { enabled: true, lead_days: 0 }); } },
    ]);
  }

  /** Saves one switch at a time per reminder. A tap meanwhile only changes what is saved next. */
  async function toggle(item: BillReminder, wanted: ReminderSwitch) {
    if (!userId) return;
    const running = saving.current.get(item.id);
    if (running) {
      running.next = wanted.enabled === running.sent.enabled && wanted.lead_days === running.sent.lead_days ? running.sent : wanted;
      setChoices((current) => ({ ...current, [item.id]: wanted.enabled }));
      return;
    }
    const save = { sent: wanted, next: wanted, since: Date.now() };
    saving.current.set(item.id, save);
    setChoices((current) => ({ ...current, [item.id]: wanted.enabled }));
    const readsBefore = shownReads.current;
    /** The reminder as the server last confirmed it, or null when it is gone. */
    let confirmed: BillReminder | null = item;
    let result: ReminderSwitchResult;
    for (;;) {
      save.sent = save.next;
      result = await switchReminder(confirmed, save.sent, userId, { stillOpen: () => mounted.current });
      if (result.status === 'saved') confirmed = result.reminder;
      if (result.status === 'changed') confirmed = result.latest;
      if (result.status === 'missing') confirmed = null;
      if (!mounted.current) {
        // The list may be open again already, and was then read before this was saved.
        if (result.status === 'saved') announceLateSave(userId);
        return;
      }
      if (!confirmed || result.status === 'changed' || save.next === save.sent) break;
    }
    saving.current.delete(item.id);
    finishedSaves.current += 1;

    const stored = confirmed;
    // Only the version that was tapped is replaced. A list that was read meanwhile may be newer than
    // this answer, so then the list is read once more.
    setItems((current) => current.flatMap((value) => (value.id === item.id && value.updated_at === item.updated_at ? stored ?? [] : value)));
    if (focused.current && shownReads.current !== readsBefore) {
      await load('quiet');
      if (!mounted.current) return;
    }
    if (!saving.current.has(item.id)) setChoices(({ [item.id]: _, ...others }) => others);

    if (result.status === 'missing') void openDialog('Reminder not found', `“${item.title}” was deleted, so it was taken off this list.`);
    if (result.status === 'failed') void openDialog('Could not update reminder', 'Your change was not saved. Check your connection and try again.');
    if (result.status === 'unconfirmed') void openDialog('Could not confirm the change', 'Check your connection, then pull down to see whether it was saved.');
    if (result.status === 'changed') {
      const { latest } = result;
      const late = save.next.enabled ? timingProblem({ ...latest, ...save.next }) : null;
      if (late) askForTiming(latest, late);
      else void openDialog('Reminder changed meanwhile', `${describeSaved(latest)}\n\nCheck it first, then use the switch again.`);
    }
  }

  const renderGroup = (title: string, data: BillReminder[], highlightFirst = false) => {
    if (data.length === 0) return null;
    return (
      <View style={styles.group}>
        <Text style={styles.sectionTitle}>{title}</Text>
        {data.map((item, index) => (
          <ReminderRow
            key={item.id}
            item={item}
            enabled={choices[item.id] ?? item.enabled}
            highlighted={highlightFirst && index === 0}
            onOpen={() => openReminder(item)}
            onToggle={(enabled) => void toggle(item, { enabled })}
          />
        ))}
      </View>
    );
  };

  return (
    <View style={styles.screen}>
      <View style={[styles.topBar, { paddingTop: insets.top + 8 }]}>
        <Pressable accessibilityRole="button" accessibilityLabel="Go back" hitSlop={8} onPress={() => { if (!isBackHeld()) router.back(); }} style={styles.roundButton}>
          <MaterialIcons name="arrow-back" size={24} color={authColors.onSurface} />
        </Pressable>
        <Text style={styles.heading}>Reminders</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Add reminder" onPress={() => openReminder()} style={styles.addAction}>
          <MaterialIcons name="add" size={20} color={authColors.onPrimary} />
          <Text style={styles.addActionText}>Add</Text>
        </Pressable>
      </View>

      <ScrollView
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load('pull')} tintColor={authColors.primary} />}
        contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 22, paddingBottom: insets.bottom + 30, gap: 18 }}
        showsVerticalScrollIndicator={false}>
        <View style={styles.summaryRow}>
          <MaterialIcons name="calendar-today" size={20} color={authColors.primary} />
          <Text style={styles.summaryText}>{upcomingCount} upcoming</Text>
        </View>

        {loading ? (
          <View style={styles.state}><ActivityIndicator color={authColors.primary} /><Text style={styles.stateBody}>Loading reminders…</Text></View>
        ) : error ? (
          <View style={styles.state}>
            <MaterialIcons name="cloud-off" size={29} color={authColors.error} />
            <Text accessibilityRole="alert" style={styles.error}>{error}</Text>
            <Pressable onPress={() => void load()} style={styles.retry}><Text style={styles.retryText}>Retry</Text></Pressable>
          </View>
        ) : items.length === 0 ? (
          <View style={styles.state}>
            <View style={styles.emptyIcon}><MaterialIcons name="notifications-none" size={28} color={authColors.primary} /></View>
            <Text style={styles.emptyTitle}>No reminders yet</Text>
            <Text style={styles.stateBody}>Add a payment, deadline, or anything you do not want to forget.</Text>
            <Pressable onPress={() => openReminder()} style={styles.primaryButton}>
              <MaterialIcons name="add" size={19} color={authColors.onPrimary} />
              <Text style={styles.primaryText}>Add reminder</Text>
            </Pressable>
          </View>
        ) : (
          <>
            {renderGroup('Next up', grouped.nextUp, true)}
            {renderGroup('This week', grouped.thisWeek)}
            {renderGroup('Later', grouped.later)}
            {renderGroup('Paused', grouped.paused)}
            {renderGroup('Finished', grouped.finished)}
          </>
        )}
      </ScrollView>
    </View>
  );
}

function ReminderRow({
  item,
  enabled,
  highlighted,
  onOpen,
  onToggle,
}: {
  item: BillReminder;
  enabled: boolean;
  highlighted: boolean;
  onOpen: () => void;
  onToggle: (enabled: boolean) => void;
}) {
  const amount = formatMoney(item.amount);
  const repeat = recurrenceLabel(item.recurrence);
  // The whole card dims while either way to Edit is held down, but not for the switch.
  const [pressed, setPressed] = useState(false);
  const opens = { onPress: onOpen, onPressIn: () => setPressed(true), onPressOut: () => setPressed(false) };

  // The switch stands next to the areas that open Edit, never inside one: a tap on it would open Edit too.
  return (
    <View style={[styles.card, highlighted && styles.nextCard, pressed && styles.pressed]}>
      <Pressable {...opens} accessibilityRole="button" accessibilityLabel={`Edit ${item.title}`} style={styles.cardMain}>
        <View style={[styles.cardIcon, highlighted && styles.nextCardIcon]}>
          <MaterialIcons name={highlighted ? 'event-available' : 'schedule'} size={22} color={authColors.primary} />
        </View>
        <View style={styles.cardContent}>
          <Text numberOfLines={1} style={styles.cardTitle}>{item.title}</Text>
          <Text style={styles.cardDue}>{formatReminderDue(item.due_at)}</Text>
          {amount || repeat ? <View style={styles.detailRow}>
            {amount ? <Text style={styles.cardDetail}>{amount}</Text> : null}
            {amount && repeat ? <View style={styles.dot} /> : null}
            {repeat ? <><MaterialIcons name="repeat" size={14} color={authColors.onSurfaceVariant} /><Text style={styles.cardDetail}>{repeat}</Text></> : null}
          </View> : null}
        </View>
      </Pressable>
      <View style={styles.cardActions}>
        <Switch
          accessibilityLabel={`${enabled ? 'Disable' : 'Enable'} ${item.title}`}
          value={enabled}
          onValueChange={onToggle}
          trackColor={{ false: authColors.surfaceContainerHigh, true: authColors.primary }}
          thumbColor="#FFFFFF"
        />
        {/* The same as Edit, so a screen reader does not need it a second time. */}
        <Pressable {...opens} aria-hidden accessible={false} tabIndex={-1} style={styles.cardArrow}>
          <MaterialIcons name="chevron-right" size={20} color={authColors.outline} />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: authColors.surface },
  topBar: { minHeight: 64, paddingHorizontal: 20, paddingBottom: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  roundButton: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  heading: { fontFamily: authFont.semibold, fontSize: 19, color: authColors.onSurface },
  addAction: { minHeight: 40, paddingHorizontal: 12, borderRadius: 20, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, backgroundColor: authColors.primary },
  addActionText: { fontFamily: authFont.semibold, fontSize: 13, color: authColors.onPrimary },
  summaryRow: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  summaryText: { fontFamily: authFont.semibold, fontSize: 15, color: authColors.onSurface },
  group: { gap: 10 },
  sectionTitle: { fontFamily: authFont.bold, fontSize: 11, lineHeight: 16, letterSpacing: 0.8, textTransform: 'uppercase', color: authColors.primary },
  card: { minHeight: 94, borderRadius: 22, flexDirection: 'row', backgroundColor: authColors.surfaceContainerLowest, borderWidth: StyleSheet.hairlineWidth, borderColor: authColors.outlineVariant },
  nextCard: { borderColor: '#B8B6FF', backgroundColor: '#FBFAFF' },
  pressed: { opacity: 0.82 },
  // Fills the card up to the switch, so the empty space around the text opens Edit as well.
  cardMain: { flex: 1, paddingVertical: 15, paddingLeft: 15, paddingRight: 12, flexDirection: 'row', alignItems: 'center', gap: 12 },
  cardIcon: { width: 46, height: 46, borderRadius: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.primaryFixed },
  nextCardIcon: { backgroundColor: '#ECEBFF' },
  cardContent: { flex: 1, gap: 3 },
  cardTitle: { fontFamily: authFont.semibold, fontSize: 16, lineHeight: 21, color: authColors.onSurface },
  cardDue: { fontFamily: authFont.semibold, fontSize: 13, color: authColors.primary },
  detailRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  dot: { width: 3, height: 3, borderRadius: 2, backgroundColor: authColors.outline },
  cardDetail: { fontFamily: authFont.regular, fontSize: 12, color: authColors.onSurfaceVariant },
  cardActions: { paddingVertical: 15, paddingRight: 15, alignItems: 'flex-end', justifyContent: 'center', gap: 2 },
  // A larger tap area to the left, right and below. The margins take it back, so nothing moves.
  cardArrow: { paddingLeft: 20, marginLeft: -20, paddingRight: 15, marginRight: -15, paddingBottom: 15, marginBottom: -15 },
  state: { padding: 28, borderRadius: 22, alignItems: 'center', gap: 10, backgroundColor: authColors.surfaceContainerLowest, borderWidth: StyleSheet.hairlineWidth, borderColor: authColors.outlineVariant },
  emptyIcon: { width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.primaryFixed },
  emptyTitle: { fontFamily: authFont.semibold, fontSize: 17, color: authColors.onSurface },
  stateBody: { fontFamily: authFont.regular, fontSize: 13, lineHeight: 19, textAlign: 'center', color: authColors.onSurfaceVariant },
  error: { fontFamily: authFont.regular, fontSize: 13, lineHeight: 19, textAlign: 'center', color: authColors.error },
  retry: { height: 40, paddingHorizontal: 22, borderRadius: 20, justifyContent: 'center', backgroundColor: authColors.primary },
  retryText: { fontFamily: authFont.semibold, color: authColors.onPrimary },
  primaryButton: { minHeight: 44, paddingHorizontal: 18, borderRadius: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: authColors.primary },
  primaryText: { fontFamily: authFont.semibold, fontSize: 14, color: authColors.onPrimary },
});
