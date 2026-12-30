import { MaterialIcons } from '@expo/vector-icons';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BudgetProgress } from '@/components/budget/budget-progress';
import { CategoryLimitRow } from '@/components/budget/category-limit-row';
import { CategoryPicker } from '@/components/budget/category-picker';
import { MoneyField } from '@/components/budget/money-field';
import { AppText as Text } from '@/components/ui/app-text';
import { appDialog } from '@/components/ui/app-dialog';
import { authColors, authFont } from '@/constants/auth-theme';
import { emitBudgetAlertsAfterBudgetChange } from '@/lib/alert-events';
import { summarizeBudgetAlerts } from '@/lib/alerts-domain';
import { deleteMonthlyBudget, fetchBudgetCategories, fetchBudgetMonth, saveBudgetMonth } from '@/lib/budget';
import { budgetChanged, onBudgetChange } from '@/lib/budget-changes';
import { type BudgetDraft, findBudgetErrors, formatBudgetMonth, monthKey, parseBudgetMoney, reviewBudgetChanges, sameSavedBudget, type SavedBudget } from '@/lib/budget-domain';
import { useAuth } from '@/lib/auth-context';
import type { BudgetMonthData, Category } from '@/lib/types';

const LOAD_ERROR = 'Could not load this budget month. Check your connection and try again.';
const CHANGED_ELSEWHERE = 'This budget was changed after you opened it. Check the amounts, then save again.';

function savedBudget(data: BudgetMonthData): SavedBudget {
  return {
    overall: data.monthlyBudget?.limit_amount ?? null,
    limits: new Map(data.categoryLimits.map((limit) => [limit.category_id, limit.amount])),
  };
}

/** A saved limit this form cannot show would be removed by a save without the user knowing. */
function hasHiddenLimit(data: BudgetMonthData) {
  return data.categoryLimits.some((limit) => !data.categories.some((category) => category.id === limit.category_id));
}

function writeError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message.includes('Category limits cannot exceed')) return 'Category limits cannot exceed the overall monthly budget.';
  if (message.includes('Overall monthly budget cannot be lower')) return 'Reduce category limits before lowering the overall budget.';
  if (message.includes('monthly_budgets') || message.includes('schema cache')) return 'Run the Budget migration in Supabase before saving.';
  return 'Could not save the budget. Check your connection and try again.';
}

