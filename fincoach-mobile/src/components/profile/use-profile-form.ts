import { useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth-context';
import {
  changedAnswers, changedOnScreen, openForm, rememberAttempt, reviewed, shownAnswers, takeInProfile, typeAnswer,
  type ProfileDraft, type ProfileField, type ProfileForm,
} from '@/lib/profile-form';
import { CHANGED_ELSEWHERE, holds, NOT_CONFIRMED, type ProfileSaveResult } from '@/lib/profile-save';
import { parseAllowance } from '@/lib/savings-domain';
import { applyChoices, loadTrackedCategories, sameCategories, saveTrackedCategories, type TrackingSaveResult } from '@/lib/tracked-categories';
import type { Category, ProfileUpdate } from '@/lib/types';

/** An unread list is never an empty choice: only 'ready' has choices that can be changed or saved. */
export type Tracking =
  | { status: 'loading' }
  | { status: 'failed' }
  | {
    status: 'ready';
    categories: Category[];
    saved: number[];
    chosen: number[];
    /** Sent earlier without anyone knowing whether it was saved. */
    attempt?: number[];
    note?: string;
  };

/** `sent`: something had to be saved. `check`: the answers the user should look at first. */
export type AnswersResult =
  | { ok: true; sent: boolean }
  | { ok: false; message: string; unsure: boolean; check: ProfileField[] }
  /** The screen has closed, so nothing was sent and nobody has to be told. */
  | { ok: false; abandoned: true };

type SaveOptions = {
  also?: ProfileUpdate;
  /** The user goes on with exactly the answers on the screen, so they are compared with a fresh read. */
  exact?: boolean;
  /** Trying again after only a part was saved: that part may have been changed elsewhere since. */
  again?: boolean;
};

/** The answers and tracked categories that Setup and Edit Profile share: loading them, following
 * newer saved values, and saving only what the user changed. The screens open it once per account. */
export function useProfileForm() {
  const { confirmProfile, profile: current, refreshProfile, session, updateProfile } = useAuth();
  const userId = session?.user.id;
  const profile = current && current.id === userId ? current : null;

  const [form, setForm] = useState<ProfileForm | null>(null);
  const [profileFailed, setProfileFailed] = useState(false);
  const [tracking, setTracking] = useState<Tracking>({ status: 'loading' });
  const [trackingAttempt, setTrackingAttempt] = useState(0);

  // Checked on every render, so the form never shows an older profile than the rest of the app.
  const followed = profile && (form ? takeInProfile(form, profile) : openForm(profile));
  if (followed && followed !== form) setForm(followed);

  const missing = Boolean(userId) && !form;
  useEffect(() => {
    if (!missing || profileFailed) return;
    let active = true;
    const finish = () => { if (active) setProfileFailed(true); };
    refreshProfile().then(finish, finish);
    return () => { active = false; };
  }, [missing, profileFailed, refreshProfile]);

  useEffect(() => {
    if (!userId) return;
    let active = true;
    loadTrackedCategories(userId).then(
      ({ categories, ids }) => { if (active) setTracking({ status: 'ready', categories, saved: ids, chosen: ids }); },
      () => { if (active) setTracking({ status: 'failed' }); },
    );
    return () => { active = false; };
  }, [userId, trackingAttempt]);

  const changes = form ? changedAnswers(form) : null;
  const trackingChanged = tracking.status === 'ready' && !sameCategories(tracking.saved, tracking.chosen);
  const hasUnsavedTracking = trackingChanged || (tracking.status === 'ready' && tracking.attempt !== undefined);

  /** Saves the changed answers, together with `also`. It first makes sure what is saved now, because
   * an earlier save may have worked although nobody could tell. It sends nothing that is saved already.
   * `mayStillSave` is asked after every wait, right before the save is sent. */
  async function saveAnswers(mayStillSave: () => boolean, { also = {}, exact = false, again = false }: SaveOptions = {}): Promise<AnswersResult> {
    const unconfirmed = (): ProfileSaveResult => ({ ok: false, reason: 'unconfirmed', message: NOT_CONFIRMED });
    const known = await confirmProfile(exact || again).catch(unconfirmed);
    if (!mayStillSave()) return { ok: false, abandoned: true };
    if (!form || !known.ok) return { ok: false, message: known.ok ? NOT_CONFIRMED : known.message, unsure: true, check: [] };
    const now = known.latest ?? profile;
    const ready = now ? takeInProfile(form, now) : form;
    const review = (shown: ProfileForm): AnswersResult => ({
      ok: false, message: CHANGED_ELSEWHERE, unsure: false,
      check: [...changedOnScreen(form, shown), ...(Object.keys(shown.notes) as ProfileField[])],
    });
    // Nothing may be saved, or called saved, that the user has not seen like this.
    if (ready.needsReview || changedOnScreen(form, ready).length) {
      setForm(reviewed(ready));
      return review(ready);
    }

    const { patch, seen } = changedAnswers(ready);
    const wanted = { ...patch, ...also };
    // An unconfirmed save from this screen has just been looked up; it is not repeated when it worked.
    const savedAlready = form.attempt !== null && now !== null && holds(now, wanted);
    if (savedAlready || !Object.keys(wanted).length) return { ok: true, sent: false };
    const result = await updateProfile(wanted, seen, mayStillSave).catch(unconfirmed);
    if (result.ok) {
      const stored = result.latest ?? { ...ready.saved, ...patch };
      // Noted here as well: when an even newer profile arrives before the screen is drawn, the answers
      // that were just saved would otherwise look like a draft.
      setForm((shown) => shown && takeInProfile(shown, stored));
      const shows = takeInProfile(ready, stored);
      return exact && changedOnScreen(ready, shows).length ? review(shows) : { ok: true, sent: true };
    }
    const { latest, message, reason } = result;
    if (reason === 'abandoned') return { ok: false, abandoned: true };
    if (reason === 'unconfirmed' && now) setForm((shown) => shown && rememberAttempt(shown, patch, now));
    if (reason === 'changed' && latest) {
      const changed = reviewed(takeInProfile(ready, latest));
      // The message says what to look at, so the next tap may save.
      setForm((shown) => shown && reviewed(takeInProfile(shown, latest)));
      return review(changed);
    }
    return { ok: false, message, unsure: reason === 'unconfirmed', check: [] };
  }

  /** Saves the tracked categories, only when the user changed them or an earlier save is unconfirmed.
   * With `again`, it also looks whether they were changed elsewhere since they were saved here. */
  async function saveTracking(mayStillSave: () => boolean, again = false): Promise<TrackingSaveResult['status']> {
    if (!userId || tracking.status !== 'ready' || !(hasUnsavedTracking || again)) return 'saved';
    const { attempt, chosen, saved } = tracking;
    const result = await saveTrackedCategories(userId, saved, attempt, chosen, mayStillSave);
    // Nothing had to be saved, so a failed look only means that nobody can tell.
    const status = result.status === 'failed' && !hasUnsavedTracking ? 'unconfirmed' : result.status;
    // Without a successful read, what is saved is as unknown as before.
    if (!('latest' in result) || !result.latest) return status;
    const { latest } = result;
    const names = latest.categories.filter((category) => latest.ids.includes(category.id)).map((category) => category.name);
    setTracking({
      status: 'ready', categories: latest.categories, saved: latest.ids,
      chosen: status === 'changed' ? applyChoices(saved, attempt, chosen, latest) : chosen,
      attempt: result.status === 'unconfirmed' ? chosen : undefined,
      note: status === 'changed'
        ? `${names.length ? `Changed to ${names.join(', ')}` : 'Cleared'} somewhere else. Your own changes are included.`
        : undefined,
    });
    return status;
  }

  /** Whether the stored income is still the one the user saw when they tapped. Null when nobody can tell. */
  async function isIncomeUnchanged(): Promise<boolean | null> {
    const known = await confirmProfile(true).catch(() => null);
    if (!form || !known?.ok || !known.latest) return null;
    const { monthly_allowance: amount, income_source: source } = shownAnswers(form);
    return known.latest.monthly_allowance === parseAllowance(amount) && known.latest.income_source === source;
  }

  return {
    answers: form ? shownAnswers(form) : null,
    /** Something here is not saved, or not known to be saved. */
    hasUnsaved: Object.keys(changes?.patch ?? {}).length > 0 || Boolean(form?.attempt) || hasUnsavedTracking,
    hasUnsavedTracking,
    isIncomeUnchanged,
    unreadableAmount: changes?.unreadableAmount ?? false,
    needsReview: form?.needsReview ?? false,
    notes: form?.notes ?? {},
    profile,
    profileFailed,
    tracking,
    userId,
    markReviewed: () => setForm((shown) => shown && reviewed(shown)),
    retryProfile: () => setProfileFailed(false),
    retryTracking: () => { setTracking({ status: 'loading' }); setTrackingAttempt((attempt) => attempt + 1); },
    saveAnswers,
    saveTracking,
    toggleCategory: (id: number) => setTracking((shown) => (shown.status !== 'ready' ? shown : {
      ...shown, chosen: shown.chosen.includes(id) ? shown.chosen.filter((chosen) => chosen !== id) : [...shown.chosen, id],
    })),
    setAnswer: <Field extends ProfileField>(field: Field, value: ProfileDraft[Field]) => setForm((shown) => shown && typeAnswer(shown, field, value)),
  };
}

/** Why the tracked categories are not saved. */
export function trackingProblem(status: Exclude<TrackingSaveResult['status'], 'saved'>) {
  if (status === 'changed') return 'Your tracked categories were changed somewhere else. Check them, then try again.';
  if (status === 'unconfirmed') return NOT_CONFIRMED;
  // 'abandoned' is only told when a part was saved, and then it means the same to the user.
  return 'Your category changes were not saved. Check your connection and try again.';
}
