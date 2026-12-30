import { MaterialIcons } from '@expo/vector-icons';
import { randomUUID } from 'expo-crypto';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useScreenAction } from '@/components/profile/use-screen-action';
import { DamagedNotesCard } from '@/components/savings/damaged-notes-card';
import { DateField } from '@/components/savings/date-field';
import { ProgressRing } from '@/components/savings/progress-ring';
import { UnconfirmedCard } from '@/components/savings/unconfirmed-card';
import { useMalaysiaToday } from '@/components/savings/use-malaysia-today';
import { useScreenDialog } from '@/components/savings/use-screen-dialog';
import { AppText as Text, AppTextInput as TextInput } from '@/components/ui/app-text';
import { authColors, authFont } from '@/constants/auth-theme';
import { useAuth } from '@/lib/auth-context';
import { currentSignIn } from '@/lib/export-files';
import { createSavingsGoal, fetchGoalDetail, lookUpGoal, readGoalAndReview, updateSavingsGoal } from '@/lib/savings';
import { describeLeavingEnd, isLeaving, openAttempts, settleAttempts, type DeletionAttempt, type EditAttempt, type GoalAttempt, type RemovalAttempt, type SavingsAttempt } from '@/lib/savings-attempts';
import { savingsChanged } from '@/lib/savings-changes';
import { amountText, CHANGE_SAVED, changedGoalFields, describeGoalChanges, describeGoalFields, describeSavedValues, formatGoalDate, formatMoney, getSavingsMetrics, lostChanges, parseAmount, type FieldErrors, type GoalField, type GoalInput, validateGoalInput } from '@/lib/savings-domain';
import { dropDraft, keepNews, openDraft, rememberSettledEdit, replaceDraft, type GoalChanges } from '@/lib/savings-session';
import type { SavingsGoal, SavingsGoalWriteInput } from '@/lib/types';

const NOT_SAVED = 'Could not save this goal. Check your connection and try again.';
const ALL_FIELDS: GoalField[] = ['name', 'target_amount', 'deadline'];
const BLANK: GoalInput = { name: '', targetAmount: '', deadline: '' };

const isEdit = (attempt: SavingsAttempt) => attempt.kind === 'edit';
const fieldsOf = (edits: EditAttempt[]) => edits.flatMap(({ changes }) => Object.keys(changes) as GoalField[]);

const changesOf = (edits: EditAttempt[]) => edits.map(({ changes }) => changes);
const STILL_IN_FORM = 'Your own changes are still here. Check them, then save again.';

/** The goal alone, without its history. */
const readGoal = (goalId: string, userId: string) => async () => {
  const goal = await lookUpGoal(goalId, userId);
  return goal && { goal };
};

const answersOf = (goal: SavingsGoalWriteInput): GoalInput => ({ name: goal.name, targetAmount: String(goal.target_amount), deadline: goal.deadline ?? '' });

export default function ManageSavingsGoalScreen() {
  const { goalId } = useLocalSearchParams<{ goalId?: string }>();
  const { session } = useAuth();
  const userId = session?.user.id;
  const id = goalId?.trim() || null;
  // Another goal or account gets a new form, so nothing typed or still loading carries over.
  const signIn = currentSignIn();
  return <GoalForm key={`${signIn}:${userId}:${id}`} goalId={id} userId={userId} signIn={signIn} />;
}

