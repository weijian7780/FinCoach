export type LimitStatusLabel =
  | 'Within Limit'
  | 'Approaching Limit'
  | 'Limit Reached'
  | 'Exceeded';

export type LimitStatus = {
  label: LimitStatusLabel;
  tone: 'success' | 'warning' | 'danger';
};

export type CustomCategoryInput = {
  name: string;
  icon: string;
  color: string;
};

export type CustomCategoryErrors = Partial<Record<keyof CustomCategoryInput, string>>;

const MONTH_KEY = /^(\d{4})-(\d{2})-01$/;

function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** True for a month key such as "2026-04-01". Links can carry anything. */
export function isBudgetMonth(value: unknown): value is string {
  return typeof value === 'string' && readMonth(value) !== null;
}

function readMonth(value: string) {
  const match = MONTH_KEY.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) return null;
  return { year, monthIndex };
}

export function monthKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}-01`;
}

export function shiftMonth(value: string, amount: number) {
  const parsed = readMonth(value);
  if (!parsed) throw new Error('Invalid budget month.');
  return monthKey(new Date(parsed.year, parsed.monthIndex + amount, 1, 12));
}

export function formatBudgetMonth(value: string) {
  const parsed = readMonth(value);
  if (!parsed) return value;
  return new Intl.DateTimeFormat('en-MY', {
    month: 'long',
    year: 'numeric',
  }).format(new Date(parsed.year, parsed.monthIndex, 1, 12));
}

// Whole numbers with or without thousands commas, then optional decimals.
const TYPED_LIMIT = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/;

/** Reads a limit as people write it, so "1,500" is 1500. "12,50" is unclear and is refused. */
export function parseBudgetMoney(value: string): number | null {
  const typed = value.trim();
  if (!TYPED_LIMIT.test(typed)) return null;
  const parsed = Number(typed.replace(/,/g, ''));
  if (!Number.isFinite(parsed)) return null;
  return roundMoney(parsed);
}

export function formatBudgetMoney(value: number) {
  return `RM ${roundMoney(value).toLocaleString('en-MY', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function getLimitMetrics(usedAmount: number, limitAmount: number) {
  const used = roundMoney(Math.max(0, usedAmount));
  const limit = roundMoney(Math.max(0, limitAmount));
  const remaining = roundMoney(Math.max(0, limit - used));
  const exceeded = roundMoney(Math.max(0, used - limit));
  const ratio = limit > 0 ? used / limit : 0;

  return {
    usedAmount: used,
    limitAmount: limit,
    remainingAmount: remaining,
    exceededAmount: exceeded,
    ratio,
    progressRatio: Math.min(1, ratio),
    percentage: Math.round(ratio * 100),
  };
}

export function getLimitStatus(usedAmount: number, limitAmount: number): LimitStatus {
  // Whole sen, so exactly 80% is never missed: 80.16 / 100.20 comes out just under 0.8.
  const used = Math.round(Math.max(0, usedAmount) * 100);
  const limit = Math.round(Math.max(0, limitAmount) * 100);

  if (limit > 0 && used > limit) return { label: 'Exceeded', tone: 'danger' };
  if (limit > 0 && used === limit) return { label: 'Limit Reached', tone: 'danger' };
  if (limit > 0 && used * 100 >= limit * 80) {
    return { label: 'Approaching Limit', tone: 'warning' };
  }
  return { label: 'Within Limit', tone: 'success' };
}

/** What is still available, or how far over the limit the spending is. */
export function describeAmountLeft(usedAmount: number, limitAmount: number, word: 'left' | 'remaining') {
  const { exceededAmount, remainingAmount } = getLimitMetrics(usedAmount, limitAmount);
  return exceededAmount > 0
    ? `${formatBudgetMoney(exceededAmount)} over limit`
    : `${formatBudgetMoney(remainingAmount)} ${word}`;
}

const BUDGET_LEFT_GREEN = [46, 158, 91] as const;
const BUDGET_LEFT_YELLOW = [229, 180, 0] as const;
const BUDGET_LEFT_RED = [217, 48, 37] as const;

function mixRgb(from: readonly number[], to: readonly number[], t: number, shade = 1) {
  const channel = (index: number) => Math.round((from[index] + (to[index] - from[index]) * t) * shade).toString(16).padStart(2, '0');
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

/**
 * Colour by budget left: green at 100% left, yellow at 50%, red at 0% (or over), blended in between.
 * `text` is a darker shade of the same colour so the percentage stays readable on white cards.
 */
export function getBudgetLeftColor(usedAmount: number, limitAmount: number) {
  const { limitAmount: limit, usedAmount: used } = getLimitMetrics(usedAmount, limitAmount);
  const left = limit > 0 ? Math.min(1, Math.max(0, 1 - used / limit)) : 0;
  const [from, to, t] = left >= 0.5
    ? [BUDGET_LEFT_YELLOW, BUDGET_LEFT_GREEN, (left - 0.5) / 0.5]
    : [BUDGET_LEFT_RED, BUDGET_LEFT_YELLOW, left / 0.5];
  return { bar: mixRgb(from, to, t), text: mixRgb(from, to, t, 0.72) };
}

export function getUnbudgetedCategorySpending(
  spentByCategory: ReadonlyMap<number, number>,
  limitedCategoryIds: Iterable<number>,
) {
  const limitedIds = new Set(limitedCategoryIds);

  return Array.from(spentByCategory.entries())
    .filter(([categoryId, amount]) => !limitedIds.has(categoryId) && amount > 0)
    .map(([categoryId, amount]) => ({
      categoryId,
      amount: roundMoney(amount),
    }))
    .sort((left, right) => right.amount - left.amount);
}

export function validateMonthlyBudget(value: string, allocatedTotal: number) {
  const amount = parseBudgetMoney(value);
  if (amount == null || amount <= 0) return 'Enter an overall budget greater than RM 0.';
  const allocated = roundMoney(Math.max(0, allocatedTotal));
  if (amount < allocated) {
    return `Overall budget cannot be lower than the ${formatBudgetMoney(allocated)} already allocated.`;
  }
  return null;
}

export function validateCategoryAllocation(
  value: string,
  context: { overallLimit: number; otherAllocated: number },
) {
  const amount = parseBudgetMoney(value);
  if (amount == null || amount <= 0) return 'Enter a category limit greater than RM 0.';
  const available = roundMoney(Math.max(0, context.overallLimit - context.otherAllocated));
  if (amount > available) {
    return `Only ${formatBudgetMoney(available)} remains available for this category.`;
  }
  return null;
}

export type BudgetDraft = {
  overall: string;
  categoryIds: number[];
  amounts: Record<number, string>;
};

export type SavedBudget = {
  overall: number | null;
  limits: ReadonlyMap<number, number>;
};

/** Every problem in the budget form, by field: `overall` or `category-<id>`. */
export function findBudgetErrors(draft: BudgetDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  const amountOf = (id: number) => parseBudgetMoney(draft.amounts[id] ?? '') ?? 0;
  const allocated = roundMoney(draft.categoryIds.reduce((sum, id) => sum + amountOf(id), 0));
  const overallError = validateMonthlyBudget(draft.overall, allocated);
  if (overallError) errors.overall = overallError;

  for (const id of draft.categoryIds) {
    const error = validateCategoryAllocation(draft.amounts[id] ?? '', {
      overallLimit: parseBudgetMoney(draft.overall) ?? 0,
      otherAllocated: allocated - amountOf(id),
    });
    if (error) errors[`category-${id}`] = error;
  }
  return errors;
}

export function sameSavedBudget(left: SavedBudget, right: SavedBudget) {
  return left.overall === right.overall
    && left.limits.size === right.limits.size
    && [...left.limits].every(([id, amount]) => right.limits.get(id) === amount);
}

/**
 * Saving replaces the whole month, so the user has to see whatever else changed since the form was
 * opened. A field they left alone takes the new value. A field changed on both sides keeps their
 * amount, with a note about the other one. An emptied amount is not a removal, so its row stays.
 * Null means there is nothing they have not seen.
 */
export function reviewBudgetChanges(
  opened: SavedBudget,
  latest: SavedBudget,
  draft: BudgetDraft,
): { draft: BudgetDraft; notes: Record<string, string> } | null {
  if (opened.overall !== null && latest.overall === null) {
    return { draft, notes: { overall: 'This budget is no longer saved. Save again to create it.' } };
  }
  const notes: Record<string, string> = {};
  const savedAs = (amount: number) => `Changed to ${formatBudgetMoney(amount)} somewhere else. Save again to use your amount.`;
  let changed = false;

  let overall = draft.overall;
  const typedOverall = parseBudgetMoney(draft.overall);
  if (latest.overall !== null && latest.overall !== opened.overall && latest.overall !== typedOverall) {
    changed = true;
    if (typedOverall === null || typedOverall === opened.overall) overall = String(latest.overall);
    else notes.overall = savedAs(latest.overall);
  }

  const amounts = { ...draft.amounts };
  const categoryIds: number[] = [];
  for (const id of new Set([...draft.categoryIds, ...opened.limits.keys(), ...latest.limits.keys()])) {
    const before = opened.limits.get(id) ?? null;
    const now = latest.limits.get(id) ?? null;
    const inForm = draft.categoryIds.includes(id);
    const mine = inForm ? parseBudgetMoney(draft.amounts[id] ?? '') : null;
    if (now === before || now === mine) {
      if (inForm) categoryIds.push(id);
      continue;
    }
    changed = true;
    if (mine === null || mine === before) {
      // Left alone, emptied or removed here. A limit that was removed elsewhere goes; a changed one is shown.
      if (now === null) continue;
      amounts[id] = String(now);
    } else {
      notes[`category-${id}`] = now === null ? 'Removed somewhere else. Save again to keep it.' : savedAs(now);
    }
    categoryIds.push(id);
  }
  return changed ? { draft: { overall, categoryIds, amounts }, notes } : null;
}

export function validateCustomCategory(
  input: CustomCategoryInput,
  existingNames: string[],
): CustomCategoryErrors {
  const errors: CustomCategoryErrors = {};
  const name = input.name.trim();
  const duplicate = existingNames.find(
    (existing) => existing.trim().toLocaleLowerCase('en') === name.toLocaleLowerCase('en'),
  );

  if (!name) errors.name = 'Enter a category name.';
  else if (name.length > 50) errors.name = 'Category name must be 50 characters or fewer.';
  else if (duplicate) errors.name = `A category named ${duplicate.trim()} already exists.`;

  if (!input.icon) errors.icon = 'Choose an icon.';
  if (!input.color) errors.color = 'Choose a colour.';
  return errors;
}
