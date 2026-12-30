import { MaterialIcons } from '@expo/vector-icons';
import { router, useFocusEffect, useIsFocused, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useScreenAction } from '@/components/profile/use-screen-action';
import { DamagedNotesCard } from '@/components/savings/damaged-notes-card';
import { DateField } from '@/components/savings/date-field';
import { ProgressRing } from '@/components/savings/progress-ring';
import { UnconfirmedCard } from '@/components/savings/unconfirmed-card';
import { useMalaysiaToday } from '@/components/savings/use-malaysia-today';
import { useResume } from '@/components/savings/use-resume';
import { useScreenDialog } from '@/components/savings/use-screen-dialog';
import { AppText as Text, AppTextInput as TextInput } from '@/components/ui/app-text';
import { authColors, authFont } from '@/constants/auth-theme';
import { emitSavingsMilestonesAfterContribution } from '@/lib/alert-events';
import { useAuth } from '@/lib/auth-context';
import { currentSignIn } from '@/lib/export-files';
import {
  addSavingsContribution,
  deleteSavingsContribution,
  deleteSavingsGoal,
  fetchGoalDetail,
  readConfirmedStep,
  readGoalAndReview,
} from '@/lib/savings';
import { describeLeavingEnd, evidenceOf, isLeaving, possibleMatches, settleAttempts, type ContributionAttempt, type OpenAttempts, type SavingsAttempt } from '@/lib/savings-attempts';
import { onSavingsChange, savingsChanged } from '@/lib/savings-changes';
import {
  amountText,
  CHANGE_SAVED,
  describeContribution,
  describeGoalChanges,
  describeGoalFields,
  describeSavedValues,
  formatGoalDate,
  formatMoment,
  formatMoney,
  getGoalStatus,
  getSavingsMetrics,
  getSavingsSuggestion,
  parseAmount,
  type ContributionInput,
  type FieldErrors,
  type GoalDetail,
  type SavingsStep,
  validateContributionInput,
} from '@/lib/savings-domain';
import { dropDraft, keepNews, keepStep, openDraft, rememberSettledEdit, takeNews, takeSteps, type GoalChanges } from '@/lib/savings-session';
import type { SavingsContribution, SavingsGoal } from '@/lib/types';

/** 'old': the last refresh failed or did not add up, so nothing may be changed from these figures. */
type Page = 'loading' | 'failed' | 'missing' | 'current' | 'old';

// Shown from the moment a change is saved until the new total has loaded.
const SAVED = 'Contribution saved. Refresh to see your new total.';
const REMOVED = 'Contribution removed. Refresh to see your new total.';
const ALREADY_REMOVED = 'This contribution was already removed. Refresh to see your new total.';
// Shown until the user refreshes, because nobody knows yet how the change ended.
const NOT_CONFIRMED = 'We couldn’t confirm this contribution. Check your history before adding it again.';
const REMOVAL_NOT_CONFIRMED = 'We couldn’t confirm that this contribution was removed. Refresh to see your history.';
const DELETION_NOT_CONFIRMED = 'We couldn’t confirm that this goal was deleted. Refresh to see if it is still there.';
// The phone writes every change down before it is sent, so that a restart cannot forget it.
const storageProblem = (nothing: string) => `${nothing} This phone could not write it down first. Check its free storage, then try again.`;

// When an unconfirmed change is checked by itself. After that the user can check it.
const RECHECK_AFTER_MS = [3_000, 10_000, 30_000];

const isContribution = (attempt: SavingsAttempt) => attempt.kind === 'add';

const BLOCKED = 'A removal or deletion of this goal is not confirmed yet. Until you know, nothing can be changed.';

export default function SavingsGoalDetailScreen() {
  const { goalId } = useLocalSearchParams<{ goalId: string }>();
  const { session } = useAuth();
  const userId = session?.user.id;
  const id = goalId?.trim() ?? '';
  // Another goal or account gets a new page, so nothing typed, shown or still loading carries over.
  const signIn = currentSignIn();
  return <GoalDetailPage key={`${signIn}:${userId}:${id}`} goalId={id} userId={userId} signIn={signIn} />;
}