function GoalForm({ goalId, userId, signIn }: { goalId: string | null; userId?: string; signIn: number }) {
  const insets = useSafeAreaInsets();
  const openDialog = useScreenDialog();
  const { busy, current, goBack, run } = useScreenAction<'save' | 'check'>();
  const { today, refresh: refreshToday } = useMalaysiaToday();
  const [page, setPage] = useState<'loading' | 'ready' | 'failed' | 'missing' | 'unreadable' | 'damaged'>('loading');
  /** The saved goal this form started from. Saving is only possible onto this version. */
  const [seen, setSeen] = useState<SavingsGoal | null>(null);
  const [draft, setDraft] = useState<GoalInput>(BLANK);
  const [reads, setReads] = useState(0);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors<GoalInput>>({});
  const [message, setMessage] = useState<string | null>(null);
  /** The message is good news. */
  const [isGood, setIsGood] = useState(false);
  /** A new goal whose answer never came, from this form or an earlier one. The user decides first. */
  const [attempt, setAttempt] = useState<GoalAttempt | null>(null);
  const [isAbsent, setIsAbsent] = useState(false);
  // The same one for every try, so trying again can never add a second goal.
  const newGoalId = useRef<string | null>(null);
  /** The unconfirmed goal that the user wants another one next to. It stays open until that is sent. */
  const separateFrom = useRef<GoalAttempt | null>(null);
  /** Edits of this version of the goal, from this form or an earlier one, that can still arrive. */
  const [edits, setEdits] = useState<EditAttempt[]>([]);
  /** What the user asked for before and did not get. The form says it until they save or discard it. */
  const [lost, setLost] = useState<GoalChanges | null>(null);
  /** A removal or deletion of this goal that can still arrive. Nothing can be saved before that. */
  const [leaving, setLeaving] = useState<RemovalAttempt | DeletionAttempt | null>(null);
  const editing = Boolean(goalId || seen);
  // What the user has to decide first is at the top of the form.
  const scrollView = useRef<ScrollView>(null);
  const hasQuestion = edits.length > 0 || lost !== null || leaving !== null;
  useEffect(() => { if (hasQuestion) scrollView.current?.scrollTo({ y: 0 }); }, [hasQuestion, edits.length]);
  const progress = getSavingsMetrics(seen?.current_amount ?? 0, parseAmount(draft.targetAmount) ?? 0);

  function say(text: string, good = false) {
    setMessage(text);
    setIsGood(good);
  }

  useEffect(() => {
    if (!userId) return;
    let active = true;
    async function openNew(owner: string) {
      const notes = await openAttempts(owner).catch(() => null);
      if (!active) return;
      setAttempt(notes?.open.findLast((other) => other.kind === 'create') ?? null);
      setIsAbsent(false);
      setPage(!notes ? 'unreadable' : notes.damaged ? 'damaged' : 'ready');
    }
    async function openSaved(owner: string, id: string) {
      const result = await readGoalAndReview(owner, id, readGoal(id, owner), () => active && currentSignIn() === signIn, rememberSettledEdit);
      if (!result) return;
      const { read, review } = result;
      if (read === null) dropDraft(owner, id);
      if (!read || !review || review.damaged) {
        setPage(read === null ? 'missing' : !read ? 'failed' : review ? 'damaged' : 'unreadable');
        return;
      }
      const { goal } = read;
      const open = review.open.filter(isEdit);
      const kept = openDraft(owner, goal, open);
      if (!kept && !open.length && review.settled.some(isEdit)) say(CHANGE_SAVED, true);
      keepNews(owner, id, describeLeavingEnd(review.settled));
      setSeen(goal);
      setEdits(open);
      setLost(kept);
      setLeaving(review.open.find(isLeaving) ?? null);
      // The form says what the user asked for last. Nothing of it is sent before they save.
      setDraft(answersOf(Object.assign({}, goal, ...changesOf(open), kept)));
      setPage('ready');
    }
    void (goalId ? openSaved(userId, goalId) : openNew(userId));
    return () => { active = false; };
  }, [goalId, reads, signIn, userId]);

  function retry() {
    setMessage(null);
    setPage('loading');
    setReads((count) => count + 1);
  }

  /** Nothing typed after Save was tapped is taken, because that save would leave it out. */
  function change(answers: Partial<GoalInput>) {
    if (current() !== null) return;
    setDraft((typed) => ({ ...typed, ...answers }));
    setFieldErrors((errors) => ({ ...errors, ...Object.fromEntries(Object.keys(answers).map((field) => [field, undefined])) }));
  }

  /** Continues from a newer version of the goal. What the user changed stays; the rest is updated. */
  function continueFrom(latest: SavingsGoal, mine: GoalField[]) {
    setSeen(latest);
    setEdits([]);
    setLost(null);
    const saved = answersOf(latest);
    setDraft((typed) => ({
      name: mine.includes('name') ? typed.name : saved.name,
      targetAmount: mine.includes('target_amount') ? typed.targetAmount : saved.targetAmount,
      deadline: mine.includes('deadline') ? typed.deadline : saved.deadline,
    }));
  }

  const save = (answers = draft) => run('save', async (action) => {
    if (!userId || page !== 'ready' || leaving) return;
    setDraft(answers);
    const errors = validateGoalInput(answers, { today: refreshToday(), currentAmount: seen?.current_amount ?? 0, savedDeadline: seen?.deadline });
    setFieldErrors(errors);
    setMessage(null);
    const target = parseAmount(answers.targetAmount);
    if (Object.keys(errors).length > 0 || target == null) return;
    const input = { name: answers.name.trim(), target_amount: target, deadline: answers.deadline || null };

    action.holdBack();
    setLost(null);
    newGoalId.current ??= randomUUID();
    const asked = fieldsOf(edits);
    const finishDraft = seen && replaceDraft(userId, seen.id);
    const stillOpen = () => action.isOpen() && currentSignIn() === signIn;
    const result = seen
      ? await updateSavingsGoal(seen, userId, input, { asked, stillOpen })
      : await createSavingsGoal(userId, newGoalId.current, input, { separateFrom: separateFrom.current ?? undefined, stillOpen });
    // An unconfirmed one is noted on the phone. Anything else that was not saved waits for the user.
    let unsaved: GoalChanges | null = null;
    if (seen && result.status !== 'saved' && result.status !== 'unconfirmed' && result.status !== 'missing') {
      const changes = changedGoalFields(seen, input, asked);
      unsaved = result.status === 'changed' ? lostChanges(result.latest, [changes]) : changes;
    }
    finishDraft?.(unsaved);
    if (!stillOpen()) {
      savingsChanged(userId);
      return;
    }
    if (edits.length && unsaved) setLost(unsaved);
    // Once the separate goal was sent, or the first one was found, there is nothing left to compare.
    if (result.status !== 'failed' && result.status !== 'storage') separateFrom.current = null;

    if (result.status === 'saved') {
      const { goal } = result;
      const detail = { pathname: '/savings/[goalId]', params: { goalId: goal.id } } as const;
      let left = false;
      // Editing goes back to the page it was opened from. A new goal takes the place of this form.
      action.leave(() => { left = true; if (goalId) router.dismissTo(detail); else router.replace(detail); });
      // Another page covers this one, so the user finds the saved goal here when they return.
      if (!left) continueFrom(goal, []);
    } else if (result.status === 'missing') {
      setPage('missing');
    } else if (result.status === 'changed') {
      const { latest } = result;
      continueFrom(latest, result.mine ?? ALL_FIELDS);
      say(`${seen ? 'This goal was changed after you opened it.' : 'This goal is saved already.'} ${describeGoalChanges(seen, latest)} ${STILL_IN_FORM}`);
    } else if (result.status === 'unconfirmed') {
      const { attempt: open } = result;
      if (open.kind === 'edit') setEdits((earlier) => [...earlier, open]);
      else {
        setAttempt(open);
        setIsAbsent(false);
      }
    } else if (result.status === 'blocked') {
      setLeaving(result.by);
      say('Nothing was saved. Your own changes are still here.');
    } else if (result.status === 'arrived') {
      say(`“${result.goal.name}” was saved after all, so you have it already. Save again only if you want a separate goal.`);
    } else if (result.status === 'storage') {
      say('This was not saved. This phone could not write it down first. Check its free storage, then try again.');
    } else {
      say(NOT_SAVED);
    }
  });

  /** Only reads whether what is unconfirmed has arrived. What was typed stays. The history is read
   * too, because only that shows how a removal ended. */
  const checkAgain = (from: SavingsGoal) => run('check', async (action) => {
    setMessage(null);
    const result = await readGoalAndReview(
      userId!, from.id, () => fetchGoalDetail(from.id, userId!).catch(() => undefined),
      () => action.isOpen() && currentSignIn() === signIn, rememberSettledEdit,
    );
    if (!result) return;
    const { read, review } = result;
    if (read === null) {
      dropDraft(userId!, from.id);
      setPage('missing');
      return;
    }
    if (!read?.isConsistent || !review || review.damaged) {
      say('Could not check this change. Check your connection and try again.');
      return;
    }
    const { goal } = read;
    const stillLeaving = review.open.find(isLeaving) ?? null;
    setLeaving(stillLeaving);
    keepNews(userId!, from.id, describeLeavingEnd(review.settled));
    if (goal.updated_at === from.updated_at) {
      if (stillLeaving || edits.length) say('It has not arrived yet.');
      return;
    }
    const typed = { name: draft.name, target_amount: parseAmount(draft.targetAmount) ?? NaN, deadline: draft.deadline };
    const notSaved = openDraft(userId!, goal, review.open.filter(isEdit));
    continueFrom(goal, Object.keys(changedGoalFields(from, typed, fieldsOf(edits))) as GoalField[]);
    setLost(notSaved);
    if (!edits.length) say(`This goal was changed after you opened it. ${describeGoalChanges(from, goal)} ${STILL_IN_FORM}`);
    else if (!notSaved) say(CHANGE_SAVED, true);
  });

  function discard(goal: SavingsGoal) {
    dropDraft(userId!, goal.id);
    setLost(null);
    setMessage(null);
    setFieldErrors({});
    setDraft(answersOf(goal));
  }

  /** Only reads. The ID is this phone's own, so a goal with that ID is the one it tried to save. */
  const check = (open: GoalAttempt) => run('check', async (action) => {
    setMessage(null);
    const result = await readGoalAndReview(userId!, open.goalId, readGoal(open.goalId, userId!), action.isOpen);
    if (!result) return;
    setIsAbsent(result.read === null);
    if (result.read === undefined) say('Could not check this goal. Check your connection and try again.');
    if (result.read) action.leave(() => router.replace({ pathname: '/savings/[goalId]', params: { goalId: open.goalId } }));
  });

  function confirmSaveAgain(open: GoalAttempt) {
    openDialog('Save this goal again?', 'If the first try still arrives, you will not get a second goal. If it was deleted on another phone, this adds it back.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Continue',
        onPress: () => {
          newGoalId.current = open.goalId;
          separateFrom.current = null;
          setDraft(answersOf(open));
          setMessage(null);
          setAttempt(null);
        },
      },
    ]);
  }

  function confirmSeparateGoal(open: GoalAttempt) {
    openDialog('Start a separate goal?', 'The first one may still arrive. If it does, you will see both and can delete one.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Start separate goal',
        onPress: () => {
          newGoalId.current = null;
          separateFrom.current = open;
          setDraft(BLANK);
          setMessage(null);
          setAttempt(null);
        },
      },
    ]);
  }

  function confirmDismiss(open: GoalAttempt) {
    openDialog('Dismiss without adding?', 'Nothing is added now. The first try may still arrive. If it does, you will see it in your goals.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Dismiss', onPress: () => void settleAttempts(userId!, [open.id]).then(retry) },
    ]);
  }

  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={screenStyle}>
      <View style={[headerStyle, { paddingTop: insets.top + 8 }]}>
        <Pressable accessibilityLabel="Go back" accessibilityRole="button" hitSlop={8} onPress={() => goBack(() => { if (router.canGoBack()) router.back(); else router.replace('/savings'); })} style={{ width: 38, height: 44, alignItems: 'flex-start', justifyContent: 'center' }}><MaterialIcons name="arrow-back" size={30} color={authColors.onSurface} /></Pressable>
        <Text numberOfLines={1} style={headerTitleStyle}>{editing ? 'Edit Savings Goal' : 'New Savings Goal'}</Text>
      </View>
      {page === 'loading' ? <View style={loadingStyle}><ActivityIndicator color={authColors.primary} /></View> : page === 'damaged' ? (
        <ScrollView contentContainerStyle={[scrollContentStyle, { paddingBottom: insets.bottom + 24 }]} showsVerticalScrollIndicator={false}>
          <DamagedNotesCard onCheck={retry} onDecided={retry} onFailed={say} openDialog={openDialog} userId={userId!} />
          {message ? <Text accessibilityRole="alert" style={[errorTextStyle, { fontSize: 14, lineHeight: 20 }]}>{message}</Text> : null}
        </ScrollView>
      ) : page !== 'ready' ? (
        <View style={problemStyle}>
          <MaterialIcons name={page === 'missing' ? 'error-outline' : 'cloud-off'} size={40} color={authColors.error} />
          <Text accessibilityRole="alert" style={problemTextStyle}>{page === 'missing' ? 'This savings goal no longer exists.' : page === 'unreadable' ? 'This phone could not check for changes that were not confirmed. Try again before you save anything.' : 'Could not load this goal. Check your connection and try again.'}</Text>
          {page !== 'missing' ? <Pressable accessibilityRole="button" onPress={retry} style={problemButtonStyle}><Text style={problemButtonTextStyle}>Retry</Text></Pressable> : null}
          <Pressable accessibilityRole="button" onPress={() => goBack(() => router.dismissTo('/savings'))} style={problemButtonStyle}><Text style={problemButtonTextStyle}>Back to goals</Text></Pressable>
        </View>
      ) : attempt ? (
        <ScrollView contentContainerStyle={[scrollContentStyle, { paddingBottom: insets.bottom + 24 }]} showsVerticalScrollIndicator={false}>
          <UnconfirmedCard
            actions={[
              { label: 'Check goal', onPress: () => void check(attempt) },
              ...(isAbsent ? [
                { label: 'Save it again', onPress: () => confirmSaveAgain(attempt) },
                { label: 'Start a separate goal', onPress: () => confirmSeparateGoal(attempt) },
                { label: 'Dismiss without adding', onPress: () => confirmDismiss(attempt) },
              ] : []),
            ]}
            body={isAbsent
              ? 'It is not in your goals now. The first try may still arrive, or the goal was saved and then deleted.'
              : 'It may be saved already, or still arrive. Check it before you add another one.'}
            disabled={busy !== null}
            entry={`${attempt.name} · ${formatMoney(attempt.target_amount)} · ${formatGoalDate(attempt.deadline)}`}
            title="We couldn’t confirm this goal"
          />
          {message ? <Text accessibilityRole="alert" style={[errorTextStyle, { fontSize: 14, lineHeight: 20 }]}>{message}</Text> : null}
        </ScrollView>
      ) : (
        <View style={{ flex: 1 }}>
          <ScrollView ref={scrollView} contentContainerStyle={scrollContentStyle} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
            {seen && leaving ? (
              <UnconfirmedCard
                actions={[{ label: 'Check again', onPress: () => void checkAgain(seen) }]}
                body="It may still arrive. Until you know, nothing can be changed. To stop waiting, go back to the goal. What you typed stays here while this page is open."
                disabled={busy !== null}
                title={leaving.kind === 'delete' ? 'We couldn’t confirm the deletion of this goal' : 'We couldn’t confirm a removal from this goal'}
              />
            ) : seen && edits.length ? (
              <UnconfirmedCard
                actions={[{ label: 'Check again', onPress: () => void checkAgain(seen) }, { label: 'Keep the old values', onPress: () => void save(answersOf(seen)) }]}
                body={lost
                  ? 'This earlier change may still arrive. Your later change is in the form. Check it before saving.'
                  : 'The goal still has its old values, but this change may still arrive. Save to try it again, or keep the old values.'}
                disabled={busy !== null}
                entry={describeGoalFields(edits.at(-1)!.changes).join(' · ')}
                title="We couldn’t confirm this change"
              />
            ) : seen && lost ? (
              <UnconfirmedCard
                actions={[{ label: 'Discard my change', onPress: () => discard(seen) }]}
                body={`${describeSavedValues(seen, lost)} Your change is still in this form. Save to use it, or discard it.`}
                disabled={busy !== null}
                entry={describeGoalFields(lost).join(' · ')}
                title="Your last change wasn’t saved"
              />
            ) : null}
            <View style={previewCardStyle}>
              <View style={previewIconStyle}><MaterialIcons name="account-balance-wallet" size={30} color={authColors.primary} /></View>
              <View style={{ flex: 1, minWidth: 0 }}><Text numberOfLines={1} style={previewTitleStyle}>{draft.name.trim() || 'Your new goal'}</Text><Text style={previewSubtitleStyle}>Start with a clear target</Text></View>
              <ProgressRing color={authColors.primary} progress={progress.ratio} size={68} strokeWidth={8}><Text style={progressTextStyle}>{progress.percentLabel}</Text></ProgressRing>
            </View>
            <View style={{ gap: 8 }}>
              <Text style={labelStyle}>Goal purpose</Text>
              <View style={[fieldShellStyle, fieldErrors.name && errorFieldStyle]}><MaterialIcons name="flag" size={24} color={authColors.primary} /><TextInput accessibilityLabel="Goal purpose" autoCapitalize="sentences" maxLength={100} onChangeText={(name) => change({ name })} placeholder="e.g. New laptop" placeholderTextColor={authColors.outline} style={fieldInputStyle} value={draft.name} /></View>
              {fieldErrors.name ? <Text style={errorTextStyle}>{fieldErrors.name}</Text> : null}
            </View>
            <View style={{ gap: 8 }}>
              <Text style={labelStyle}>Target amount</Text>
              <View style={[fieldShellStyle, fieldErrors.targetAmount && errorFieldStyle]}><MaterialIcons name="account-balance-wallet" size={24} color={authColors.primary} /><Text style={currencyLabelStyle}>RM</Text><View style={amountDividerStyle} /><TextInput accessibilityLabel="Target amount in Ringgit Malaysia" keyboardType="decimal-pad" onChangeText={(value) => change({ targetAmount: amountText(value) })} placeholder="3,000.00" placeholderTextColor={authColors.outline} style={fieldInputStyle} value={draft.targetAmount} /></View>
              {fieldErrors.targetAmount ? <Text style={errorTextStyle}>{fieldErrors.targetAmount}</Text> : null}
            </View>
            <DateField clearable error={fieldErrors.deadline} helperText="Deadline is optional" label="Target deadline" leadingIcon="calendar-today" minimumDate={today} onChange={(deadline) => change({ deadline })} placeholder="Select date" value={draft.deadline} variant="tonal" />
          </ScrollView>
          <View style={[footerStyle, { paddingBottom: Math.max(insets.bottom, 12) }]}>
            {message ? <Text accessibilityRole="alert" style={[errorTextStyle, { fontSize: 14, lineHeight: 20 }, isGood && { color: authColors.primary }]}>{message}</Text> : null}
            <Pressable accessibilityRole="button" disabled={busy !== null || leaving !== null} onPress={() => void save()} style={({ pressed }) => [saveButtonStyle, (pressed || busy !== null) && { opacity: 0.82 }, leaving && { opacity: 0.5 }]}>{busy === 'save' ? <ActivityIndicator color={authColors.onPrimary} /> : <MaterialIcons name="check" size={25} color={authColors.onPrimary} />}<Text style={saveButtonTextStyle}>{busy === 'save' ? 'Saving…' : editing ? 'Save changes' : 'Create goal'}</Text></Pressable>
          </View>
        </View>
      )}
    </KeyboardAvoidingView>
  );
}

