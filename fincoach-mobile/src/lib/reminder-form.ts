import {
  calculateNextBillTrigger, formatLeadDays, formatReminderDue, isAlreadySent, reminderDueAt, reminderDueParts, timingProblem,
  validateBillReminderInput, type BillReminderValidationErrors,
} from './alerts-domain';
import { changedFields, isSchedule, type ReminderAnswer } from './reminder-changes';
import { parseAmount } from './savings-domain';
import type { BillReminder, BillReminderWriteInput, NotificationPreferences, ReminderRecurrence } from './types';

/** The answers on the reminder form, as the user sees them. */
export type ReminderDraft = {
  title: string;
  amount: string;
  date: string;
  time: string;
  leadDays: number;
  recurrence: ReminderRecurrence;
  enabled: boolean;
};
type DraftField = keyof ReminderDraft;

export type ReminderForm = {
  /** The saved reminder the answers started from, or null for a new one. */
  seen: BillReminder | null;
  draft: ReminderDraft;
  /** A save of this form was not answered, so the saved reminder may already have its answers. */
  unsettled?: boolean;
};

const PLANNING: DraftField[] = ['date', 'time', 'leadDays', 'recurrence', 'enabled'];
const REPEATS: Record<ReminderRecurrence, string> = { none: 'Once', weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly' };

function draftOf(reminder: BillReminder): ReminderDraft {
  return {
    title: reminder.title,
    amount: reminder.amount == null ? '' : String(reminder.amount),
    ...reminderDueParts(reminder.due_at),
    leadDays: reminder.lead_days,
    recurrence: reminder.recurrence,
    enabled: reminder.enabled,
  };
}

const edited = (from: ReminderDraft, to: ReminderDraft) =>
  (Object.keys(from) as DraftField[]).filter((field) => from[field] !== to[field]);

export function newForm(preferences: Pick<NotificationPreferences, 'default_bill_lead_days' | 'default_bill_reminder_time'>): ReminderForm {
  return {
    seen: null,
    draft: {
      title: '', amount: '', date: '', time: preferences.default_bill_reminder_time.slice(0, 5),
      leadDays: preferences.default_bill_lead_days, recurrence: 'none', enabled: true,
    },
  };
}

export function openForm(reminder: BillReminder, turnOn = false): ReminderForm {
  const draft = draftOf(reminder);
  return { seen: reminder, draft: { ...draft, enabled: draft.enabled || turnOn } };
}

/** The newest saved reminder, with the user's own answers still on top of it. */
function continueFrom({ draft }: ReminderForm, own: DraftField[], latest: BillReminder): ReminderForm {
  const kept = Object.fromEntries(own.map((field) => [field, draft[field]])) as Partial<ReminderDraft>;
  // It was sent while the user was planning it again. They never asked to switch it off.
  const stayOn = draft.enabled && isAlreadySent(latest) && own.some((field) => PLANNING.includes(field));
  return { seen: latest, draft: { ...draftOf(latest), ...kept, ...(stayOn && { enabled: true }) } };
}

/** After a save or delete found a newer reminder. `kept` are the answers the user changed: when they
 * typed only another time, the newer date stays, and the other way round. */
export function showNewer(form: ReminderForm, latest: BillReminder, kept?: ReminderAnswer[]): ReminderForm {
  const own: DraftField[] = kept
    ? kept.map((answer) => (answer === 'lead_days' ? 'leadDays' : answer))
    : form.seen ? edited(draftOf(form.seen), form.draft) : [];
  return continueFrom(form, own, latest);
}

/** Takes in a newer saved reminder without a word, unless it changed what the user is changing
 * too, or a save is still unanswered. Then the form stays as it is, and saving it sorts it out. */
export function takeIn(form: ReminderForm, latest: BillReminder): ReminderForm {
  if (!form.seen || form.unsettled) return form;
  const before = draftOf(form.seen);
  const own = edited(before, form.draft);
  const theirs = edited(before, draftOf(latest));
  const plans = (field: DraftField) => PLANNING.includes(field);
  const clash = own.some((field) => theirs.includes(field) || (plans(field) && theirs.some(plans)));
  return clash ? form : continueFrom(form, own, latest);
}

/** What the form would save. A month-end bill is shown on 28 February but belongs to day 31, so
 * its own day and exact time stay unless the user picks another date or repeat. */
export function inputOf({ seen, draft }: Pick<ReminderForm, 'seen' | 'draft'>): BillReminderWriteInput {
  const before = seen && draftOf(seen);
  const sameDate = before?.date === draft.date;
  return {
    title: draft.title.trim(),
    amount: parseAmount(draft.amount),
    due_at: seen && sameDate && before?.time === draft.time ? seen.due_at : reminderDueAt(draft.date, draft.time),
    lead_days: draft.leadDays,
    recurrence: draft.recurrence,
    recurrence_anchor_day: seen && sameDate && before?.recurrence === draft.recurrence
      ? seen.recurrence_anchor_day
      : Number(draft.date.slice(8, 10)),
    enabled: draft.enabled,
  };
}

/** What the user has to correct before the form can be saved. A date that has passed is no mistake
 * when the reminder is only renamed or paused, and after an unanswered try (`isRetry`) the saved
 * reminder has to be read first to know that. */
export function formErrors(form: ReminderForm, isRetry = false): BillReminderValidationErrors {
  const input = inputOf(form);
  const { dueAt, ...errors } = validateBillReminderInput({
    title: form.draft.title, amount: form.draft.amount, dueAt: input.due_at, leadDays: input.lead_days, recurrence: input.recurrence,
  });
  const changes = form.seen && changedFields(form.seen, input);
  const isPlanned = changes ? 'due_at' in changes || (input.enabled && Object.keys(changes).some(isSchedule)) : !isRetry;
  return { ...errors, ...(dueAt && (isPlanned || !input.due_at) && { dueAt }) };
}

/** When the first notification of these answers comes, or null when there is none to show. */
export function noticeLine({ seen, draft }: ReminderForm): string | null {
  const { due_at, lead_days } = inputOf({ seen, draft });
  const trigger = calculateNextBillTrigger(due_at, lead_days);
  if (!trigger || !draft.enabled) return null;
  const at = `${formatReminderDue(trigger).replace(' · ', ', ')} (Malaysia time)`;
  if (timingProblem({ due_at, lead_days })) return `Reminder time has passed · ${at}`;
  return `${seen ? 'Next' : 'First'} reminder · ${at}`;
}

export function noticeLateMessage({ due_at, lead_days }: Pick<BillReminder, 'due_at' | 'lead_days'>): string {
  const trigger = calculateNextBillTrigger(due_at, lead_days) ?? due_at;
  return `Reminder time: ${formatReminderDue(trigger)} (${formatLeadDays(lead_days)} early)\nDue: ${formatReminderDue(due_at)}\n\nThe reminder time has passed. You can be notified when it is due instead.`;
}

/** The saved reminder with everything that can differ from the form, for messages about a newer one. */
export function describeSaved({ title, amount, due_at, enabled, lead_days, recurrence }: BillReminder): string {
  const money = amount == null ? '' : `, RM ${amount.toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const early = lead_days === 0 ? 'On the due date' : `${formatLeadDays(lead_days)} early`;
  return `Saved now: “${title}”${money}\nDue: ${formatReminderDue(due_at)}, ${REPEATS[recurrence]}\nReminder: ${early}, turned ${enabled ? 'on' : 'off'}`;
}
