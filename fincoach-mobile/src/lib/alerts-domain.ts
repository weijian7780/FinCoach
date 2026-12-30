import { parseAmount } from './savings-domain';
import type {
  AlertFilter,
  AlertRecord,
  BillReminder,
  ReminderRecurrence,
} from './types';

export type BudgetThreshold = 'warning' | 'exceeded';

export type BillReminderValidationInput = {
  title: string;
  amount: string;
  dueAt: string;
  leadDays: number;
  recurrence: ReminderRecurrence;
};

export type BillReminderValidationErrors = Partial<
  Record<'title' | 'amount' | 'dueAt' | 'leadDays' | 'recurrence', string>
>;

export type UpcomingReminderGroups = {
  nextUp: BillReminder[];
  thisWeek: BillReminder[];
  later: BillReminder[];
  /** Switched off by the user. */
  paused: BillReminder[];
  /** One-time reminders that were sent. That does not say whether the bill was paid. */
  finished: BillReminder[];
};

const DAY_MS = 24 * 60 * 60 * 1000;
const MILESTONES = [25, 50, 75, 100] as const;

export function normalizeReminderTime(value: string): string | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/.exec(value.trim());
  return match ? `${match[1]}:${match[2]}` : null;
}

const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

export function formatNotificationTime(value: string): string {
  const normalized = normalizeReminderTime(value);
  if (!normalized) return 'Time unavailable';

  const [hour, minute] = normalized.split(':').map(Number);
  const period = hour >= 12 ? 'PM' : 'AM';
  const displayHour = hour % 12 || 12;
  return `${displayHour}:${String(minute).padStart(2, '0')} ${period}`;
}

export function formatSpendingSchedule(
  frequency: 'daily' | 'weekly',
  weekday: number | null,
  reminderTime: string,
): string {
  const time = formatNotificationTime(reminderTime);
  if (frequency === 'daily') return `Daily · ${time}`;

  const day = weekday === null ? 'Monday' : WEEKDAY_NAMES[weekday];
  return `Weekly · ${day ?? 'Monday'} · ${time}`;
}

export function formatLeadDays(value: number): string {
  if (value === 0) return 'On the day';
  return `${value} day${value === 1 ? '' : 's'}`;
}

function toCents(value: number): number {
  return Math.round(value * 100);
}

/** Choices the user can pick for the budget warning. 80 keeps the original behaviour. */
export const BUDGET_WARNING_PERCENT_OPTIONS = [50, 60, 70, 80, 90] as const;
export const DEFAULT_BUDGET_WARNING_PERCENT = 80;

export function normalizeBudgetWarningPercent(value: number | null | undefined): number {
  return BUDGET_WARNING_PERCENT_OPTIONS.includes(value as (typeof BUDGET_WARNING_PERCENT_OPTIONS)[number])
    ? (value as number)
    : DEFAULT_BUDGET_WARNING_PERCENT;
}

function warningCents(limitCents: number, warningPercent: number): number {
  return Math.round((limitCents * normalizeBudgetWarningPercent(warningPercent)) / 100);
}

export function getCrossedBudgetThreshold(
  previousUsed: number,
  currentUsed: number,
  limit: number,
  warningPercent: number = DEFAULT_BUDGET_WARNING_PERCENT,
): BudgetThreshold | null {
  const previous = toCents(previousUsed);
  const current = toCents(currentUsed);
  const limitCents = toCents(limit);

  if (limitCents <= 0 || current <= previous) return null;
  if (previous < limitCents && current >= limitCents) return 'exceeded';

  const warningAt = warningCents(limitCents, warningPercent);
  if (previous < warningAt && current >= warningAt && current < limitCents) return 'warning';
  return null;
}

/** The highest threshold already reached, for a limit that was just set or changed. */
export function getReachedBudgetThreshold(
  used: number,
  limit: number,
  warningPercent: number = DEFAULT_BUDGET_WARNING_PERCENT,
): BudgetThreshold | null {
  const usedCents = toCents(used);
  const limitCents = toCents(limit);
  if (limitCents <= 0) return null;
  if (usedCents >= limitCents) return 'exceeded';
  if (usedCents >= warningCents(limitCents, warningPercent)) return 'warning';
  return null;
}

