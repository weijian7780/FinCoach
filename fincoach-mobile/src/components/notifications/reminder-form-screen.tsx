import { MaterialIcons } from '@expo/vector-icons';
import { randomUUID } from 'expo-crypto';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Switch, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { TimePickerField } from '@/components/notifications/time-picker-field';
import { useReminderDialog } from '@/components/notifications/use-reminder-dialog';
import { useScreenAction } from '@/components/profile/use-screen-action';
import { DateField } from '@/components/savings/date-field';
import { AppText as Text, AppTextInput as TextInput } from '@/components/ui/app-text';
import { authColors, authFont } from '@/constants/auth-theme';
import { DEFAULT_NOTIFICATION_PREFERENCES, ensureNotificationPreferences, fetchReminder } from '@/lib/alerts';
import type { BillReminderValidationErrors } from '@/lib/alerts-domain';
import { useAuth } from '@/lib/auth-context';
import {
  describeSaved, formErrors, inputOf, newForm, noticeLateMessage, noticeLine, openForm, showNewer, takeIn,
  type ReminderDraft, type ReminderForm as ReminderFormState,
} from '@/lib/reminder-form';
import { acknowledgeAdd } from '@/lib/reminder-memory';
import { addReminder, announceLateSave, editReminder, removeReminder, type ReminderSaveResult } from '@/lib/reminder-saves';
import { amountText } from '@/lib/savings-domain';
import { malaysiaToday } from '@/lib/transaction-date';
import type { BillReminder, ReminderRecurrence } from '@/lib/types';

const recurrenceOptions: { value: ReminderRecurrence; label: string }[] = [
  { value: 'none', label: 'Once' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'yearly', label: 'Yearly' },
];

const NOT_CONFIRMED = 'Could not confirm the change';

export function ReminderFormScreen() {
  const params = useLocalSearchParams<{ id?: string; turnOn?: string }>();
  const { session } = useAuth();
  const reminderId = typeof params.id === 'string' ? params.id : undefined;
  const userId = session?.user.id;
  // Another reminder or account gets a new form, so nothing typed or still loading carries over.
  return <ReminderForm key={`${userId}:${reminderId}`} reminderId={reminderId} turnOn={params.turnOn === '1'} userId={userId} />;
}