const screenStyle = { flex: 1, backgroundColor: authColors.surface } as const;
const headerStyle = { minHeight: 68, paddingHorizontal: 20, paddingBottom: 10, flexDirection: 'row', alignItems: 'center', gap: 10 } as const;
const headerTitleStyle = { flex: 1, fontSize: 24, lineHeight: 31, fontFamily: authFont.bold, letterSpacing: -0.35, color: authColors.onSurface } as const;
const loadingStyle = { flex: 1, alignItems: 'center', justifyContent: 'center' } as const;
const scrollContentStyle = { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 24, gap: 22 } as const;
const previewCardStyle = { minHeight: 108, paddingHorizontal: 16, paddingVertical: 18, flexDirection: 'row', alignItems: 'center', gap: 13, borderRadius: 20, backgroundColor: authColors.surfaceContainerLowest, shadowColor: '#211F2C', shadowOffset: { width: 0, height: 7 }, shadowOpacity: 0.09, shadowRadius: 18, elevation: 4 } as const;
const previewIconStyle = { width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.primaryFixed } as const;
const previewTitleStyle = { fontSize: 18, lineHeight: 24, fontFamily: authFont.bold, color: authColors.onSurface } as const;
const previewSubtitleStyle = { marginTop: 3, fontSize: 14, lineHeight: 19, fontFamily: authFont.regular, color: authColors.outline } as const;
const progressTextStyle = { fontSize: 15, fontFamily: authFont.semibold, color: authColors.primary } as const;
const labelStyle = { marginLeft: 3, fontSize: 16, lineHeight: 22, fontFamily: authFont.semibold, color: authColors.onSurface } as const;
const fieldShellStyle = { minHeight: 64, paddingHorizontal: 17, flexDirection: 'row', alignItems: 'center', gap: 13, borderRadius: 16, borderWidth: 1, borderColor: 'transparent', backgroundColor: authColors.surfaceContainer } as const;
const fieldInputStyle = { flex: 1, minHeight: 58, paddingVertical: 0, fontSize: 16, fontFamily: authFont.regular, color: authColors.onSurface } as const;
const errorFieldStyle = { borderColor: authColors.error } as const;
const errorTextStyle = { marginLeft: 3, fontSize: 12, lineHeight: 17, fontFamily: authFont.regular, color: authColors.error } as const;
const currencyLabelStyle = { fontSize: 16, fontFamily: authFont.bold, color: authColors.onSurface } as const;
const amountDividerStyle = { width: 1, height: 28, backgroundColor: authColors.outlineVariant } as const;
const footerStyle = { gap: 10, paddingTop: 10, paddingHorizontal: 20, backgroundColor: authColors.surface } as const;
const saveButtonStyle = { minHeight: 58, borderRadius: 16, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 10, backgroundColor: authColors.primary, shadowColor: authColors.primary, shadowOffset: { width: 0, height: 7 }, shadowOpacity: 0.24, shadowRadius: 12, elevation: 5 } as const;
const saveButtonTextStyle = { fontSize: 17, fontFamily: authFont.semibold, color: authColors.onPrimary } as const;
const problemStyle = { flex: 1, paddingHorizontal: 20, alignItems: 'center', justifyContent: 'center', gap: 12 } as const;
const problemTextStyle = { textAlign: 'center', fontSize: 15, lineHeight: 21, fontFamily: authFont.semibold, color: authColors.onSurface } as const;
const problemButtonStyle = { minHeight: 46, minWidth: 150, paddingHorizontal: 16, borderRadius: 13, borderWidth: 1, borderColor: authColors.primary, alignItems: 'center', justifyContent: 'center' } as const;
const problemButtonTextStyle = { fontSize: 14, fontFamily: authFont.semibold, color: authColors.primary } as const;