/** One in-app dialog for every budget alert a single save produced. */
export function summarizeBudgetAlerts(
  alerts: { type: string; title: string; message: string }[],
): { title: string; message: string } | null {
  if (!alerts.length) return null;
  if (alerts.length === 1) return { title: alerts[0].title, message: alerts[0].message };
  const exceeded = alerts.some((alert) => alert.type === 'budget_exceeded');
  return {
    title: exceeded ? 'Budget limits exceeded' : 'Budget limits almost reached',
    message: alerts.map((alert) => `${alert.title}. ${alert.message}`).join('\n\n'),
  };
}

export function getCrossedSavingsMilestones(
  previousAmount: number,
  currentAmount: number,
  targetAmount: number,
): number[] {
  const previous = toCents(previousAmount);
  const current = toCents(currentAmount);
  const target = toCents(targetAmount);
  if (target <= 0 || current <= previous) return [];

  // Compared in whole numbers: a rounded threshold would count RM 25.00 of RM 100.01 as 25%.
  return MILESTONES.filter((milestone) => previous * 100 < target * milestone && target * milestone <= current * 100);
}

export function buildBudgetDedupeKey(input: {
  scope: 'overall' | 'category';
  sourceId: string | number;
  month: string;
  threshold: BudgetThreshold;
  limit: number;
  warningPercent?: number;
}): string {
  // The limit is part of the identity: changing a budget re-arms its alerts for that month.
  const base = `budget:${input.scope}:${input.sourceId}:${input.month}:${input.threshold}:${toCents(input.limit)}`;
  // A non-default warning % is too, so picking a new % can warn again. 80% keeps the old key.
  const percent = normalizeBudgetWarningPercent(input.warningPercent);
  return input.threshold === 'warning' && percent !== DEFAULT_BUDGET_WARNING_PERCENT ? `${base}:p${percent}` : base;
}

export function buildSavingsDedupeKey(
  goalId: string,
  event: 'milestone' | 'deadline',
  value: string | number,
): string {
  return `savings:${goalId}:${event}:${value}`;
}

export function buildSpendingPeriodKey(
  frequency: 'daily' | 'weekly',
  periodStart: string,
): string {
  return `spending:${frequency}:${periodStart}`;
}

export function buildBillDedupeKey(reminderId: string, scheduledFor: string): string {
  return `bill:${reminderId}:${scheduledFor}`;
}

function daysInUtcMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

export function advanceRecurringDate(
  dueAt: string,
  recurrence: ReminderRecurrence,
  anchorDay?: number,
): string | null {
  if (recurrence === 'none') return null;

  const current = new Date(dueAt);
  if (Number.isNaN(current.getTime())) return null;

  if (recurrence === 'weekly') {
    return new Date(current.getTime() + 7 * DAY_MS).toISOString();
  }

  const targetYear = current.getUTCFullYear() + (recurrence === 'yearly' ? 1 : 0);
  const targetMonth = current.getUTCMonth() + (recurrence === 'monthly' ? 1 : 0);
  const normalizedYear = targetYear + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const day = Math.min(
    anchorDay ?? current.getUTCDate(),
    daysInUtcMonth(normalizedYear, normalizedMonth),
  );

  return new Date(
    Date.UTC(
      normalizedYear,
      normalizedMonth,
      day,
      current.getUTCHours(),
      current.getUTCMinutes(),
      current.getUTCSeconds(),
      current.getUTCMilliseconds(),
    ),
  ).toISOString();
}

export function calculateNextBillTrigger(dueAt: string, leadDays: number): string | null {
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime()) || !Number.isInteger(leadDays) || leadDays < 0) return null;
  return new Date(due.getTime() - leadDays * DAY_MS).toISOString();
}

function timeZoneOffsetMilliseconds(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const representedAsUtc = Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day),
    Number(values.hour),
    Number(values.minute),
    Number(values.second),
  );
  return representedAsUtc - date.getTime();
}

function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date | null {
  try {
    const localAsUtc = Date.UTC(year, month - 1, day, hour, minute);
    let result = localAsUtc;
    for (let index = 0; index < 2; index += 1) {
      result = localAsUtc - timeZoneOffsetMilliseconds(new Date(result), timeZone);
    }
    return new Date(result);
  } catch {
    return null;
  }
}