function ReminderForm({ reminderId, turnOn, userId }: { reminderId?: string; turnOn: boolean; userId?: string }) {
  const insets = useSafeAreaInsets();
  const openDialog = useReminderDialog();
  const { busy, current, isBackHeld, run } = useScreenAction<'save' | 'delete'>();
  const [form, setForm] = useState<ReminderFormState | null>(null);
  const [problem, setProblem] = useState<'missing' | 'failed' | null>(null);
  const [showMore, setShowMore] = useState(false);
  const [errors, setErrors] = useState<BillReminderValidationErrors>({});
  const opened = useRef(false);
  // Kept until the user leaves, so trying again can never add a second reminder.
  const draftId = useRef<string | null>(null);
  // Only the newest read may change the form. Leaving the screen, and starting or ending a save, makes
  // older ones too old.
  const lastRead = useRef(0);
  // A dialog button can still be tapped while this screen is closing.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  /** Opens the form once. After that it only takes in newer saved values, never replacing what was typed. */
  const load = useCallback(async () => {
    if (!userId || (!reminderId && opened.current)) return;
    const read = ++lastRead.current;
    const [reminder, preferences] = await Promise.all([
      reminderId ? fetchReminder(reminderId, userId).catch(() => undefined) : null,
      opened.current ? null : ensureNotificationPreferences(userId).catch(() => null),
    ]);
    if (read !== lastRead.current) return;
    if (!reminderId) {
      if (!preferences) void openDialog('Could not load reminder', 'Check your connection and try again.');
      setForm(newForm(preferences ?? DEFAULT_NOTIFICATION_PREFERENCES));
      opened.current = true;
    } else if (reminder) {
      if (!opened.current) {
        const usualLeadDays = (preferences ?? DEFAULT_NOTIFICATION_PREFERENCES).default_bill_lead_days;
        setShowMore(reminder.amount != null || reminder.lead_days !== usualLeadDays || reminder.recurrence !== 'none' || !reminder.enabled);
      }
      setForm((shown) => (shown ? takeIn(shown, reminder) : openForm(reminder, turnOn)));
      setProblem(null);
      opened.current = true;
    } else if (reminder === null) {
      setProblem('missing');
    } else if (!opened.current) {
      setProblem('failed');
    }
  }, [openDialog, reminderId, turnOn, userId]);

  useFocusEffect(useCallback(() => {
    void load();
    return () => { lastRead.current += 1; };
  }, [load]));

  function retry() {
    setProblem(null);
    void load();
  }

  /** Nothing typed after Save was tapped is taken, because that save would leave it out. */
  function change(answers: Partial<ReminderDraft>) {
    if (current() === null) setForm((shown) => shown && { ...shown, draft: { ...shown.draft, ...answers } });
  }

  const goBack = () => { if (!isBackHeld()) router.back(); };

  /** Shows the newer reminder and says so. When the message was taken away before the user could read
   * it, the form goes back to what it was, so that the next save finds the change and asks again. */
  async function review(shown: ReminderFormState, newer: ReminderFormState, message: string) {
    setForm(newer);
    setShowMore(true);
    const wasRead = await openDialog('Reminder changed meanwhile', message);
    if (!wasRead) setForm((form) => (form === newer ? shown : form));
    return wasRead;
  }

  function askAboutLateNotice(shown: ReminderFormState) {
    void openDialog('Reminder time has passed', noticeLateMessage(inputOf(shown)), [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Change timing', onPress: () => { if (mounted.current) setShowMore(true); } },
      { text: 'Notify on due date', onPress: () => void save({ ...shown, draft: { ...shown.draft, leadDays: 0 } }) },
    ]);
  }

  const save = (shown: ReminderFormState | null) => run('save', async (action) => {
    if (!userId || !shown || !mounted.current) return;
    setForm(shown);
    const validation = formErrors(shown, draftId.current !== null);
    setErrors(validation);
    if (Object.keys(validation).length > 0) return;

    action.holdBack();
    lastRead.current += 1;
    const options = { stillOpen: action.isOpen };
    const { seen } = shown;
    let result: ReminderSaveResult;
    let id: string;
    if (seen) {
      id = seen.id;
      result = await editReminder(seen, inputOf(shown), userId, options);
    } else {
      const added = await addReminder(userId, draftId.current ?? randomUUID(), inputOf(shown), options);
      draftId.current = id = added.id;
      result = added;
    }
    lastRead.current += 1;
    if (!action.isOpen()) {
      if (result.status === 'saved') announceLateSave(userId);
      return;
    }

    if (result.status === 'saved') {
      let left = false;
      action.leave(() => { left = true; router.back(); });
      if (left) void acknowledgeAdd(userId, id);
      // Another page covers this one, so the user finds the saved reminder here when they return.
      if (!left) setForm(openForm(result.reminder));
    } else if (result.status === 'missing') {
      setProblem('missing');
      void acknowledgeAdd(userId, id);
    } else if (result.status === 'late') {
      if (result.problem === 'notice passed') askAboutLateNotice(shown);
      else setErrors({ dueAt: 'Choose a future due date and time.' });
    } else if (result.status === 'changed') {
      const { kept, latest } = result;
      const wasRead = await review(shown, showNewer(shown, latest, kept), `${describeSaved(latest)}\n\n${kept.length
        ? 'Your own changes are still on this page. Check them, then save again.'
        : 'This page now shows the saved reminder.'}`);
      if (wasRead) void acknowledgeAdd(userId, id);
    } else {
      if (result.status === 'unconfirmed') setForm({ ...shown, unsettled: true });
      if (result.status === 'unconfirmed') void openDialog(NOT_CONFIRMED, 'Your reminder may be saved already. Check your connection, then save again.');
      else void openDialog('Could not save reminder', 'Check the fields and your connection, then try again.');
    }
  });

  const deleteNow = (shown: ReminderFormState, seen: BillReminder) => run('delete', async (action) => {
    if (!userId || !mounted.current) return;
    action.holdBack();
    lastRead.current += 1;
    const result = await removeReminder(seen, userId, { stillOpen: action.isOpen });
    lastRead.current += 1;
    if (!action.isOpen()) {
      if (result.status === 'deleted') announceLateSave(userId);
      return;
    }
    if (result.status === 'deleted') {
      let left = false;
      action.leave(() => { left = true; router.back(); });
      if (!left) setProblem('missing');
      void acknowledgeAdd(userId, seen.id);
    } else if (result.status === 'changed') {
      await review(shown, showNewer(shown, result.latest), `${describeSaved(result.latest)}\n\nIt was not deleted. Check it first, then delete it if you still want to.`);
    } else if (result.status === 'unconfirmed') {
      void openDialog(NOT_CONFIRMED, 'Your reminder may be deleted already. Check your connection and try again.');
    } else {
      void openDialog('Could not delete', 'Check your connection and try again.');
    }
  });

  /** The user confirms the version on the screen, so only that version is deleted. */
  function remove() {
    if (current() !== null || !form?.seen) return;
    const [shown, seen] = [form, form.seen];
    void openDialog('Delete reminder?', 'This permanently removes the reminder.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void deleteNow(shown, seen) },
    ]);
  }

  // A new form also edits once an earlier try turns out to be saved.
  const isEdit = Boolean(reminderId || form?.seen);
  const notice = form && noticeLine(form);

  return (
    <View style={styles.screen}>
      <View style={[styles.topBar, { paddingTop: insets.top + 8 }]}>
        <Pressable accessibilityRole="button" accessibilityLabel="Go back" onPress={goBack} style={styles.roundButton}>
          <MaterialIcons name="arrow-back" size={24} color={authColors.onSurface} />
        </Pressable>
        <Text style={styles.heading}>{isEdit ? 'Edit reminder' : 'New reminder'}</Text>
        <View style={styles.roundButton} />
      </View>

      {problem ? (
        <View style={styles.center}>
          <MaterialIcons name={problem === 'missing' ? 'notifications-off' : 'cloud-off'} size={29} color={authColors.error} />
          <Text accessibilityRole="alert" style={styles.problem}>
            {problem === 'missing' ? 'This reminder no longer exists. It was deleted.' : 'Could not load this reminder. Check your connection and try again.'}
          </Text>
          <Pressable accessibilityRole="button" onPress={problem === 'missing' ? goBack : retry} style={styles.problemButton}>
            <Text style={styles.saveText}>{problem === 'missing' ? 'Back to reminders' : 'Retry'}</Text>
          </Pressable>
        </View>
      ) : !form ? <View style={styles.center}><ActivityIndicator color={authColors.primary} /><Text style={styles.helper}>Loading reminder…</Text></View> : (
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 16, paddingBottom: insets.bottom + 32, gap: 16 }}>
          <View style={styles.intro}>
            <View style={styles.introIcon}><MaterialIcons name="notifications-active" size={21} color={authColors.primary} /></View>
            <View style={{ flex: 1 }}>
              <Text style={styles.introTitle}>Set the essentials</Text>
              <Text style={styles.introBody}>Name it, then choose when it is due.</Text>
            </View>
          </View>

          <Field label="Reminder name" error={errors.title}>
            <TextInput value={form.draft.title} onChangeText={(title) => change({ title })} placeholder="e.g. Wi-Fi bill" placeholderTextColor={authColors.outline} maxLength={100} style={[styles.input, errors.title && styles.inputError]} />
          </Field>
          <DateField label="Due date" value={form.draft.date} onChange={(date) => change({ date })} minimumDate={malaysiaToday()} placeholder="Choose a date" error={errors.dueAt} />
          <Field label="Due time" error={!form.draft.date && errors.dueAt ? undefined : errors.dueAt}>
            <TimePickerField accessibilityLabel="Choose due time" value={form.draft.time} onChange={(time) => change({ time })} hasError={Boolean(errors.dueAt)} />
            {notice ? <Text style={styles.notice}>{notice}</Text> : null}
          </Field>

          <Pressable accessibilityRole="button" accessibilityState={{ expanded: showMore }} onPress={() => setShowMore((value) => !value)} style={styles.moreButton}>
            <View style={styles.moreLeading}><MaterialIcons name="tune" size={20} color={authColors.primary} /><Text style={styles.moreText}>More options</Text></View>
            <MaterialIcons name={showMore ? 'expand-less' : 'expand-more'} size={23} color={authColors.primary} />
          </Pressable>

          {showMore ? <View style={styles.advancedGroup}>
            <Field label="Amount (optional)" error={errors.amount}>
              <View style={[styles.input, styles.amountField, errors.amount && styles.inputError]}>
                <Text style={styles.prefix}>RM</Text>
                <TextInput value={form.draft.amount} onChangeText={(value) => change({ amount: amountText(value) })} keyboardType="decimal-pad" placeholder="0.00" placeholderTextColor={authColors.outline} style={styles.amountInput} />
              </View>
            </Field>

            <View style={[styles.card, styles.settingRow]}>
              <View style={{ flex: 1 }}><Text style={styles.settingTitle}>Notify me early</Text><Text style={styles.helper}>0 days means on the due date.</Text></View>
              <DayStepper value={form.draft.leadDays} onChange={(leadDays) => change({ leadDays })} />
            </View>
            {errors.leadDays ? <Text style={styles.error}>{errors.leadDays}</Text> : null}

            <View style={styles.card}>
              <Text style={styles.settingTitle}>Repeat</Text>
              <View style={styles.recurrenceRow}>{recurrenceOptions.map((option) => <Pressable key={option.value} onPress={() => change({ recurrence: option.value })} style={[styles.choice, form.draft.recurrence === option.value && styles.choiceActive]}><Text style={[styles.choiceText, form.draft.recurrence === option.value && styles.choiceTextActive]}>{option.label}</Text></Pressable>)}</View>
              {errors.recurrence ? <Text style={styles.error}>{errors.recurrence}</Text> : null}
            </View>

            {isEdit ? <View style={[styles.card, styles.settingRow]}>
              <View style={{ flex: 1 }}><Text style={styles.settingTitle}>Reminder enabled</Text><Text style={styles.helper}>Pause it without deleting it.</Text></View>
              <Switch value={form.draft.enabled} onValueChange={(enabled) => change({ enabled })} trackColor={{ false: authColors.surfaceContainerHigh, true: authColors.primary }} thumbColor="#FFFFFF" />
            </View> : null}
          </View> : null}

          <Pressable disabled={busy !== null} onPress={() => void save(form)} style={[styles.saveButton, busy === 'save' && { opacity: 0.6 }]}>
            {busy === 'save' ? <ActivityIndicator color={authColors.onPrimary} /> : <><MaterialIcons name="check" size={20} color={authColors.onPrimary} /><Text style={styles.saveText}>{isEdit ? 'Save changes' : 'Create reminder'}</Text></>}
          </Pressable>
          {isEdit ? <Pressable onPress={remove} style={styles.deleteButton}><MaterialIcons name="delete-outline" size={20} color={authColors.error} /><Text style={styles.deleteText}>Delete reminder</Text></Pressable> : null}
        </ScrollView>
      )}
    </View>
  );
}

