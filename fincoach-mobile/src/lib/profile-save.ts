import { fetchProfile, updateProfileRow } from '@/lib/profile';
import type { Profile, ProfileUpdate } from '@/lib/types';

export type ProfileSaveResult =
  | { ok: true; latest?: Profile }
  | {
    ok: false;
    message: string;
    /** 'changed': another save changed these fields first. 'unconfirmed': nobody could tell whether it
     * was saved. 'pending': nothing was sent, because an earlier save is still on its way.
     * 'abandoned': nothing was sent, because the screen that asked for it has closed. */
    reason?: 'changed' | 'unconfirmed' | 'pending' | 'abandoned';
    /** The saved profile, when it is known. */
    latest?: Profile;
  };

export const NOT_CONFIRMED = 'We couldn’t confirm your changes. Check your connection and try again.';
const NOT_SAVED = 'Your changes were not saved. Check your connection and try again.';
export const CHANGED_ELSEWHERE = 'Your profile was changed somewhere else. Check your answers, then try again.';
export const STILL_SAVING = 'An earlier change is still being saved. Wait a moment, then try again.';

export function holds(profile: Profile, values: ProfileUpdate) {
  return Object.entries(values).every(([field, value]) => profile[field as keyof Profile] === value);
}

/** What became of a save, going by the profile as it was read afterwards. */
export function judgeSave(latest: Profile, patch: ProfileUpdate, seen: ProfileUpdate, accepted = false): ProfileSaveResult {
  if (holds(latest, patch)) return { ok: true, latest };
  if (!accepted && holds(latest, seen)) return { ok: false, message: NOT_SAVED, latest };
  return { ok: false, reason: 'changed', message: CHANGED_ELSEWHERE, latest };
}

/** Saves `patch` once and never throws. With `seen`, the saved values the user was looking at, an old
 * screen cannot undo a newer change, and a save whose answer was lost is looked up before it is
 * reported as failed. It is never sent again by itself. */
export async function saveProfile(userId: string, patch: ProfileUpdate, seen?: ProfileUpdate): Promise<ProfileSaveResult> {
  const { data, error } = await updateProfileRow(userId, patch, seen)
    .catch((caught: unknown) => ({ data: null, error: { message: caught instanceof Error ? caught.message : NOT_SAVED, code: '' } }));
  if (!error && data) return { ok: true, latest: data };
  if (!seen) return { ok: false, message: error?.message ?? NOT_SAVED, ...(!error?.code && { reason: 'unconfirmed' }) };
  // A code is an answer from the database. PGRST116 means that no row still held the seen values.
  if (error?.code && error.code !== 'PGRST116') {
    console.warn('The profile was not saved.', error);
    return { ok: false, message: NOT_SAVED };
  }

  const latest = await fetchProfile(userId).catch(() => null);
  return latest ? judgeSave(latest, patch, seen) : { ok: false, reason: 'unconfirmed', message: NOT_CONFIRMED };
}
