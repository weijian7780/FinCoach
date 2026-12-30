import { reminderDueParts } from './alerts-domain';
import type { BillReminderWriteInput } from './types';

// Which side changed what: the form, the saved reminder, and the versions the form started from.

export type ReminderField = keyof BillReminderWriteInput;
export type ReminderChanges = Partial<BillReminderWriteInput>;
/** One answer on the form. The date and the time are two answers, although they are saved as one moment. */
export type ReminderAnswer = Exclude<ReminderField, 'due_at' | 'recurrence_anchor_day'> | 'date' | 'time';

const FIELDS: ReminderField[] = ['title', 'amount', 'due_at', 'lead_days', 'recurrence', 'recurrence_anchor_day', 'enabled'];
// These decide together when a reminder is sent, so changing one of them answers to all of them.
const SCHEDULE: ReminderField[] = ['due_at', 'lead_days', 'recurrence', 'recurrence_anchor_day', 'enabled'];

export const isSchedule = (field: string) => (SCHEDULE as string[]).includes(field);
const fieldsOf = (changes: ReminderChanges) => Object.keys(changes) as ReminderField[];

/** One form that can be compared: the database writes the same moment and amount in other ways. */
function comparable({ title, amount, due_at, ...rest }: BillReminderWriteInput) {
  return { ...rest, title: title.trim(), amount: amount == null ? null : Number(amount), due_at: Date.parse(due_at) };
}

/** What has to be written to turn `from` into `to`. */
export function changedFields(from: BillReminderWriteInput, to: BillReminderWriteInput): ReminderChanges {
  const [before, after] = [comparable(from), comparable(to)];
  const values = { ...to, title: to.title.trim() };
  return Object.fromEntries(FIELDS.filter((field) => before[field] !== after[field]).map((field) => [field, values[field]]));
}

function changedAnswers(from: BillReminderWriteInput, to: BillReminderWriteInput): ReminderAnswer[] {
  const [before, after] = [reminderDueParts(from.due_at), reminderDueParts(to.due_at)];
  return [
    ...fieldsOf(changedFields(from, to)).filter((field) => field !== 'due_at' && field !== 'recurrence_anchor_day'),
    ...(['date', 'time'] as const).filter((part) => before[part] !== after[part]),
  ];
}

export const isEmpty = (changes: ReminderChanges) => !Object.keys(changes).length;
export const holds = (saved: BillReminderWriteInput, wanted: ReminderChanges) => isEmpty(changedFields(saved, { ...saved, ...wanted }));

/**
 * Compares the form with the saved reminder. `versions` are what the saved one can have grown
 * from: the reminder the form opened with, and everything the form has sent without an answer.
 */
export function compareReminder(versions: BillReminderWriteInput[], saved: BillReminderWriteInput, input: BillReminderWriteInput) {
  const open = changedFields(saved, input);
  /** Everything the user changed, also what they changed back after it was sent. */
  const requested = new Set(versions.flatMap((version) => fieldsOf(changedFields(version, input))));
  const [closest] = versions.map((version) => fieldsOf(changedFields(version, saved))).sort((one, other) => one.length - other.length);
  /** Changed by somebody else, and different from what the form says. */
  const theirs = closest.filter((field) => field in open);
  const mine: ReminderChanges = Object.fromEntries(Object.entries(open).filter(([field]) => requested.has(field as ReminderField)));
  const clash = [...requested].some((field) => theirs.includes(field) || (isSchedule(field) && theirs.some(isSchedule)));
  /** The same as `requested`, in the answers of the form. */
  const answers = [...new Set(versions.flatMap((version) => changedAnswers(version, input)))];
  return { answers, clash, mine, theirs };
}
