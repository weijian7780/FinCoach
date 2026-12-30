import { createIdempotentAlert, ensureNotificationPreferences } from './alerts';
import { DEFAULT_BUDGET_WARNING_PERCENT, buildBudgetDedupeKey, buildSavingsDedupeKey, getCrossedBudgetThreshold, getCrossedSavingsMilestones, getReachedBudgetThreshold } from './alerts-domain';
import { fetchBudgetMonth } from './budget';
import { loadBudgetWarningPercent } from './budget-warning-setting';
import type { SavingsStep } from './savings-domain';
import { fetchTransactions } from './transactions';
import type { AlertRecord, AlertWriteInput, BudgetMonthData, NotificationPreferences, SavingsGoal, TransactionWithCategory } from './types';

type BudgetEventDependencies = {
  fetchPreferences: (userId: string) => Promise<NotificationPreferences>;
  fetchTransactions: (userId: string) => Promise<TransactionWithCategory[]>;
  fetchBudgetMonth: (userId: string, month: string) => Promise<BudgetMonthData>;
  createAlert: (userId: string, input: AlertWriteInput) => Promise<AlertRecord>;
  /** Phone-only setting; missing means the default 80%. */
  fetchWarningPercent?: (userId: string) => Promise<number>;
};

type SavingsEventDependencies = Pick<BudgetEventDependencies, 'fetchPreferences' | 'createAlert'>;

const defaultDependencies: BudgetEventDependencies = {
  fetchPreferences: ensureNotificationPreferences,
  fetchTransactions,
  fetchBudgetMonth,
  createAlert: createIdempotentAlert,
  fetchWarningPercent: loadBudgetWarningPercent,
};

function transactionMonth(item: TransactionWithCategory) {
  return `${item.transaction_date.slice(0, 7)}-01`;
}

function isExpense(item: TransactionWithCategory | null | undefined) {
  return item?.category.type === 'expense';
}

function amountForMonth(item: TransactionWithCategory | null, month: string) {
  return item && isExpense(item) && transactionMonth(item) === month ? item.amount : 0;
}

function amountForCategory(item: TransactionWithCategory | null, month: string, categoryId: number) {
  return item && isExpense(item) && transactionMonth(item) === month && item.category_id === categoryId ? item.amount : 0;
}

async function readWarningPercent(userId: string, dependencies: BudgetEventDependencies) {
  try {
    return (await dependencies.fetchWarningPercent?.(userId)) ?? DEFAULT_BUDGET_WARNING_PERCENT;
  } catch {
    return DEFAULT_BUDGET_WARNING_PERCENT;
  }
}

function budgetAlertInput(input: {
  budgetId: string | null;
  categoryLimitId: number | null;
  categoryName?: string;
  currentUsed: number;
  limit: number;
  month: string;
  scope: 'overall' | 'category';
  sourceId: string | number;
  threshold: 'warning' | 'exceeded';
  warningPercent: number;
}): AlertWriteInput {
  const percentage = Math.round((input.currentUsed / input.limit) * 100);
  const subject = input.scope === 'category' ? `${input.categoryName ?? 'Category'} limit` : 'Monthly budget';
  const exceeded = input.threshold === 'exceeded';
  return {
    type: exceeded ? 'budget_exceeded' : 'budget_warning',
    kind: 'alert',
    title: exceeded ? `${subject} exceeded` : `${subject} is almost reached`,
    message: exceeded
      ? `You have used ${percentage}% of this limit. Review your spending.`
      : `You have used ${percentage}% of this limit. RM ${Math.max(0, input.limit - input.currentUsed).toFixed(2)} remains.`,
    budget_id: input.budgetId,
    category_limit_id: input.categoryLimitId,
    savings_goal_id: null,
    reminder_id: null,
    source_data: { month: input.month, scope: input.scope, categoryName: input.categoryName ?? null },
    dedupe_key: buildBudgetDedupeKey({ scope: input.scope, sourceId: input.sourceId, month: input.month, threshold: input.threshold, limit: input.limit, warningPercent: input.warningPercent }),
    scheduled_for: null,
  };
}

/** Returns the budget alerts this change triggered so the caller can also show them in-app. */
export async function emitBudgetAlertsAfterTransactionChange(
  userId: string,
  previousTransaction: TransactionWithCategory | null,
  currentTransaction: TransactionWithCategory,
  dependencies: BudgetEventDependencies = defaultDependencies,
): Promise<AlertWriteInput[]> {
  const preferences = await dependencies.fetchPreferences(userId);
  if (!preferences.budget_enabled || (!isExpense(previousTransaction) && !isExpense(currentTransaction))) return [];
  const warningPercent = await readWarningPercent(userId, dependencies);

  const months = new Set<string>();
  if (isExpense(previousTransaction)) months.add(transactionMonth(previousTransaction!));
  if (isExpense(currentTransaction)) months.add(transactionMonth(currentTransaction));
  const transactions = await dependencies.fetchTransactions(userId);
  const created: AlertWriteInput[] = [];

  for (const month of months) {
    const budget = await dependencies.fetchBudgetMonth(userId, month);
    const monthTransactions = transactions.filter((item) => isExpense(item) && transactionMonth(item) === month);
    const currentOverall = monthTransactions.reduce((sum, item) => sum + item.amount, 0);
    const previousOverall = currentOverall - amountForMonth(currentTransaction, month) + amountForMonth(previousTransaction, month);

    if (budget.monthlyBudget) {
      const threshold = getCrossedBudgetThreshold(previousOverall, currentOverall, budget.monthlyBudget.limit_amount, warningPercent);
      if (threshold) {
        const alert = budgetAlertInput({ budgetId: budget.monthlyBudget.id, categoryLimitId: null, currentUsed: currentOverall, limit: budget.monthlyBudget.limit_amount, month, scope: 'overall', sourceId: budget.monthlyBudget.id, threshold, warningPercent });
        await dependencies.createAlert(userId, alert);
        created.push(alert);
      }
    }

    const impactedCategories = new Set<number>();
    if (previousTransaction && amountForMonth(previousTransaction, month)) impactedCategories.add(previousTransaction.category_id);
    if (amountForMonth(currentTransaction, month)) impactedCategories.add(currentTransaction.category_id);
    for (const categoryId of impactedCategories) {
      const limit = budget.categoryLimits.find((item) => item.category_id === categoryId);
      if (!limit) continue;
      const currentUsed = monthTransactions.filter((item) => item.category_id === categoryId).reduce((sum, item) => sum + item.amount, 0);
      const previousUsed = currentUsed - amountForCategory(currentTransaction, month, categoryId) + amountForCategory(previousTransaction, month, categoryId);
      const threshold = getCrossedBudgetThreshold(previousUsed, currentUsed, limit.amount, warningPercent);
      if (!threshold) continue;
      const categoryName = budget.categories.find((item) => item.id === categoryId)?.name;
      const alert = budgetAlertInput({ budgetId: budget.monthlyBudget?.id ?? null, categoryLimitId: limit.id, categoryName, currentUsed, limit: limit.amount, month, scope: 'category', sourceId: limit.id, threshold, warningPercent });
      await dependencies.createAlert(userId, alert);
      created.push(alert);
    }
  }
  return created;
}

