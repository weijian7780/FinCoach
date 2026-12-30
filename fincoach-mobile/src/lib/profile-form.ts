import { DEFAULT_UNIVERSITY } from '@/constants/profile-options';
import { formatMoney, parseAllowance } from '@/lib/savings-domain';
import type { Profile } from '@/lib/types';

const FIELDS = [
  'full_name', 'monthly_allowance', 'university', 'year_of_study', 'income_source', 'financial_status', 'coaching_style',
] as const;
export type ProfileField = (typeof FIELDS)[number];
export type ProfileAnswers = Pick<Profile, ProfileField>;
/** What the screen shows. The amount stays exactly as it was typed. */
export type ProfileDraft = Omit<ProfileAnswers, 'full_name' | 'monthly_allowance' | 'university'>
  & { full_name: string; monthly_allowance: string; university: string };

export type ProfileForm = {
  /** The saved answers the user has been shown. */
  saved: ProfileAnswers;
  /** Only the answers the user has touched. Every other field follows the saved profile. */
  typed: Partial<ProfileDraft>;
  /** Answers that were changed both here and somewhere else, with the other value. */
  notes: Partial<Record<ProfileField, string>>;
  /** True until the user has been asked to look at the notes. */
  needsReview: boolean;
  /** Answers that were sent without anyone knowing whether they were saved, and the profile that was
   * known then. Any newer profile settles it. */
  attempt: { values: Partial<ProfileAnswers>; on: ProfileAnswers } | null;
};

export const ALLOWANCE_ERROR = 'Enter an amount up to RM 9,999,999,999.99 with at most 2 decimals, or leave it empty.';

function answersOf(profile: ProfileAnswers) {
  return Object.fromEntries(FIELDS.map((field) => [field, profile[field] ?? null])) as ProfileAnswers;
}

function draftOf(saved: ProfileAnswers): ProfileDraft {
  return {
    ...saved,
    full_name: saved.full_name ?? '',
    monthly_allowance: saved.monthly_allowance === null ? '' : String(saved.monthly_allowance),
    university: saved.university ?? DEFAULT_UNIVERSITY,
  };
}

/** The value to save for what the screen shows, or undefined when an amount cannot be read. */
function valueOf(draft: Partial<ProfileDraft>, field: ProfileField): string | number | null | undefined {
  if (field === 'full_name') return draft.full_name?.trim();
  if (field === 'monthly_allowance') return parseAllowance(draft.monthly_allowance ?? '');
  if (field === 'university') return draft.university?.trim() || DEFAULT_UNIVERSITY;
  return draft[field];
}

/** The saved value to compare with. An empty name is no name; a campus that was never saved is not the
 * one the screen shows instead of it. */
function savedValue(saved: ProfileAnswers, field: ProfileField) {
  return field === 'full_name' ? (saved.full_name ?? '').trim() : saved[field];
}

const touched = (form: ProfileForm) => FIELDS.filter((field) => field in form.typed);

export function openForm(profile: ProfileAnswers): ProfileForm {
  return { saved: answersOf(profile), typed: {}, notes: {}, needsReview: false, attempt: null };
}

export function shownAnswers(form: ProfileForm): ProfileDraft {
  return { ...draftOf(form.saved), ...form.typed };
}

export function typeAnswer<Field extends ProfileField>(form: ProfileForm, field: Field, value: ProfileDraft[Field]): ProfileForm {
  const { [field]: _answered, ...notes } = form.notes;
  return { ...form, typed: { ...form.typed, [field]: value }, notes, needsReview: form.needsReview && Object.keys(notes).length > 0 };
}

export function reviewed(form: ProfileForm): ProfileForm {
  return { ...form, needsReview: false };
}

/** Remembers answers whose save could not be confirmed. */
export function rememberAttempt(form: ProfileForm, values: Partial<ProfileAnswers>, on: ProfileAnswers): ProfileForm {
  return { ...form, attempt: { values, on } };
}

/** Takes in a newer saved profile without losing what the user typed. A field changed on both sides
 * keeps the typed value and gets a note about the saved one. */
export function takeInProfile(form: ProfileForm, profile: ProfileAnswers): ProfileForm {
  const latest = answersOf(profile);
  const settled = form.attempt && form.attempt.on !== profile ? form.attempt.values : null;
  if (!settled && FIELDS.every((field) => latest[field] === form.saved[field])) return form;

  const next: ProfileForm = { ...form, saved: latest, typed: { ...form.typed }, notes: {}, attempt: settled ? null : form.attempt };
  for (const field of touched(form)) {
    const mine = valueOf(form.typed, field);
    const before = savedValue(form.saved, field);
    const now = savedValue(latest, field);
    const tried = settled !== null && field in settled;
    if (now === before) {
      if (form.notes[field]) next.notes[field] = form.notes[field];
    } else if (mine === now || (mine === before && !tried)) {
      // Saved already, or typed back to the old value, which must not hide the new one.
      delete next.typed[field];
    } else if (!tried || now !== settled[field]) {
      next.notes[field] = noteFor(field, latest);
      next.needsReview = true;
    }
    // Otherwise the user's own unconfirmed save arrived, and what they typed since is a new change.
  }
  next.needsReview &&= Object.keys(next.notes).length > 0;
  return next;
}

/** The answers that look different to the user on the other form. */
export function changedOnScreen(one: ProfileForm, other: ProfileForm): ProfileField[] {
  const [before, after] = [shownAnswers(one), shownAnswers(other)];
  return FIELDS.filter((field) => valueOf(before, field) !== valueOf(after, field));
}

function noteFor(field: ProfileField, latest: ProfileAnswers) {
  const value = latest[field];
  if (value === null || value === '') return 'Cleared somewhere else. Saving will use your answer.';
  return `Changed to ${typeof value === 'number' ? formatMoney(value) : value} somewhere else. Saving will use your answer.`;
}

/** What to send: only answers that differ from the saved ones, with the saved value of each. */
export function changedAnswers(form: ProfileForm) {
  const changed = touched(form).filter((field) => valueOf(form.typed, field) !== savedValue(form.saved, field));
  return {
    patch: Object.fromEntries(changed.map((field) => [field, valueOf(form.typed, field)])) as Partial<ProfileAnswers>,
    seen: Object.fromEntries(changed.map((field) => [field, form.saved[field]])) as Partial<ProfileAnswers>,
    /** The typed amount cannot be read, so nothing may be sent. */
    unreadableAmount: 'monthly_allowance' in form.typed && valueOf(form.typed, 'monthly_allowance') === undefined,
  };
}
