import { malaysiaToday } from './transaction-date';
import type { SavingsContribution, SavingsGoal, SavingsGoalWriteInput } from './types';

export type GoalInput = {
  name: string;
  targetAmount: string;
  deadline: string;
};

export type ContributionInput = {
  amount: string;
  contributedOn: string;
  note: string;
};

export type FieldErrors<T> = Partial<Record<keyof T, string>>;

export type GoalStatus = {
  label: 'Goal reached!' | 'Almost there!' | 'On Track' | 'Needs Attention';
  color: string;
};

const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Whole sen, so that comparing two amounts never depends on a rounding. */
export function toSen(value: number) {
  return Math.round(value * 100);
}

function parseIsoDate(value: string) {
  if (!ISO_DATE.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const timestamp = Date.UTC(year, month - 1, day);
  const parsed = new Date(timestamp);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }
  return timestamp;
}

function daysBetween(from: string, to: string) {
  const fromTime = parseIsoDate(from);
  const toTime = parseIsoDate(to);
  if (fromTime == null || toTime == null) return null;
  return Math.round((toTime - fromTime) / DAY_MS);
}

export function isoDateToLocalDate(value: string) {
  if (parseIsoDate(value) == null) return null;
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year, month - 1, day, 12);
}

export function formatGoalDate(value: string | null) {
  if (!value) return 'No deadline';
  const timestamp = parseIsoDate(value);
  if (timestamp == null) return value;
  return new Intl.DateTimeFormat('en-MY', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(timestamp));
}

/** A moment on the server or the phone, as a clock in Malaysia shows it. */
export function formatMoment(value: string | number) {
  return new Intl.DateTimeFormat('en-MY', {
    day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kuala_Lumpur',
  }).format(new Date(value));
}

export function describeContribution({ amount, contributed_on, note }: Pick<SavingsContribution, 'amount' | 'contributed_on' | 'note'>) {
  return [formatMoney(amount), formatGoalDate(contributed_on), note].filter(Boolean).join(' · ');
}

export function parseMoney(value: string): number | null {
  const normalized = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) return null;
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  return roundMoney(parsed);
}

// Whole numbers with or without thousands commas, then at most two decimals.
const TYPED_AMOUNT = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/;
// The largest amount the database can store.
const MAX_AMOUNT = 9_999_999_999.99;

/** Keeps what the user typed. Only a pasted "RM" goes, as the box already shows it. */
export function amountText(value: string) {
  return value.replace(/^\s*RM\s*/i, '');
}

/** Reads an amount exactly as the user typed it, so "1,234.50" is 1234.5. Anything
 * unclear ("12,50", "-12.50", "12.345") is null: it is refused, never guessed. */
export function parseAmount(value: string): number | null {
  const typed = value.trim();
  if (!TYPED_AMOUNT.test(typed)) return null;
  const amount = Number(typed.replace(/,/g, ''));
  return amount <= MAX_AMOUNT ? amount : null;
}

// Whole numbers with or without thousands commas, then at most two decimals.
const ALLOWANCE = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{0,2})?$/;

/** Reads a monthly allowance as people write it, so "1,500" is 1500. An empty
 * allowance is null; undefined means it could not be read and must not be saved. */
export function parseAllowance(value: string): number | null | undefined {
  const typed = value.trim();
  if (!typed) return null;
  if (!ALLOWANCE.test(typed)) return undefined;
  const amount = Number(typed.replace(/,/g, ''));
  return amount <= MAX_AMOUNT ? amount : undefined;
}