/**
 * A newly set or changed limit can already be at the warning % or over. No later transaction
 * "crosses" it in that case, so the month is evaluated as it stands when the budget is saved.
 */
export async function emitBudgetAlertsAfterBudgetChange(
  userId: string,
  month: string,
  dependencies: BudgetEventDependencies = defaultDependencies,
): Promise<AlertWriteInput[]> {
  const preferences = await dependencies.fetchPreferences(userId);
  if (!preferences.budget_enabled) return [];
  const warningPercent = await readWarningPercent(userId, dependencies);

  const [transactions, budget] = await Promise.all([dependencies.fetchTransactions(userId), dependencies.fetchBudgetMonth(userId, month)]);
  const monthTransactions = transactions.filter((item) => isExpense(item) && transactionMonth(item) === month);
  const created: AlertWriteInput[] = [];

  if (budget.monthlyBudget) {
    const used = monthTransactions.reduce((sum, item) => sum + item.amount, 0);
    const threshold = getReachedBudgetThreshold(used, budget.monthlyBudget.limit_amount, warningPercent);
    if (threshold) {
      const alert = budgetAlertInput({ budgetId: budget.monthlyBudget.id, categoryLimitId: null, currentUsed: used, limit: budget.monthlyBudget.limit_amount, month, scope: 'overall', sourceId: budget.monthlyBudget.id, threshold, warningPercent });
      await dependencies.createAlert(userId, alert);
      created.push(alert);
    }
  }

  for (const limit of budget.categoryLimits) {
    const used = monthTransactions.filter((item) => item.category_id === limit.category_id).reduce((sum, item) => sum + item.amount, 0);
    const threshold = getReachedBudgetThreshold(used, limit.amount, warningPercent);
    if (!threshold) continue;
    const categoryName = budget.categories.find((item) => item.id === limit.category_id)?.name;
    const alert = budgetAlertInput({ budgetId: budget.monthlyBudget?.id ?? null, categoryLimitId: limit.id, categoryName, currentUsed: used, limit: limit.amount, month, scope: 'category', sourceId: limit.id, threshold, warningPercent });
    await dependencies.createAlert(userId, alert);
    created.push(alert);
  }
  return created;
}

/** Sends the milestones that one saved contribution has crossed. The goal is read again after every
 * wait, right before each alert, so an answer that took long can never announce what is no longer
 * true. Never throws and never writes money. 'changed': the goal has changed since, so nothing more is
 * announced. 'unread': the goal could not be read, 'unsent': an alert could not be saved; the same
 * contribution can then be tried again. */
export async function emitSavingsMilestonesAfterContribution(
  userId: string,
  step: SavingsStep,
  /** The goal as it is right now, or null when this contribution no longer explains its total. */
  readGoal: (userId: string, step: SavingsStep) => Promise<SavingsGoal | null>,
  dependencies: SavingsEventDependencies = defaultDependencies,
): Promise<'done' | 'changed' | 'unread' | 'unsent'> {
  const { before, contribution } = step;
  const milestones = getCrossedSavingsMilestones(before.current_amount, before.current_amount + contribution.amount, before.target_amount);
  if (!milestones.length) return 'done';
  const preferences = await dependencies.fetchPreferences(userId).catch(() => null);
  if (!preferences) return 'unsent';
  if (!preferences.savings_enabled || !preferences.savings_milestones_enabled) return 'done';
  for (const milestone of milestones) {
    const goal = await readGoal(userId, step).catch(() => undefined);
    if (!goal) return goal === null ? 'changed' : 'unread';
    const complete = milestone === 100;
    const isSent = await dependencies.createAlert(userId, {
      type: 'savings_milestone',
      kind: 'insight',
      title: complete ? 'Savings goal completed' : `${milestone}% savings milestone reached`,
      message: complete ? `You reached your ${goal.name} target.` : `Your ${goal.name} goal is now at least ${milestone}% funded.`,
      budget_id: null,
      category_limit_id: null,
      savings_goal_id: goal.id,
      reminder_id: null,
      source_data: { milestone },
      dedupe_key: buildSavingsDedupeKey(goal.id, 'milestone', milestone),
      scheduled_for: null,
    }).then(() => true, () => false);
    if (!isSent) return 'unsent';
  }
  return 'done';
}