export function calculateSavingsReminderAt(
  deadline: string,
  leadDays: number,
  reminderTime: string,
  timeZone: string,
): string | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(deadline);
  const timeMatch = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(reminderTime);
  if (!dateMatch || !timeMatch || !Number.isInteger(leadDays) || leadDays < 0) return null;

  const localDate = new Date(
    Date.UTC(Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3])),
  );
  localDate.setUTCDate(localDate.getUTCDate() - leadDays);
  const utc = zonedDateTimeToUtc(
    localDate.getUTCFullYear(),
    localDate.getUTCMonth() + 1,
    localDate.getUTCDate(),
    Number(timeMatch[1]),
    Number(timeMatch[2]),
    timeZone,
  );
  return utc?.toISOString() ?? null;
}

// Reminders are entered, listed and sent in Malaysia time, whatever zone the phone is set to.
const REMINDER_TIME_ZONE = 'Asia/Kuala_Lumpur';

/** The due date and time as the reminder form shows them. */
export function reminderDueParts(dueAt: string): { date: string; time: string } {
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime())) return { date: '', time: '09:00' };
  const local = new Date(due.getTime() + timeZoneOffsetMilliseconds(due, REMINDER_TIME_ZONE)).toISOString();
  return { date: local.slice(0, 10), time: local.slice(11, 16) };
}

/** The moment of a date and time from the reminder form, or '' when one of them is missing. */
export function reminderDueAt(date: string, time: string): string {
  return calculateSavingsReminderAt(date, 0, time, REMINDER_TIME_ZONE) ?? '';
}

/** A one-time reminder whose notification moment was handled already. It is never sent twice. */
export function isAlreadySent(
  reminder: Pick<BillReminder, 'recurrence' | 'due_at' | 'lead_days' | 'last_triggered_at'>,
): boolean {
  const trigger = calculateNextBillTrigger(reminder.due_at, reminder.lead_days);
  return reminder.recurrence === 'none' && reminder.last_triggered_at !== null && trigger !== null
    && Date.parse(trigger) === Date.parse(reminder.last_triggered_at);
}

/** Why a reminder cannot simply be turned on: it was due already, or only its early notice is too
 * late. The server would then send it at once, or a whole row of old ones. */
export type TimingProblem = 'due passed' | 'notice passed';

export function timingProblem(
  reminder: Pick<BillReminder, 'due_at' | 'lead_days'>,
  now = Date.now(),
): TimingProblem | null {
  if (!(Date.parse(reminder.due_at) > now)) return 'due passed';
  const trigger = calculateNextBillTrigger(reminder.due_at, reminder.lead_days);
  return trigger && Date.parse(trigger) > now ? null : 'notice passed';
}

export function validateBillReminderInput(
  input: BillReminderValidationInput,
  now = new Date().toISOString(),
): BillReminderValidationErrors {
  const errors: BillReminderValidationErrors = {};
  const title = input.title.trim();
  if (!title) errors.title = 'Enter a reminder title.';
  else if (title.length > 100) errors.title = 'Reminder title must be 100 characters or fewer.';

  const amount = input.amount.trim();
  if (amount && (parseAmount(amount) ?? 0) <= 0) {
    errors.amount = 'Enter a valid amount greater than RM 0.';
  }

  const due = new Date(input.dueAt);
  const reference = new Date(now);
  if (Number.isNaN(due.getTime())) {
    errors.dueAt = 'Choose a valid future due date and time.';
  } else if (Number.isNaN(reference.getTime()) || due.getTime() <= reference.getTime()) {
    errors.dueAt = 'Choose a future due date and time.';
  }

  if (!Number.isInteger(input.leadDays) || input.leadDays < 0 || input.leadDays > 365) {
    errors.leadDays = 'Lead time must be between 0 and 365 days.';
  }

  if (!['none', 'weekly', 'monthly', 'yearly'].includes(input.recurrence)) {
    errors.recurrence = 'Choose a valid recurrence.';
  }
  return errors;
}