function compactMoney(value: number) {
  const rounded = Math.round(value * 100) / 100;
  return `RM ${rounded.toLocaleString('en-MY', {
    minimumFractionDigits: Number.isInteger(rounded) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export default function ManageBudgetScreen() {
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ categoryId?: string; month?: string }>();
  const selectedMonth = /^\d{4}-\d{2}-01$/.test(params.month ?? '') ? params.month! : monthKey();
  const suggestedCategoryId = /^\d+$/.test(params.categoryId ?? '') ? Number(params.categoryId) : null;
  const { session } = useAuth();
  const userId = session?.user.id;
  const [data, setData] = useState<BudgetMonthData | null>(null);
  const [overall, setOverall] = useState('');
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [editingOverall, setEditingOverall] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Closes the gap before React shows the disabled Save button.
  const submitting = useRef(false);
  // False once the user has left, so a save that finishes later cannot close another screen.
  const onScreen = useRef(false);
  // The last try to save. It may be stored although its answer was lost.
  const attempted = useRef<SavedBudget | null>(null);
  // Counts the month answers shown here. A category list requested before one of them may be older.
  const monthAnswers = useRef(0);
  // Typed after a failed load. The next load must not replace it.
  const typedOverall = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    if (!userId) return;
    fetchBudgetMonth(userId, selectedMonth).then((result) => {
      if (!active) return;
      if (hasHiddenLimit(result)) throw new Error(LOAD_ERROR);
      monthAnswers.current += 1;
      const savedCategoryIds = result.categoryLimits.map((limit) => limit.category_id);
      const canSuggestCategory = suggestedCategoryId != null
        && result.categories.some((category) => category.id === suggestedCategoryId);
      setData(result);
      setOverall(typedOverall.current ?? (result.monthlyBudget ? String(result.monthlyBudget.limit_amount) : ''));
      typedOverall.current = null;
      setSelectedIds(canSuggestCategory && !savedCategoryIds.includes(suggestedCategoryId)
        ? [...savedCategoryIds, suggestedCategoryId]
        : savedCategoryIds);
      setAmounts(Object.fromEntries(result.categoryLimits.map((limit) => [limit.category_id, String(limit.amount)])));
      setEditingOverall(!result.monthlyBudget);
      setMessage(null);
    }).catch(() => { if (active) setMessage(LOAD_ERROR); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [loadAttempt, selectedMonth, suggestedCategoryId, userId]);

  useFocusEffect(useCallback(() => {
    onScreen.current = true;
    return () => { onScreen.current = false; };
  }, []));

  useFocusEffect(useCallback(() => {
    if (!userId) return;
    let active = true;
    const readCategories = () => {
      const answers = monthAnswers.current;
      fetchBudgetCategories(userId)
        .then((categories) => {
          if (!active || answers !== monthAnswers.current) return;
          setData((current) => current ? { ...current, categories } : current);
        })
        .catch(() => {});
    };
    readCategories();
    const stopListening = onBudgetChange(userId, (month) => { if (!month) readCategories(); });
    return () => { active = false; stopListening(); };
  }, [userId]));

  const selectedCategories = useMemo(() => {
    const categoriesById = new Map((data?.categories ?? []).map((category) => [category.id, category]));
    return selectedIds.map((id) => categoriesById.get(id)).filter((category): category is Category => Boolean(category));
  }, [data?.categories, selectedIds]);
  const addableCategories = useMemo(() => (data?.categories ?? []).filter((category) => !selectedIds.includes(category.id)), [data?.categories, selectedIds]);
  const parsedAmounts = selectedCategories.map((category) => parseBudgetMoney(amounts[category.id] ?? '') ?? 0);
  const allocatedTotal = Math.round(parsedAmounts.reduce((sum, amount) => sum + amount, 0) * 100) / 100;
  const overallAmount = parseBudgetMoney(overall) ?? 0;
  const availableAmount = Math.round((overallAmount - allocatedTotal) * 100) / 100;
  const allocationRatio = overallAmount > 0 ? allocatedTotal / overallAmount : 0;

  // What is on the screen.
  const draft: BudgetDraft = { overall, categoryIds: selectedCategories.map((category) => category.id), amounts };
  // Every row the user has not removed, also one that an incomplete category list hides.
  const form: BudgetDraft = { ...draft, categoryIds: selectedIds };

  /** Fixing one amount can also fix another field, so drop every error that is no longer true. */
  function recheckErrors(next: BudgetDraft, editedField: string) {
    const remaining = findBudgetErrors(next);
    setErrors((current) => Object.fromEntries(
      Object.entries(remaining).filter(([field]) => current[field] && field !== editedField),
    ));
  }

  function leave() {
    if (onScreen.current) router.back();
  }

  function addCategory(category: Category) {
    setErrors({});
    setSelectedIds((current) => current.includes(category.id) ? current : [...current, category.id]);
    setAmounts((current) => ({ ...current, [category.id]: current[category.id] ?? '' }));
    setPickerOpen(false);
  }

  function removeCategory(categoryId: number) {
    setSelectedIds((current) => current.filter((id) => id !== categoryId));
    recheckErrors({ ...draft, categoryIds: draft.categoryIds.filter((id) => id !== categoryId) }, `category-${categoryId}`);
  }

  async function save() {
    if (!userId || submitting.current) return;
    // Without the saved limits a save would remove them, so load first.
    if (!data) { setLoading(true); setMessage(null); setLoadAttempt((attempt) => attempt + 1); return; }
    const nextErrors = findBudgetErrors(draft);
    if (Object.keys(nextErrors).length) {
      setErrors(nextErrors);
      if (nextErrors.overall) setEditingOverall(true);
      return;
    }

    submitting.current = true;
    setSaving(true);
    setMessage(null);
    try {
      const latest = await fetchBudgetMonth(userId, selectedMonth);
      if (hasHiddenLimit(latest)) { stopSaving(LOAD_ERROR); return; }
      const review = reviewLatest(latest, data, form);
      if (review.unseen) {
        showReview(latest, review);
        stopSaving(CHANGED_ELSEWHERE);
        return;
      }
      // Exactly what was checked above, never a row that only an old category list still shows.
      const limits = review.draft.categoryIds.map((id) => ({ category_id: id, amount: parseBudgetMoney(amounts[id] ?? '')! }));
      attempted.current = { overall: overallAmount, limits: new Map(limits.map((limit) => [limit.category_id, limit.amount])) };
      await saveBudgetMonth(userId, selectedMonth, overallAmount, limits);
      budgetChanged(userId, selectedMonth);
    } catch (error) {
      stopSaving(writeError(error));
      return;
    }
    await syncBudgetAlerts();
  }

  /** Compares a form with what is saved now. Save and Delete both rely on this one check. */
  function reviewLatest(latest: BudgetMonthData, shown: BudgetMonthData, current: BudgetDraft) {
    const saved = savedBudget(latest);
    // A try whose answer was lost is the user's own change.
    const opened = attempted.current && sameSavedBudget(attempted.current, saved) ? saved : savedBudget(shown);
    // A deleted category took its limit with it.
    const kept = { ...current, categoryIds: current.categoryIds.filter((id) => latest.categories.some((category) => category.id === id)) };
    const review = reviewBudgetChanges(opened, saved, kept);
    return {
      draft: review?.draft ?? kept,
      notes: review?.notes ?? {},
      monthChanged: !sameSavedBudget(opened, saved),
      // Also true when the screen shows other rows: one that an incomplete list hid without the user
      // removing it, or one whose category is gone.
      unseen: review !== null || kept.categoryIds.length !== draft.categoryIds.length
        || kept.categoryIds.some((id) => !draft.categoryIds.includes(id)),
    };
  }

  function showReview(latest: BudgetMonthData, review: { draft: BudgetDraft; notes: Record<string, string> }) {
    monthAnswers.current += 1;
    setData(latest);
    setOverall(review.draft.overall);
    setSelectedIds(review.draft.categoryIds);
    setAmounts(review.draft.amounts);
    setErrors(review.notes);
    if (review.notes.overall) setEditingOverall(true);
  }

  /** The save did not happen. Someone who already left this screen is told in a dialog. */
  function stopSaving(reason: string) {
    submitting.current = false;
    setSaving(false);
    setMessage(reason);
    if (onScreen.current) return;
    appDialog.open('Could not update the budget', reason);
    // The write may have been stored although its answer was lost.
    if (userId) budgetChanged(userId, selectedMonth);
  }

  /** A limit set at or below what was already spent this month alerts now, not never. */
  async function syncBudgetAlerts() {
    try {
      const summary = summarizeBudgetAlerts(await emitBudgetAlertsAfterBudgetChange(userId!, selectedMonth));
      if (summary) await appDialog.open(summary.title, summary.message);
      leave();
    } catch {
      appDialog.open(
        'Budget saved',
        'The budget is safe, but its budget alert could not synchronize. Retry the alert sync now?',
        [
          { text: 'Continue', onPress: leave },
          { text: 'Retry sync', onPress: () => void syncBudgetAlerts() },
        ],
      );
    }
  }

  function confirmDelete(shown: BudgetMonthData, current: BudgetDraft, changed = false) {
    if (!shown.monthlyBudget || !userId) return;
    const removes = `This removes the overall budget and all category limits for ${formatBudgetMonth(selectedMonth)}.`;
    appDialog.open('Delete monthly budget?', changed ? `This budget was changed after you opened it. ${removes}` : removes, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void deleteMonth(shown, current) },
    ]);
  }

  /** Deletes only the month the user has seen. Anything newer is shown and confirmed again. */
  async function deleteMonth(shown: BudgetMonthData, current: BudgetDraft) {
    if (!userId || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setMessage(null);
    try {
      const latest = await fetchBudgetMonth(userId, selectedMonth);
      if (hasHiddenLimit(latest)) { stopSaving(LOAD_ERROR); return; }
      const review = reviewLatest(latest, shown, current);
      if (latest.monthlyBudget && review.monthChanged) {
        showReview(latest, review);
        stopSaving(CHANGED_ELSEWHERE);
        if (onScreen.current) confirmDelete(latest, review.draft, true);
        return;
      }
      if (latest.monthlyBudget) await deleteMonthlyBudget(latest.monthlyBudget.id, userId);
      budgetChanged(userId, selectedMonth);
      leave();
    } catch (error) {
      stopSaving(writeError(error));
    }
  }

  return (
    <View style={{ flex: 1, backgroundColor: authColors.surface }}>
      <View style={{ minHeight: insets.top + 82, paddingTop: insets.top + 8, paddingHorizontal: 20, paddingBottom: 10, alignItems: 'center', justifyContent: 'center' }}>
        <Pressable accessibilityLabel="Go back" accessibilityRole="button" hitSlop={8} onPress={() => router.back()} style={({ pressed }) => [backButton, { top: insets.top + 12, opacity: pressed ? 0.55 : 1 }]}><MaterialIcons name="arrow-back" size={27} color={authColors.primary} /></Pressable>
        <Text selectable style={{ fontFamily: authFont.bold, fontSize: 20, letterSpacing: -0.2, color: authColors.primary }}>Edit Monthly Budget</Text>
        <Text selectable style={{ fontFamily: authFont.semibold, fontSize: 14, color: authColors.onSurfaceVariant }}>{formatBudgetMonth(selectedMonth)}</Text>
      </View>

      {loading ? <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10 }}><ActivityIndicator color={authColors.primary} /><Text>Loading…</Text></View> : (
        <>
          <ScrollView pointerEvents={saving ? 'none' : 'auto'} keyboardShouldPersistTaps="handled" contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 24, gap: 18 }}>
            {message ? <Text selectable accessibilityRole="alert" style={errorBox}>{message}</Text> : null}

            <View style={limitCard}>
              <Text selectable style={labelCaps}>MONTHLY SPENDING LIMIT</Text>
              {editingOverall ? (
                <View style={{ gap: 10 }}>
                  <MoneyField editable={!saving} label="Amount" value={overall} onChangeText={(value) => { if (!data) typedOverall.current = value; setOverall(value); recheckErrors({ ...draft, overall: value }, 'overall'); }} error={errors.overall} />
                  {overall ? <Pressable accessibilityRole="button" onPress={() => setEditingOverall(false)} style={({ pressed }) => ({ alignSelf: 'flex-end', minHeight: 40, justifyContent: 'center', paddingHorizontal: 10, opacity: pressed ? 0.55 : 1 })}><Text style={textAction}>Done</Text></Pressable> : null}
                </View>
              ) : (
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <Text selectable style={{ flex: 1, fontFamily: authFont.bold, fontSize: 32, letterSpacing: -0.5, color: authColors.onSurface, fontVariant: ['tabular-nums'] }}>{compactMoney(overallAmount)}</Text>
                  <Pressable accessibilityRole="button" onPress={() => setEditingOverall(true)} style={({ pressed }) => ({ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 8, opacity: pressed ? 0.55 : 1 })}><MaterialIcons name="edit" size={20} color={authColors.primary} /><Text style={textAction}>Change</Text></Pressable>
                </View>
              )}
            </View>

            <View style={allocationCard}>
              <View style={{ flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
                <Text selectable style={{ fontFamily: authFont.semibold, fontSize: 15, color: authColors.onSurface, fontVariant: ['tabular-nums'] }}>{compactMoney(allocatedTotal)} assigned</Text>
                <Text accessibilityLiveRegion="polite" selectable style={{ textAlign: 'right', fontFamily: authFont.semibold, fontSize: 15, color: availableAmount < 0 ? authColors.error : '#159B61', fontVariant: ['tabular-nums'] }}>{availableAmount < 0 ? `${compactMoney(Math.abs(availableAmount))} over limit` : `${compactMoney(availableAmount)} available`}</Text>
              </View>
              <BudgetProgress ratio={allocationRatio} color={availableAmount < 0 ? authColors.error : authColors.primary} height={8} />
            </View>

            <View style={{ gap: 5 }}>
              <Text selectable style={sectionTitle}>Set category limits</Text>
              <Text selectable style={helperText}>Choose only the categories you want to control.</Text>
            </View>

            {selectedCategories.length ? (
              <View style={categoryList}>
                {selectedCategories.map((category, index) => (
                  <CategoryLimitRow
                    key={category.id}
                    category={category}
                    editable={!saving}
                    error={errors[`category-${category.id}`]}
                    isLast={index === selectedCategories.length - 1}
                    onChangeText={(value) => {
                      setAmounts((current) => ({ ...current, [category.id]: value }));
                      recheckErrors({ ...draft, amounts: { ...draft.amounts, [category.id]: value } }, `category-${category.id}`);
                    }}
                    onRemove={() => removeCategory(category.id)}
                    value={amounts[category.id] ?? ''}
                  />
                ))}
              </View>
            ) : (
              <View style={[categoryList, { alignItems: 'center', gap: 7, paddingVertical: 22 }]}>
                <MaterialIcons name="category" size={27} color={authColors.outline} />
                <Text selectable style={{ textAlign: 'center', fontFamily: authFont.semibold, fontSize: 14, color: authColors.onSurface }}>No category limits selected</Text>
                <Text selectable style={[helperText, { textAlign: 'center' }]}>Your monthly spending limit still applies to every recorded expense.</Text>
              </View>
            )}

            {pickerOpen ? (
              <View style={pickerPanel}>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <View style={{ flex: 1, gap: 2 }}><Text selectable style={{ fontFamily: authFont.bold, fontSize: 16, color: authColors.onSurface }}>Choose a category</Text><Text selectable style={helperText}>Select one to add its monthly limit.</Text></View>
                  <Pressable accessibilityLabel="Close category picker" accessibilityRole="button" hitSlop={8} onPress={() => setPickerOpen(false)} style={({ pressed }) => ({ width: 40, height: 40, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.55 : 1 })}><MaterialIcons name="close" size={22} color={authColors.onSurfaceVariant} /></Pressable>
                </View>
                {addableCategories.length ? <CategoryPicker categories={addableCategories} selectedIds={[]} onToggle={addCategory} /> : <Text selectable style={helperText}>All available categories already have a limit.</Text>}
              </View>
            ) : null}

            <Pressable accessibilityRole="button" disabled={!addableCategories.length} onPress={() => setPickerOpen((current) => !current)} style={({ pressed }) => [outlineButton, { opacity: !addableCategories.length ? 0.45 : pressed ? 0.65 : 1 }]}><MaterialIcons name="add" size={23} color={authColors.primary} /><Text style={outlineButtonText}>{addableCategories.length ? 'Add category limit' : 'All categories added'}</Text></Pressable>

            <Pressable accessibilityRole="button" onPress={() => router.push('/budget/categories' as never)} style={({ pressed }) => [categoryLink, { opacity: pressed ? 0.6 : 1 }]}><MaterialIcons name="category" size={22} color={authColors.primary} /><Text style={textAction}>Manage expense categories</Text></Pressable>

            {data?.monthlyBudget ? <Pressable accessibilityRole="button" disabled={saving} onPress={() => confirmDelete(data, form)} style={({ pressed }) => [deleteButton, { opacity: saving ? 0.45 : pressed ? 0.65 : 1 }]}><MaterialIcons name="delete-outline" size={20} color={authColors.error} /><Text style={{ fontFamily: authFont.semibold, color: authColors.error }}>Delete this month&apos;s budget</Text></Pressable> : null}
          </ScrollView>

          <View style={{ paddingHorizontal: 20, paddingTop: 12, paddingBottom: insets.bottom + 12, borderTopWidth: 1, borderTopColor: authColors.outlineVariant, backgroundColor: authColors.surfaceContainerLowest }}>
            <Pressable accessibilityRole="button" disabled={saving} onPress={() => void save()} style={({ pressed }) => [primaryButton, { opacity: saving ? 0.55 : pressed ? 0.82 : 1 }]}>{saving ? <ActivityIndicator color={authColors.onPrimary} /> : <MaterialIcons name="save" size={21} color={authColors.onPrimary} />}<Text style={primaryButtonText}>{saving ? 'Saving…' : 'Save monthly budget'}</Text></Pressable>
          </View>
        </>
      )}
    </View>
  );
}

const backButton = { position: 'absolute', left: 20, width: 42, height: 42, alignItems: 'center', justifyContent: 'center', borderRadius: 12 } as const;
const limitCard = { gap: 8, padding: 14, borderRadius: 16, backgroundColor: authColors.surfaceContainerLowest, boxShadow: '0 4px 12px rgba(27, 27, 35, 0.06)' } as const;
const allocationCard = { gap: 13, padding: 16, borderRadius: 16, backgroundColor: authColors.primaryFixed, borderWidth: 1, borderColor: authColors.primaryFixedDim } as const;
const categoryList = { paddingHorizontal: 14, borderRadius: 16, backgroundColor: authColors.surfaceContainerLowest, boxShadow: '0 4px 12px rgba(27, 27, 35, 0.05)' } as const;
const pickerPanel = { gap: 14, padding: 16, borderRadius: 16, backgroundColor: authColors.surfaceContainerLow, borderWidth: 1, borderColor: authColors.outlineVariant } as const;
const sectionTitle = { fontFamily: authFont.bold, fontSize: 18, color: authColors.onSurface } as const;
const helperText = { fontFamily: authFont.regular, fontSize: 13, lineHeight: 18, color: authColors.onSurfaceVariant } as const;
const labelCaps = { fontFamily: authFont.bold, fontSize: 11, lineHeight: 15, letterSpacing: 0.6, color: authColors.onSurfaceVariant } as const;
const textAction = { fontFamily: authFont.semibold, fontSize: 14, color: authColors.primary } as const;
const errorBox = { padding: 12, borderRadius: 12, backgroundColor: '#FFDAD6', fontFamily: authFont.regular, fontSize: 13, color: authColors.error } as const;
const outlineButton = { minHeight: 50, borderRadius: 14, borderWidth: 1.5, borderColor: authColors.primary, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: authColors.surfaceContainerLowest } as const;
const outlineButtonText = { fontFamily: authFont.semibold, fontSize: 15, color: authColors.primary } as const;
const categoryLink = { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 } as const;
const primaryButton = { minHeight: 54, borderRadius: 14, backgroundColor: authColors.primary, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9, boxShadow: '0 4px 12px rgba(70, 72, 212, 0.20)' } as const;
const primaryButtonText = { fontFamily: authFont.semibold, fontSize: 15, color: authColors.onPrimary } as const;
const deleteButton = { minHeight: 46, borderRadius: 12, backgroundColor: '#FFF1F0', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 } as const;