function Field({ label, error, children }: { label: string; error?: string; children: ReactNode }) {
  return <View style={{ gap: 6 }}><Text style={styles.label}>{label}</Text>{children}{error ? <Text style={styles.error}>{error}</Text> : null}</View>;
}

function DayStepper({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  return <View style={styles.stepper}>
    <Pressable accessibilityRole="button" accessibilityLabel="Reduce early reminder days" onPress={() => onChange(Math.max(0, value - 1))} style={styles.stepButton}><MaterialIcons name="remove" size={18} color={authColors.primary} /></Pressable>
    <Text style={styles.stepValue}>{value} day{value === 1 ? '' : 's'}</Text>
    <Pressable accessibilityRole="button" accessibilityLabel="Increase early reminder days" onPress={() => onChange(Math.min(365, value + 1))} style={styles.stepButton}><MaterialIcons name="add" size={18} color={authColors.primary} /></Pressable>
  </View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: authColors.surface },
  topBar: { minHeight: 64, paddingHorizontal: 20, paddingBottom: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  roundButton: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  heading: { fontFamily: authFont.semibold, fontSize: 18, color: authColors.onSurface },
  center: { margin: 20, padding: 28, borderRadius: 22, alignItems: 'center', gap: 10, backgroundColor: authColors.surfaceContainerLowest },
  problem: { fontFamily: authFont.regular, fontSize: 13, lineHeight: 19, textAlign: 'center', color: authColors.onSurfaceVariant },
  problemButton: { height: 44, paddingHorizontal: 22, borderRadius: 22, justifyContent: 'center', backgroundColor: authColors.primary },
  intro: { padding: 14, borderRadius: 18, flexDirection: 'row', alignItems: 'center', gap: 11, backgroundColor: authColors.primaryFixed },
  introIcon: { width: 38, height: 38, borderRadius: 13, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.surfaceContainerLowest },
  introTitle: { fontFamily: authFont.semibold, fontSize: 14, color: authColors.onSurface },
  introBody: { marginTop: 2, fontFamily: authFont.regular, fontSize: 12, lineHeight: 17, color: authColors.onSurfaceVariant },
  label: { marginLeft: 2, fontFamily: authFont.semibold, fontSize: 13, color: authColors.onSurfaceVariant },
  input: { minHeight: 52, paddingHorizontal: 15, borderRadius: 14, borderWidth: 1, borderColor: authColors.outlineVariant, backgroundColor: authColors.surfaceContainerLowest, fontFamily: authFont.regular, fontSize: 15, color: authColors.onSurface },
  inputError: { borderColor: authColors.error },
  amountField: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  prefix: { fontFamily: authFont.semibold, fontSize: 15, color: authColors.onSurface },
  amountInput: { flex: 1, padding: 0, fontFamily: authFont.regular, fontSize: 15, color: authColors.onSurface },
  moreButton: { minHeight: 54, paddingHorizontal: 15, borderRadius: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: StyleSheet.hairlineWidth, borderColor: authColors.outlineVariant, backgroundColor: authColors.surfaceContainerLowest },
  moreLeading: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  moreText: { fontFamily: authFont.semibold, fontSize: 14, color: authColors.primary },
  advancedGroup: { gap: 12 },
  card: { padding: 16, borderRadius: 18, gap: 10, backgroundColor: authColors.surfaceContainerLowest, borderWidth: StyleSheet.hairlineWidth, borderColor: authColors.outlineVariant },
  settingRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  settingTitle: { fontFamily: authFont.semibold, fontSize: 14, color: authColors.onSurface },
  helper: { marginTop: 2, fontFamily: authFont.regular, fontSize: 12, lineHeight: 17, color: authColors.onSurfaceVariant },
  notice: { marginLeft: 2, fontFamily: authFont.regular, fontSize: 12, lineHeight: 17, color: authColors.onSurfaceVariant },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  stepButton: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.primaryFixed },
  stepValue: { minWidth: 52, fontFamily: authFont.semibold, fontSize: 12, textAlign: 'center', color: authColors.onSurface },
  recurrenceRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  choice: { minHeight: 36, paddingHorizontal: 14, borderRadius: 18, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth, borderColor: authColors.outlineVariant },
  choiceActive: { borderColor: authColors.primary, backgroundColor: authColors.primaryFixed },
  choiceText: { fontFamily: authFont.semibold, fontSize: 12, color: authColors.onSurfaceVariant },
  choiceTextActive: { color: authColors.primary },
  error: { marginLeft: 2, fontFamily: authFont.regular, fontSize: 12, lineHeight: 17, color: authColors.error },
  saveButton: { height: 54, borderRadius: 18, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: authColors.primary },
  saveText: { fontFamily: authFont.semibold, fontSize: 15, color: authColors.onPrimary },
  deleteButton: { height: 48, borderRadius: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, borderWidth: 1, borderColor: '#F2B8B5', backgroundColor: '#FFF1F0' },
  deleteText: { fontFamily: authFont.semibold, fontSize: 14, color: authColors.error },
});