export function formatMoney(value: number) {
  return `RM ${roundMoney(value).toLocaleString('en-MY', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function todayIsoDate(now = new Date()) {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function validateGoalInput(
  input: GoalInput,
  /** `savedDeadline` is the one the goal has already. Keeping it is fine, also after it has passed. */
  context: { today: string; currentAmount: number; savedDeadline?: string | null },
): FieldErrors<GoalInput> {
  const errors: FieldErrors<GoalInput> = {};
  const name = input.name.trim();
  const target = parseAmount(input.targetAmount);

  if (!name) {
    errors.name = 'Enter a goal purpose.';
  } else if (name.length > 100) {
    errors.name = 'Goal purpose must be 100 characters or fewer.';
  }

  if (target == null || target <= 0) {
    errors.targetAmount = 'Enter a target amount greater than RM 0.';
  } else if (target < roundMoney(context.currentAmount)) {
    errors.targetAmount = `Target cannot be lower than the ${formatMoney(context.currentAmount)} already saved.`;
  }

  if (input.deadline && parseIsoDate(input.deadline) == null) {
    errors.deadline = 'Choose a valid deadline.';
  } else if (input.deadline && input.deadline < context.today && input.deadline !== context.savedDeadline) {
    errors.deadline = 'Choose today or a future date.';
  }

  return errors;
}

export function validateContributionInput(
  input: ContributionInput,
  context: { today: string; remainingAmount: number },
): FieldErrors<ContributionInput> {
  const errors: FieldErrors<ContributionInput> = {};
  const amount = parseAmount(input.amount);
  const remaining = roundMoney(Math.max(0, context.remainingAmount));

  if (amount == null || amount <= 0) {
    errors.amount = 'Enter a contribution greater than RM 0.';
  } else if (amount > remaining) {
    errors.amount = `Contribution cannot exceed the ${formatMoney(remaining)} remaining.`;
  }

  if (!input.contributedOn) {
    errors.contributedOn = 'Choose a contribution date.';
  } else if (parseIsoDate(input.contributedOn) == null) {
    errors.contributedOn = 'Choose a valid contribution date.';
  } else if (input.contributedOn > context.today) {
    errors.contributedOn = 'Contribution date cannot be in the future.';
  }

  if (input.note.trim().length > 200) {
    errors.note = 'Note must be 200 characters or fewer.';
  }

  return errors;
}

/** Only a goal that is really reached says 100%. */
export function progressLabel(ratio: number) {
  if (ratio >= 1) return '100%';
  const percentage = Math.round(ratio * 100);
  return percentage >= 100 ? '<100%' : `${percentage}%`;
}

export function getSavingsMetrics(currentAmount: number, targetAmount: number) {
  const current = roundMoney(Math.max(0, currentAmount));
  const target = roundMoney(Math.max(0, targetAmount));
  const remainingAmount = roundMoney(Math.max(0, target - current));
  const ratio = target > 0 ? Math.min(1, current / target) : 0;

  return {
    currentAmount: current,
    targetAmount: target,
    remainingAmount,
    ratio,
    percentLabel: progressLabel(ratio),
  };
}

export function getGoalStatus(
  goal: {
    currentAmount: number;
    targetAmount: number;
    createdAt: string;
    deadline: string | null;
  },
  today: string,
): GoalStatus {
  const metrics = getSavingsMetrics(goal.currentAmount, goal.targetAmount);

  if (metrics.targetAmount > 0 && metrics.currentAmount >= metrics.targetAmount) {
    return { label: 'Goal reached!', color: '#06a96b' };
  }

  if (goal.deadline && goal.deadline < today) {
    return { label: 'Needs Attention', color: '#b07400' };
  }

  if (metrics.ratio >= 0.8) {
    return { label: 'Almost there!', color: '#06a96b' };
  }

  if (goal.deadline) {
    const createdAt = new Date(goal.createdAt);
    const createdDate = Number.isNaN(createdAt.getTime()) ? goal.createdAt.slice(0, 10) : malaysiaToday(createdAt);
    const totalDays = daysBetween(createdDate, goal.deadline);
    const elapsedDays = daysBetween(createdDate, today);
    if (totalDays != null && elapsedDays != null) {
      const expectedProgress = Math.min(1, Math.max(0, elapsedDays) / Math.max(1, totalDays));
      if (metrics.ratio >= Math.max(0, expectedProgress - 0.1)) {
        return { label: 'On Track', color: '#4648d4' };
      }
    }
  } else if (metrics.ratio >= 0.4) {
    return { label: 'On Track', color: '#4648d4' };
  }

  return { label: 'Needs Attention', color: '#b07400' };
}

export function getSavingsSuggestion(
  goal: { currentAmount: number; targetAmount: number; deadline: string | null },
  today: string,
) {
  const metrics = getSavingsMetrics(goal.currentAmount, goal.targetAmount);

  if (metrics.targetAmount > 0 && metrics.currentAmount >= metrics.targetAmount) {
    return 'Goal reached. Keep these savings set aside for their intended purpose.';
  }

  if (!goal.deadline) {
    return `${formatMoney(metrics.remainingAmount)} remains. Set a deadline to calculate a weekly saving amount.`;
  }

  const daysRemaining = daysBetween(today, goal.deadline);
  if (daysRemaining == null) {
    return `${formatMoney(metrics.remainingAmount)} remains. Choose a valid deadline to calculate a saving plan.`;
  }
  if (daysRemaining < 0) {
    return `${formatMoney(metrics.remainingAmount)} remains and the deadline has passed. Choose a new deadline or revise your contribution plan.`;
  }
  if (daysRemaining === 0) {
    return `${formatMoney(metrics.remainingAmount)} remains to reach this goal today.`;
  }

  // Whole sen, rounded up, so that the payments always reach the target. The last one is what is left.
  const remaining = toSen(metrics.remainingAmount);
  const weekly = Math.ceil(remaining / Math.max(1, Math.ceil(daysRemaining / 7)));
  const payments = Math.ceil(remaining / weekly);
  const last = remaining - weekly * (payments - 1);
  const deadline = formatGoalDate(goal.deadline);
  if (payments === 1) return `Save ${formatMoney(last / 100)} by ${deadline} to reach this goal.`;
  if (last === weekly) return `Save about ${formatMoney(weekly / 100)} per week to reach this goal by ${deadline}.`;
  return `Save about ${formatMoney(weekly / 100)} per week, with ${formatMoney(last / 100)} as the last payment, to reach this goal by ${deadline}.`;
}

// ---- Two versions of one goal ----

export type GoalField = keyof SavingsGoalWriteInput;

/** What has to be written to turn `goal` into `input`. Only these three can be edited. The `asked`
 * ones are always written: an earlier save of them was not confirmed, so it may have changed them. */
export function changedGoalFields(goal: SavingsGoalWriteInput, input: SavingsGoalWriteInput, asked: GoalField[] = []): Partial<SavingsGoalWriteInput> {
  const name = input.name.trim();
  const deadline = input.deadline || null;
  return {
    ...((asked.includes('name') || name !== goal.name.trim()) && { name }),
    ...((asked.includes('target_amount') || toSen(input.target_amount) !== toSen(goal.target_amount)) && { target_amount: input.target_amount }),
    ...((asked.includes('deadline') || deadline !== goal.deadline) && { deadline }),
  };
}

/** True when the goal already says all of this. */
export const holdsChanges = (goal: SavingsGoalWriteInput, changes: Partial<SavingsGoalWriteInput>) =>
  Object.keys(changedGoalFields(goal, { ...goal, ...changes })).length === 0;

export function describeGoalFields({ deadline, name, target_amount }: Partial<SavingsGoalWriteInput>) {
  return [
    name !== undefined && `Purpose: ${name}`,
    target_amount !== undefined && `Target: ${formatMoney(target_amount)}`,
    deadline !== undefined && `Deadline: ${deadline ? formatGoalDate(deadline) : 'none'}`,
  ].filter((part) => part !== false);
}

export const CHANGE_SAVED = 'Your change was saved.';

/** What the user still wants, after these edits can no longer arrive. They are in the order the user
 * asked for them, and only the last one counts, so an earlier one that won is never called saved.
 * Null when the goal says what they want. */
export function lostChanges(goal: SavingsGoalWriteInput, edits: Partial<SavingsGoalWriteInput>[]) {
  const wanted = edits.at(-1);
  if (!wanted) return null;
  const remaining = changedGoalFields(goal, { ...goal, ...wanted });
  return Object.keys(remaining).length ? remaining : null;
}

/** What the goal says now about the things the user wanted to change. */
export function describeSavedValues(goal: SavingsGoalWriteInput, wanted: Partial<SavingsGoalWriteInput>) {
  const now = Object.fromEntries(Object.keys(wanted).map((field) => [field, goal[field as GoalField]]));
  return `The goal says now: ${describeGoalFields(now).join('. ')}. It was changed first, or changed again since.`;
}

/** What a newer version of the goal says differently, in words. */
export function describeGoalChanges(seen: SavingsGoal | null, latest: SavingsGoal) {
  const parts = describeGoalFields(seen ? changedGoalFields(seen, latest) : latest);
  if (seen && toSen(seen.current_amount) !== toSen(latest.current_amount)) parts.push(`Saved: ${formatMoney(latest.current_amount)}`);
  return parts.length ? `${parts.join('. ')}.` : 'Its contribution history was changed.';
}

/** One read of a goal together with its complete history. */
export type GoalDetail = {
  goal: SavingsGoal;
  contributions: SavingsContribution[];
  /** The goal did not change while its history was read, and the history adds up to its total. */
  isConsistent: boolean;
};

/** One saved contribution, and the goal as it was right before it. */
export type SavingsStep = { before: SavingsGoal; contribution: SavingsContribution };

/** True when this contribution alone explains the goal's new total. Otherwise nobody can tell which
 * payment crossed a milestone. */
export function confirmedStep({ before, contribution }: SavingsStep, { contributions, goal, isConsistent }: GoalDetail) {
  return isConsistent
    && contributions.some((row) => row.id === contribution.id)
    && toSen(goal.target_amount) === toSen(before.target_amount)
    && toSen(goal.current_amount) - toSen(before.current_amount) === toSen(contribution.amount);
}