function GoalDetailPage({ goalId, userId, signIn }: { goalId: string; userId?: string; signIn: number }) {
  const insets = useSafeAreaInsets();
  const sameSignIn = useCallback(() => currentSignIn() === signIn, [signIn]);
  const openDialog = useScreenDialog();
  const { busy, current, goBack: goTo, run } = useScreenAction<'add' | 'remove' | 'delete' | 'decide'>();
  const { today, refresh: refreshToday } = useMalaysiaToday();

  const [page, setPage] = useState<Page>(goalId ? 'loading' : 'missing');
  const [detail, setDetail] = useState<GoalDetail | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  /** Why the figures on this page are wrong by now. */
  const [outdated, setOutdated] = useState<string | null>(null);
  /** Changes of this goal that are not confirmed. Null when the phone could not tell. */
  const [notes, setNotes] = useState<OpenAttempts | null>({ open: [], damaged: false });
  const [message, setMessage] = useState<string | null>(null);
  /** What the user asked to change and did not get. It waits for them in the edit form. */
  const [lost, setLost] = useState<GoalChanges | null>(null);

  const [showContributionForm, setShowContributionForm] = useState(false);
  /** What the user saw when they decided to add an unconfirmed contribution again. It stays open until
   * the new one is sent. When something else is there now, they are asked again. */
  const [decision, setDecision] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  /** Null until the user chooses a date. Then it is today, also after midnight. */
  const [chosenDate, setChosenDate] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors<ContributionInput>>({});
  const scrollView = useRef<ScrollView>(null);
  /** Adding again starts in the card at the top, and the form opens far below it. */
  const showFormNext = useRef(false);

  // Only the newest read may change the page. Leaving it, and starting or ending a change, makes
  // older ones too old.
  const latestRead = useRef(0);
  const dropReads = useCallback(() => {
    latestRead.current += 1;
    setRefreshing(false);
  }, []);
  /** How often each unconfirmed change was checked by itself since the page came to the front. */
  const rechecks = useRef(new Map<string, number>());

  /** Sends the milestones of a saved contribution, separately from saving it and showing the total.
   * It reads the goal itself, so it goes on when this page is closed, and never adds money. What
   * cannot be checked yet waits for the next refresh of this goal, also on a new page. */
  const announce = useCallback(async function announceStep(step: SavingsStep) {
    if (!sameSignIn()) return;
    const status = await emitSavingsMilestonesAfterContribution(userId!, step, async (owner, saved) => {
      if (!sameSignIn()) return null;
      const confirmed = await readConfirmedStep(owner, saved);
      return sameSignIn() ? confirmed : null;
    });
    if (!sameSignIn()) return;
    if (status === 'unread') keepStep(userId!, step);
    // The goal is not what this page shows any more.
    if (status === 'changed') savingsChanged(userId!);
    if (status !== 'unsent') return;
    const isAsked = openDialog(
      'Contribution saved',
      'Your savings total is safe, but its milestone alert could not synchronize. Retry the alert sync now?',
      [{ text: 'Continue' }, { text: 'Retry sync', onPress: () => void announceStep(step) }],
    );
    if (!isAsked) keepStep(userId!, step);
  }, [openDialog, sameSignIn, userId]);

  /** Reads the goal, its history and what is still unconfirmed, and shows it. Undefined when the goal
   * could not be read, or a newer read has taken over. */
  const load = useCallback(async () => {
    if (!userId || !goalId) return undefined;
    const read = ++latestRead.current;
    const isLatest = () => read === latestRead.current && sameSignIn();
    setRefreshing(true);
    const result = await readGoalAndReview(userId, goalId, () => fetchGoalDetail(goalId, userId).catch(() => undefined), isLatest, rememberSettledEdit);
    if (!result) return undefined;
    const { read: next, review } = result;
    setRefreshing(false);
    if (next === undefined) {
      setPage((shown) => (shown === 'current' || shown === 'old' ? 'old' : 'failed'));
      return undefined;
    }
    setNotes(review);
    setDetail(next);
    setOutdated(null);
    setPage(next === null ? 'missing' : next.isConsistent ? 'current' : 'old');
    if (!next) dropDraft(userId, goalId);
    else if (next.isConsistent) {
      const pending = review?.open.filter((attempt) => attempt.kind === 'edit') ?? [];
      const notSaved = review && openDraft(userId, next.goal, pending);
      setLost(notSaved);
      const saved = !notSaved && !pending.length && review?.settled.some((attempt) => attempt.kind === 'edit');
      const news = [saved && CHANGE_SAVED, describeLeavingEnd(review?.settled ?? []), takeNews(userId, goalId)].filter(Boolean).join(' ');
      if (news) setMessage(news);
    }
    takeSteps(userId, goalId).forEach((step) => { if (next) void announce(step); });
    return next && review && !review.damaged && next.isConsistent ? { detail: next, adds: review.open.filter(isContribution) } : undefined;
  }, [announce, goalId, sameSignIn, userId]);

  useFocusEffect(useCallback(() => {
    void load();
    const stop = userId ? onSavingsChange(userId, () => void load()) : undefined;
    return () => {
      stop?.();
      dropReads();
      setMessage(null);
      rechecks.current.clear();
    };
  }, [dropReads, load, userId]));
  useResume(useCallback(() => { if (current() === null) void load(); }, [current, load]));

  const adds = (notes?.open ?? []).filter(isContribution);
  const attempt = adds.at(-1);
  /** Changes that can still arrive. They are never sent again by themselves. */
  const leaving = notes?.open.find(isLeaving);
  const edit = notes?.open.findLast((open) => open.kind === 'edit');

  const evidence = evidenceOf(adds, detail?.contributions ?? []);
  /** Something else is there than the user decided about. The question is at the top of the page. */
  const isAskingAgain = decision !== null && attempt !== undefined && decision !== evidence;
  useEffect(() => { if (isAskingAgain) scrollView.current?.scrollTo({ y: 0 }); }, [isAskingAgain]);

  // Looks a few times by itself whether they have arrived. Each of them has its own count.
  const inFront = useIsFocused();
  const isWaiting = inFront && !refreshing && busy === null;
  const waitingFor = (notes?.open ?? []).filter((open) => !isContribution(open)).map(({ id }) => id).join('\n');
  useEffect(() => {
    const counts = rechecks.current;
    const due = waitingFor.split('\n').filter((id) => id && (counts.get(id) ?? 0) < RECHECK_AFTER_MS.length);
    if (!isWaiting || !due.length) return;
    const timer = setTimeout(() => {
      due.forEach((id) => counts.set(id, (counts.get(id) ?? 0) + 1));
      void load();
    }, RECHECK_AFTER_MS[Math.min(...due.map((id) => counts.get(id) ?? 0))]);
    return () => clearTimeout(timer);
  }, [isWaiting, load, waitingFor]);

  function retry() {
    setMessage(null);
    if (page === 'failed') setPage('loading');
    void load();
  }

  function clearForm() {
    setAmount('');
    setNote('');
    setChosenDate(null);
    setFieldErrors({});
    setShowContributionForm(false);
    setDecision(null);
  }

  function toggleForm() {
    refreshToday();
    setMessage(null);
    setDecision(null);
    setShowContributionForm((visible) => !visible);
  }

  const add = () => run('add', async (action) => {
    if (!userId || !detail) return;
    const now = refreshToday();
    const input = { amount, contributedOn: chosenDate ?? now, note };
    const check = ({ goal }: GoalDetail) => validateContributionInput(input, { today: now, remainingAmount: getSavingsMetrics(goal.current_amount, goal.target_amount).remainingAmount });
    const errors = check(detail);
    setFieldErrors(errors);
    setMessage(null);
    const parsedAmount = parseAmount(amount);
    if (Object.keys(errors).length > 0 || parsedAmount == null) return;

    action.holdBack();
    dropReads();
    const result = await addSavingsContribution(userId, goalId, { amount: parsedAmount, contributed_on: input.contributedOn, note }, {
      decided: decision ?? undefined, stillOpen: () => action.isOpen() && sameSignIn(),
    });
    dropReads();
    if (!sameSignIn()) return savingsChanged(userId);
    if (result.status === 'missing') dropDraft(userId, goalId);
    if (!action.isOpen()) {
      // This page is closed. Whichever page is open now shows the result.
      if (result.status === 'saved') void announce({ before: result.before, contribution: result.contribution });
      else if (result.status !== 'unconfirmed') keepNews(userId, goalId, `${formatMoney(parsedAmount)} was not added.`);
      savingsChanged(userId);
      return;
    }

    if (result.status === 'saved') {
      clearForm();
      setOutdated(SAVED);
      void load();
      void announce({ before: result.before, contribution: result.contribution });
    } else if (result.status === 'unconfirmed') {
      clearForm();
      setNotes({ open: [result.attempt], damaged: false });
      setOutdated(NOT_CONFIRMED);
    } else if (result.status === 'storage') {
      setMessage(storageProblem('Nothing was added.'));
    } else if (result.status === 'missing') {
      setPage('missing');
    } else if (result.status === 'blocked') {
      await load();
      setMessage(`Nothing was added. ${BLOCKED}`);
    } else if (result.status === 'failed') {
      setMessage('Nothing was added. Check your connection and try again.');
    } else if (result.status === 'review') {
      // What was typed stays. The user looks at what is there now, and decides again.
      const latest = await load();
      if (latest && !latest.adds.length) setDecision(null);
      setMessage('Nothing was added. Your history or your first try has changed since you decided. Check it first, then add this if you still want to.');
    } else {
      // Usually another phone added something first. What was typed stays, next to the new limit.
      const latest = (await load())?.detail;
      const limit = latest ? check(latest) : {};
      setFieldErrors(limit);
      setMessage(latest && limit.amount
        ? `Nothing was added. This goal has ${formatMoney(getSavingsMetrics(latest.goal.current_amount, latest.goal.target_amount).remainingAmount)} left to save now.`
        : 'Nothing was added. Check the amount and the date, then try again.');
    }
  });

  const remove = (contribution: SavingsContribution) => run('remove', async (action) => {
    if (!userId) return;
    action.holdBack();
    dropReads();
    setMessage(null);
    const result = await deleteSavingsContribution(userId, contribution, { stillOpen: () => action.isOpen() && sameSignIn() });
    dropReads();
    if (!sameSignIn()) return savingsChanged(userId);
    const isDone = result.status === 'deleted' || result.status === 'absent' || result.status === 'unconfirmed';
    if (!action.isOpen()) {
      if (!isDone) keepNews(userId, goalId, `${formatMoney(contribution.amount)} was not removed.`);
      savingsChanged(userId);
    } else if (result.status === 'failed') setMessage('Could not delete this contribution. Try again.');
    else if (result.status === 'storage') setMessage(storageProblem('Nothing was deleted.'));
    else if (result.status === 'blocked') {
      await load();
      setMessage(`Nothing was deleted. ${BLOCKED}`);
    }
    else if (result.status === 'unconfirmed') {
      setNotes((shown) => ({ open: [...shown?.open ?? [], result.attempt], damaged: false }));
      setOutdated(REMOVAL_NOT_CONFIRMED);
    } else {
      setOutdated(result.status === 'deleted' ? REMOVED : ALREADY_REMOVED);
      void load();
    }
  });

  const deleteNow = (seen: SavingsGoal) => run('delete', async (action) => {
    if (!userId) return;
    action.holdBack();
    dropReads();
    setMessage(null);
    const result = await deleteSavingsGoal(seen, userId, { stillOpen: () => action.isOpen() && sameSignIn() });
    dropReads();
    if (!sameSignIn()) return savingsChanged(userId);
    if (result.status === 'deleted' || result.status === 'absent') dropDraft(userId, goalId);
    const isDone = result.status === 'deleted' || result.status === 'absent' || result.status === 'unconfirmed';
    if (!action.isOpen()) {
      if (!isDone) keepNews(userId, goalId, 'This goal was not deleted.');
      savingsChanged(userId);
    } else if (result.status === 'deleted') {
      let left = false;
      action.leave(() => { left = true; router.dismissTo('/savings'); });
      if (!left) setPage('missing');
    } else if (result.status === 'absent') {
      setPage('missing');
    } else if (result.status === 'changed') {
      await load();
      openDialog('Goal changed meanwhile', `${describeGoalChanges(seen, result.latest)}\n\nIt was not deleted. Check it first, then delete it if you still want to.`);
    } else if (result.status === 'unconfirmed') {
      setNotes((shown) => ({ open: [...shown?.open ?? [], result.attempt], damaged: false }));
      setOutdated(DELETION_NOT_CONFIRMED);
    } else if (result.status === 'storage') {
      setMessage(storageProblem('Nothing was deleted.'));
    } else if (result.status === 'blocked') {
      await load();
      setMessage(`Nothing was deleted. ${BLOCKED}`);
    } else {
      setMessage('Could not delete this goal. Check your connection and try again.');
    }
  });

  /** The user confirms the goal on the page, so only that version is deleted. */
  function confirmDeleteGoal({ goal: seen }: GoalDetail) {
    openDialog('Delete savings goal?', 'The goal and its full contribution history will be permanently removed.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void deleteNow(seen) },
    ]);
  }

  function confirmDeleteContribution(contribution: SavingsContribution) {
    openDialog('Delete contribution?', `${formatMoney(contribution.amount)} will be removed from this goal.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void remove(contribution) },
    ]);
  }

  /** The user has decided how these ended. */
  async function settle(decided: SavingsAttempt[]) {
    const ids = decided.map(({ id }) => id);
    await settleAttempts(userId!, ids);
    setNotes((shown) => shown && { ...shown, open: shown.open.filter(({ id }) => !ids.includes(id)) });
  }

  function discard() {
    dropDraft(userId!, goalId);
    setLost(null);
  }

  /** It can still happen. The user goes on, and what had to wait for it is checked again. */
  async function stopWaiting(decided: SavingsAttempt) {
    await settle([decided]);
    void load();
  }

  function confirmDismiss() {
    openDialog('Dismiss without adding?', 'Nothing is added now. The first try may still arrive. If it does, you will see it in your history.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Dismiss', onPress: () => void settle(adds).then(clearForm) },
    ]);
  }

  /** Opens the form with the same answers, or with what the user had typed there already. The first
   * try stays open until the new one is sent. */
  const addAgain = (first: ContributionAttempt, seen: string) => run('decide', async () => {
    setMessage(null);
    const latest = await load();
    if (!latest) return;
    const evidence = evidenceOf(latest.adds, latest.detail.contributions);
    if (evidence !== seen) {
      setMessage('Your history has changed just now. Check it before you decide.');
      return;
    }
    const left = getSavingsMetrics(latest.detail.goal.current_amount, latest.detail.goal.target_amount).remainingAmount;
    // The page now says that the goal is full.
    if (left === 0) return;
    const limit = first.amount > left ? `Only ${formatMoney(left)} is left to save now, so change the amount first. ` : '';
    openDialog('Add it again?', `${limit}The first one may still arrive. If it does, you will see both and can delete one.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Add again',
        onPress: () => {
          if (decision === null) {
            setAmount(String(first.amount));
            setChosenDate(first.contributed_on);
            setNote(first.note ?? '');
            setFieldErrors({});
          }
          showFormNext.current = true;
          setDecision(evidence);
          setShowContributionForm(true);
        },
      },
    ]);
  });

  if (page === 'loading') {
    return <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.surface }}><ActivityIndicator color={authColors.primary} /></View>;
  }

  if (page === 'failed' || page === 'missing' || !detail) {
    return (
      <View style={{ flex: 1, paddingTop: insets.top + 20, paddingHorizontal: 20, alignItems: 'center', justifyContent: 'center', gap: 12, backgroundColor: authColors.surface }}>
        <MaterialIcons name={page === 'failed' ? 'cloud-off' : 'error-outline'} size={40} color={authColors.error} />
        <Text accessibilityRole="alert" style={{ textAlign: 'center', fontSize: 15, lineHeight: 21, fontFamily: authFont.semibold, color: authColors.onSurface }}>{page === 'failed' ? 'Could not load this savings goal. Check your connection and try again.' : 'This savings goal no longer exists.'}</Text>
        {page === 'failed' ? <Pressable accessibilityRole="button" onPress={retry} style={secondaryButtonStyle}><Text style={secondaryTextStyle}>Retry</Text></Pressable> : null}
        <Pressable accessibilityRole="button" onPress={() => goTo(() => router.dismissTo('/savings'))} style={secondaryButtonStyle}><Text style={secondaryTextStyle}>Back to goals</Text></Pressable>
      </View>
    );
  }

  const { contributions, goal } = detail;
  const metrics = getSavingsMetrics(goal.current_amount, goal.target_amount);
  const status = getGoalStatus({ currentAmount: goal.current_amount, targetAmount: goal.target_amount, createdAt: goal.created_at, deadline: goal.deadline }, today);
  const suggestion = getSavingsSuggestion({ currentAmount: goal.current_amount, targetAmount: goal.target_amount, deadline: goal.deadline }, today);
  const reached = metrics.remainingAmount === 0;
  const locked = page !== 'current' || outdated !== null || busy !== null || !notes || notes.damaged || leaving !== undefined;
  /** The user may decide about what is unconfirmed, from figures that are fresh. */
  const undecidable = page !== 'current' || outdated !== null || busy !== null || refreshing || !notes || notes.damaged;
  const matches = attempt ? possibleMatches(attempt, contributions) : [];
  const isFormOpen = showContributionForm && !reached && (!attempt || decision === evidence);
  const lockedStyle = locked && { opacity: 0.5 };
  const notice = outdated ?? (page === 'old'
    ? detail.isConsistent ? 'Could not refresh. These figures may be out of date.' : 'The total and the history do not match yet. Refresh before you change anything.'
    : !notes ? 'This phone could not check for unconfirmed changes. Refresh before you change anything.' : null);
  const editGoal = () => goTo(() => router.push({ pathname: '/savings/manage', params: { goalId: goal.id } }));

  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, backgroundColor: authColors.surface }}>
      <View style={{ paddingTop: insets.top + 8, paddingHorizontal: 18, paddingBottom: 12, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <Pressable accessibilityLabel="Go back" accessibilityRole="button" hitSlop={10} onPress={() => goTo(() => { if (router.canGoBack()) router.back(); else router.replace('/savings'); })}><MaterialIcons name="arrow-back" size={25} color={authColors.onSurface} /></Pressable>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 20, fontFamily: authFont.bold, color: authColors.onSurface }}>{goal.name}</Text>
        <Pressable accessibilityLabel="Edit savings goal" accessibilityRole="button" disabled={locked} hitSlop={10} onPress={editGoal} style={lockedStyle}><MaterialIcons name="edit" size={23} color={authColors.primary} /></Pressable>
      </View>

      <ScrollView ref={scrollView} contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 6, paddingBottom: insets.bottom + 32, gap: 16 }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {notice ? (
          <View style={noticeCardStyle}>
            <Text accessibilityRole="alert" style={noticeTextStyle}>{notice}</Text>
            <Pressable accessibilityRole="button" disabled={refreshing || busy !== null} onPress={retry} style={[secondaryButtonStyle, (refreshing || busy !== null) && { opacity: 0.5 }]}>
              {refreshing ? <ActivityIndicator color={authColors.primary} /> : null}
              <Text style={secondaryTextStyle}>{refreshing ? 'Refreshing…' : outdated === NOT_CONFIRMED ? 'Check history' : 'Refresh'}</Text>
            </Pressable>
          </View>
        ) : null}

        {/* Once a change was sent, the old figures are wrong. They may only be seen fading out while the new ones load. */}
        {outdated && !refreshing ? null : (
          <View style={[{ gap: 16 }, outdated ? { opacity: 0.45 } : null]}>
            {notes?.damaged ? (
              <DamagedNotesCard disabled={busy !== null || refreshing} onCheck={retry} onDecided={retry} onFailed={setMessage} openDialog={openDialog} userId={userId!} />
            ) : null}

            {edit ? (
              <UnconfirmedCard
                actions={[{ label: 'Check again', onPress: retry }, { label: 'Review change', onPress: editGoal }]}
                body={lost
                  ? `This earlier change may still arrive. Your later change wasn’t saved: ${describeGoalFields(lost).join(' · ')}.`
                  : 'This goal still has its old values, but your change may still arrive.'}
                disabled={undecidable || leaving !== undefined}
                entry={describeGoalFields(edit.changes).join(' · ')}
                title="We couldn’t confirm this change"
              />
            ) : lost ? (
              <UnconfirmedCard
                actions={[{ label: 'Review change', onPress: editGoal }, { label: 'Discard my change', onPress: discard }]}
                body={describeSavedValues(goal, lost)}
                disabled={locked}
                entry={describeGoalFields(lost).join(' · ')}
                title="Your last change wasn’t saved"
              />
            ) : null}

            {leaving ? (
              <UnconfirmedCard
                actions={[{ label: 'Check again', onPress: retry }, { label: 'Stop waiting', onPress: () => void stopWaiting(leaving) }]}
                body={`${leaving.kind === 'delete' ? 'This goal is still here, but it may still be deleted.' : 'It is still in your history, but it may still be removed.'} Until you know, nothing can be changed. If you stop waiting, it can still happen later.`}
                disabled={undecidable}
                entry={leaving.kind === 'remove' ? describeContribution(leaving) : undefined}
                title={leaving.kind === 'delete' ? 'We couldn’t confirm the deletion' : 'We couldn’t confirm this removal'}
              />
            ) : null}

            {attempt && !isFormOpen ? (
              <UnconfirmedCard
                actions={[
                  matches.length ? { label: 'Yes, it was saved', onPress: () => void settle(adds).then(clearForm) } : { label: 'Check history', onPress: retry },
                  ...(reached ? [] : [{ label: matches.length ? 'No, add it again' : 'Add it again', onPress: () => void addAgain(attempt, evidence) }]),
                  { label: 'Dismiss without adding', onPress: confirmDismiss },
                ]}
                body={[
                  isAskingAgain && 'Your history has changed since you decided, so nothing was added.',
                  `You tried this on ${formatMoment(attempt.since)}.`,
                  matches.length ? 'Your history has an entry that looks the same. Is it the one you tried to add?' : 'It is not in your history yet, but it may still arrive. Check your history before adding it again.',
                  attempt.restored && 'A backup may have been restored since your attempt. An older entry could look the same.',
                  reached && 'This goal has reached its target, so nothing more can be added.',
                ].filter(Boolean).join(' ')}
                disabled={undecidable || leaving !== undefined}
                entry={describeContribution(attempt)}
                matches={matches.map((match) => ({ id: match.id, entry: describeContribution(match), saved: `Saved on ${formatMoment(match.created_at)}` }))}
                title="We couldn’t confirm this contribution"
              />
            ) : null}

            <View style={summaryCardStyle}>
              <ProgressRing color={status.color} progress={metrics.ratio} size={162} strokeWidth={12}>
                <Text style={{ fontSize: 20, fontFamily: authFont.bold, color: status.color }}>{metrics.percentLabel}</Text>
                <Text style={{ marginTop: 2, fontSize: 21, fontFamily: authFont.bold, color: authColors.onSurface }}>{formatMoney(metrics.currentAmount)}</Text>
                <Text style={{ fontSize: 12, fontFamily: authFont.regular, color: authColors.onSurfaceVariant }}>of {formatMoney(metrics.targetAmount)}</Text>
              </ProgressRing>
              <Text style={{ fontSize: 15, fontFamily: authFont.bold, color: status.color }}>{status.label}</Text>
              <View style={{ width: '100%', flexDirection: 'row', gap: 10 }}>
                <View style={metricTileStyle}><Text style={metricLabelStyle}>REMAINING</Text><Text style={metricValueStyle}>{formatMoney(metrics.remainingAmount)}</Text></View>
                <View style={metricTileStyle}><Text style={metricLabelStyle}>DEADLINE</Text><Text style={metricValueStyle}>{formatGoalDate(goal.deadline)}</Text></View>
              </View>
            </View>

            <View style={suggestionCardStyle}>
              <View style={suggestionIconStyle}><MaterialIcons name="lightbulb" size={22} color={authColors.primary} /></View>
              <View style={{ flex: 1 }}><Text style={{ fontSize: 13, fontFamily: authFont.bold, color: authColors.primary }}>FINCOACH SAVING SUGGESTION</Text><Text style={{ marginTop: 5, fontSize: 14, lineHeight: 20, fontFamily: authFont.regular, color: authColors.onSurface }}>{suggestion}</Text></View>
            </View>

            {!reached && (!attempt || isFormOpen) ? (
              <Pressable accessibilityRole="button" disabled={locked} onPress={toggleForm} style={[primaryButtonStyle, lockedStyle]}>
                <MaterialIcons name={isFormOpen ? 'close' : 'add'} size={20} color={authColors.onPrimary} />
                <Text style={{ fontSize: 15, fontFamily: authFont.semibold, color: authColors.onPrimary }}>{isFormOpen ? 'Close contribution form' : 'Add contribution'}</Text>
              </Pressable>
            ) : null}

            {isFormOpen ? (
              <View
                onLayout={({ nativeEvent }) => {
                  if (showFormNext.current) scrollView.current?.scrollTo({ y: nativeEvent.layout.y });
                  showFormNext.current = false;
                }}
                style={formCardStyle}>
                <Text style={{ fontSize: 17, fontFamily: authFont.bold, color: authColors.onSurface }}>Record contribution</Text>
                {attempt ? <Text style={{ fontSize: 13, lineHeight: 18, fontFamily: authFont.regular, color: authColors.onSurfaceVariant }}>{`Your first try of ${formatMoney(attempt.amount)} is still unconfirmed.`}</Text> : null}
                <View style={{ gap: 7 }}><Text style={labelStyle}>Amount</Text><View style={{ position: 'relative', justifyContent: 'center' }}><Text style={currencyPrefixStyle}>RM</Text><TextInput accessibilityLabel="Contribution amount in Ringgit Malaysia" editable={busy === null} keyboardType="decimal-pad" onChangeText={(value) => { setAmount(amountText(value)); setFieldErrors((previous) => ({ ...previous, amount: undefined })); }} placeholder="50.00" placeholderTextColor={authColors.outline} style={[fieldStyle, { paddingLeft: 48 }, fieldErrors.amount && errorFieldStyle]} value={amount} /></View>{fieldErrors.amount ? <Text style={errorTextStyle}>{fieldErrors.amount}</Text> : null}</View>
                <DateField error={fieldErrors.contributedOn} label="Contribution date" maximumDate={today} onChange={(value) => { setChosenDate(value || null); setFieldErrors((previous) => ({ ...previous, contributedOn: undefined })); }} value={chosenDate ?? today} />
                <View style={{ gap: 7 }}><Text style={labelStyle}>Note (optional)</Text><TextInput accessibilityLabel="Contribution note" editable={busy === null} maxLength={200} multiline onChangeText={(value) => { setNote(value); setFieldErrors((previous) => ({ ...previous, note: undefined })); }} placeholder="e.g. Part-time pay" placeholderTextColor={authColors.outline} style={[fieldStyle, { minHeight: 82, textAlignVertical: 'top' }, fieldErrors.note && errorFieldStyle]} value={note} />{fieldErrors.note ? <Text style={errorTextStyle}>{fieldErrors.note}</Text> : null}</View>
                <Pressable accessibilityRole="button" disabled={locked} onPress={() => void add()} style={({ pressed }) => [primaryButtonStyle, (pressed || locked) && { opacity: 0.82 }]}>{busy === 'add' ? <ActivityIndicator color={authColors.onPrimary} /> : <MaterialIcons name="check" size={20} color={authColors.onPrimary} />}<Text style={{ fontSize: 15, fontFamily: authFont.semibold, color: authColors.onPrimary }}>{busy === 'add' ? 'Saving…' : 'Save contribution'}</Text></Pressable>
              </View>
            ) : null}

            {message ? <Text accessibilityRole="alert" style={[errorTextStyle, { fontSize: 14 }]}>{message}</Text> : null}

            <View style={{ gap: 10 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}><Text style={{ fontSize: 18, fontFamily: authFont.bold, color: authColors.onSurface }}>Contribution history</Text><Text style={{ fontSize: 13, fontFamily: authFont.regular, color: authColors.onSurfaceVariant }}>{contributions.length} record{contributions.length === 1 ? '' : 's'}</Text></View>
              {contributions.length === 0 ? (
                <View style={emptyHistoryStyle}><MaterialIcons name="history" size={30} color={authColors.outline} /><Text style={{ fontSize: 14, fontFamily: authFont.semibold, color: authColors.onSurface }}>No contributions recorded</Text><Text style={{ textAlign: 'center', fontSize: 13, lineHeight: 18, fontFamily: authFont.regular, color: authColors.onSurfaceVariant }}>Your dated contribution history will appear here.</Text></View>
              ) : contributions.map((contribution) => (
                <View key={contribution.id} style={historyRowStyle}>
                  <View style={historyIconStyle}><MaterialIcons name="arrow-upward" size={19} color="#06764c" /></View>
                  <View style={{ flex: 1 }}><Text style={{ fontSize: 16, fontFamily: authFont.bold, color: authColors.onSurface }}>{formatMoney(contribution.amount)}</Text><Text style={{ marginTop: 2, fontSize: 13, fontFamily: authFont.regular, color: authColors.onSurfaceVariant }}>{formatGoalDate(contribution.contributed_on)}</Text>{contribution.note ? <Text style={{ marginTop: 4, fontSize: 13, lineHeight: 18, fontFamily: authFont.regular, color: authColors.onSurface }}>{contribution.note}</Text> : null}</View>
                  <Pressable accessibilityLabel={`Delete ${formatMoney(contribution.amount)} contribution`} accessibilityRole="button" disabled={locked} hitSlop={9} onPress={() => confirmDeleteContribution(contribution)} style={lockedStyle}><MaterialIcons name="delete-outline" size={22} color={authColors.error} /></Pressable>
                </View>
              ))}
            </View>

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
              <Pressable accessibilityRole="button" disabled={locked} onPress={editGoal} style={[secondaryButtonStyle, { flex: 1 }, lockedStyle]}><MaterialIcons name="edit" size={18} color={authColors.primary} /><Text style={secondaryTextStyle}>Edit goal</Text></Pressable>
              <Pressable accessibilityRole="button" disabled={locked} onPress={() => confirmDeleteGoal(detail)} style={[deleteButtonStyle, { flex: 1 }, lockedStyle]}><MaterialIcons name="delete-outline" size={18} color={authColors.error} /><Text style={{ fontSize: 14, fontFamily: authFont.semibold, color: authColors.error }}>Delete goal</Text></Pressable>
            </View>
          </View>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const summaryCardStyle = { alignItems: 'center', gap: 12, padding: 18, borderRadius: 20, backgroundColor: authColors.surfaceContainerLowest, borderWidth: 0.5, borderColor: authColors.outlineVariant } as const;
const metricTileStyle = { flex: 1, minHeight: 66, padding: 10, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.surfaceContainerLow } as const;
const metricLabelStyle = { fontSize: 11, fontFamily: authFont.bold, color: authColors.onSurfaceVariant } as const;
const metricValueStyle = { marginTop: 4, textAlign: 'center', fontSize: 14, fontFamily: authFont.semibold, color: authColors.onSurface } as const;
const suggestionCardStyle = { flexDirection: 'row', alignItems: 'flex-start', gap: 12, padding: 16, borderRadius: 16, backgroundColor: authColors.primaryFixed } as const;
const suggestionIconStyle = { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.surfaceContainerLowest } as const;
const primaryButtonStyle = { minHeight: 50, borderRadius: 14, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 8, backgroundColor: authColors.primary } as const;
const secondaryButtonStyle = { minHeight: 46, paddingHorizontal: 16, borderRadius: 13, borderWidth: 1, borderColor: authColors.primary, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 6 } as const;
const deleteButtonStyle = { minHeight: 46, paddingHorizontal: 16, borderRadius: 13, borderWidth: 1, borderColor: authColors.error, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 6 } as const;
const formCardStyle = { gap: 15, padding: 16, borderRadius: 18, backgroundColor: authColors.surfaceContainerLowest, borderWidth: 1, borderColor: authColors.primaryFixedDim } as const;
const labelStyle = { marginLeft: 2, fontSize: 13, fontFamily: authFont.semibold, color: authColors.onSurfaceVariant } as const;
const fieldStyle = { minHeight: 50, paddingHorizontal: 15, paddingVertical: 12, borderRadius: 12, borderWidth: 1, borderColor: authColors.outlineVariant, backgroundColor: authColors.surfaceContainerLowest, fontSize: 15, fontFamily: authFont.regular, color: authColors.onSurface } as const;
const errorFieldStyle = { borderColor: authColors.error } as const;
const errorTextStyle = { marginLeft: 2, fontSize: 12, fontFamily: authFont.regular, color: authColors.error } as const;
const currencyPrefixStyle = { position: 'absolute', left: 15, zIndex: 1, fontSize: 15, fontFamily: authFont.semibold, color: authColors.onSurfaceVariant } as const;
const emptyHistoryStyle = { alignItems: 'center', gap: 7, padding: 24, borderRadius: 16, backgroundColor: authColors.surfaceContainerLow } as const;
const historyRowStyle = { flexDirection: 'row', alignItems: 'flex-start', gap: 12, padding: 14, borderRadius: 15, backgroundColor: authColors.surfaceContainerLowest, borderWidth: 0.5, borderColor: authColors.outlineVariant } as const;
const historyIconStyle = { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center', backgroundColor: '#d9f5e8' } as const;
const secondaryTextStyle = { fontSize: 14, fontFamily: authFont.semibold, color: authColors.primary } as const;
const noticeCardStyle = { gap: 12, padding: 16, borderRadius: 16, backgroundColor: authColors.surfaceContainerLow, borderWidth: 1, borderColor: authColors.outlineVariant } as const;
const noticeTextStyle = { fontSize: 14, lineHeight: 20, fontFamily: authFont.semibold, color: authColors.onSurface } as const;