function zonedDateKey(value: string | Date, timeZone: string): string {
  const date = typeof value === 'string' ? new Date(value) : value;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function dateKeyDifference(left: string, right: string): number {
  const [leftYear, leftMonth, leftDay] = left.split('-').map(Number);
  const [rightYear, rightMonth, rightDay] = right.split('-').map(Number);
  return Math.round(
    (Date.UTC(leftYear, leftMonth - 1, leftDay) - Date.UTC(rightYear, rightMonth - 1, rightDay)) /
      DAY_MS,
  );
}

/**
 * Keeps dates people scan most often human-readable. The calendar day is
 * calculated in the user's notification timezone, rather than the server UTC
 * date, so a Malaysia evening reminder is never labelled as the wrong day.
 */
export function formatReminderDue(
  dueAt: string,
  now = new Date().toISOString(),
  timeZone = 'Asia/Kuala_Lumpur',
): string {
  const due = new Date(dueAt);
  const reference = new Date(now);
  if (Number.isNaN(due.getTime()) || Number.isNaN(reference.getTime())) return 'Date unavailable';

  const difference = dateKeyDifference(zonedDateKey(due, timeZone), zonedDateKey(reference, timeZone));
  const dateLabel = difference === 0
    ? 'Today'
    : difference === 1
      ? 'Tomorrow'
      : new Intl.DateTimeFormat('en-MY', {
        timeZone,
        day: 'numeric',
        month: 'short',
        ...(zonedDateKey(due, timeZone).slice(0, 4) === zonedDateKey(reference, timeZone).slice(0, 4) ? {} : { year: 'numeric' }),
      }).format(due);
  const timeLabel = new Intl.DateTimeFormat('en-MY', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(due).toUpperCase();
  return `${dateLabel} · ${timeLabel}`;
}

/** Groups a chronological reminder list into the sections used by the UI. */
export function groupUpcomingReminders(
  reminders: BillReminder[],
  now = new Date().toISOString(),
  timeZone = 'Asia/Kuala_Lumpur',
): UpcomingReminderGroups {
  const referenceKey = zonedDateKey(now, timeZone);
  const groups: UpcomingReminderGroups = { nextUp: [], thisWeek: [], later: [], paused: [], finished: [] };

  for (const reminder of reminders) {
    if (!reminder.enabled) {
      groups[isAlreadySent(reminder) ? 'finished' : 'paused'].push(reminder);
      continue;
    }
    const due = new Date(reminder.due_at);
    if (Number.isNaN(due.getTime())) {
      groups.later.push(reminder);
      continue;
    }
    const daysAway = dateKeyDifference(zonedDateKey(due, timeZone), referenceKey);
    if (daysAway <= 1) groups.nextUp.push(reminder);
    else if (daysAway <= 7) groups.thisWeek.push(reminder);
    else groups.later.push(reminder);
  }
  return groups;
}

function previousDateKey(dateKey: string): string {
  const [year, month, day] = dateKey.split('-').map(Number);
  const previous = new Date(Date.UTC(year, month - 1, day - 1));
  return [
    previous.getUTCFullYear(),
    String(previous.getUTCMonth() + 1).padStart(2, '0'),
    String(previous.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

export function groupAlertsByDate(
  alerts: AlertRecord[],
  now = new Date().toISOString(),
  timeZone = 'Asia/Kuala_Lumpur',
): { today: AlertRecord[]; yesterday: AlertRecord[]; earlier: AlertRecord[] } {
  const todayKey = zonedDateKey(now, timeZone);
  const yesterdayKey = previousDateKey(todayKey);
  const groups = { today: [] as AlertRecord[], yesterday: [] as AlertRecord[], earlier: [] as AlertRecord[] };

  for (const item of alerts) {
    const key = zonedDateKey(item.created_at, timeZone);
    if (key === todayKey) groups.today.push(item);
    else if (key === yesterdayKey) groups.yesterday.push(item);
    else groups.earlier.push(item);
  }
  return groups;
}

export function filterAlerts(alerts: AlertRecord[], filter: AlertFilter): AlertRecord[] {
  if (filter === 'all') return alerts;
  const kind = filter === 'insights' ? 'insight' : 'alert';
  return alerts.filter((item) => item.kind === kind);
}

export function routeForAlert(item: AlertRecord): string {
  if (item.type === 'budget_warning' || item.type === 'budget_exceeded') {
    const month = item.source_data.month;
    return item.budget_id && typeof month === 'string'
      ? `/budget?month=${encodeURIComponent(month)}`
      : '/alerts';
  }
  if (
    (item.type === 'savings_deadline' || item.type === 'savings_milestone') &&
    item.savings_goal_id
  ) {
    return `/savings/${item.savings_goal_id}`;
  }
  if (item.type === 'bill_reminder' && item.reminder_id) {
    return `/alerts/reminders/manage?id=${item.reminder_id}`;
  }
  if (item.type === 'spending_reminder') return '/transactions/manage';
  return '/alerts';
}
