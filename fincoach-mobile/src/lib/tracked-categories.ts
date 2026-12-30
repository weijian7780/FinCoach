import { within } from '@/lib/auth-session';
import { fetchCategories, fetchTrackedCategoryIds, setTrackedCategories } from '@/lib/finance';
import type { Category } from '@/lib/types';

export type TrackedCategories = { categories: Category[]; ids: number[] };

/** `latest` is what was saved when it was last read, when that worked. */
export type TrackingSaveResult =
  | { status: 'saved'; latest: TrackedCategories }
  /** The saved choices are neither what the user saw nor what they want, so they have to look first. */
  | { status: 'changed'; latest: TrackedCategories }
  | { status: 'failed'; latest?: TrackedCategories }
  /** Not sent, because the user has left the screen that asked for it. */
  | { status: 'abandoned' }
  /** Sent, now or earlier, but nobody could tell whether it was saved. */
  | { status: 'unconfirmed'; latest?: TrackedCategories };

const EARLIER_SAVE_WAIT_MS = 30_000;
/** The save that is still on its way for each account. Another one sent before it has ended could
 * arrive first, and the older choices would then replace the newer ones. */
const onItsWay = new Map<string, Promise<unknown>>();

const inOrder = (ids: number[]) => [...new Set(ids)].sort((left, right) => left - right);

export function sameCategories(left: number[], right: number[]) {
  return inOrder(left).join() === inOrder(right).join();
}

/** Both lists complete, or an error. Saving replaces the whole set, so a tracked category that the
 * list does not show would be removed without the user knowing. */
export async function loadTrackedCategories(userId: string): Promise<TrackedCategories> {
  const ended = (onItsWay.get(userId) ?? Promise.resolve()).then(() => true);
  if (!(await within(ended, EARLIER_SAVE_WAIT_MS))) throw new Error('An earlier save of the categories has not ended yet.');
  const [categories, ids] = await Promise.all([fetchCategories(), fetchTrackedCategoryIds(userId)]);
  if (ids.some((id) => !categories.some((category) => category.id === id))) {
    throw new Error('A tracked category is missing from the category list.');
  }
  return { categories, ids };
}

/** Puts the user's own changes on top of what is saved now. A deleted category cannot stay chosen.
 * `attempt` was sent earlier without anyone knowing whether it was saved, so a choice that differs
 * from it was made by the user too, even when it is the same as at the start. */
export function applyChoices(seen: number[], attempt: number[] | undefined, chosen: number[], latest: TrackedCategories): number[] {
  const isChosen = ({ id }: Category) => {
    const mine = chosen.includes(id);
    const madeByUser = mine !== seen.includes(id) || (attempt !== undefined && mine !== attempt.includes(id));
    return madeByUser ? mine : latest.ids.includes(id);
  };
  return inOrder(latest.categories.filter(isChosen).map((category) => category.id));
}

/** Saves the chosen set once and never throws. It looks at the saved set first, because the save
 * itself cannot tell that another phone changed it, and again when the answer was lost.
 * `mayStillSave` is asked once it knows what is saved, right before the save is sent. */
export async function saveTrackedCategories(
  userId: string,
  seen: number[],
  attempt: number[] | undefined,
  chosen: number[],
  mayStillSave: () => boolean,
): Promise<TrackingSaveResult> {
  const before = await loadTrackedCategories(userId).catch(() => null);
  // An earlier save that is still unconfirmed is told also to a user who has left.
  if (!before && attempt) return { status: 'unconfirmed' };
  // Nothing is awaited between this and the save.
  if (!mayStillSave()) return { status: 'abandoned' };
  if (!before) return { status: 'failed' };
  if (sameCategories(before.ids, chosen)) return { status: 'saved', latest: before };
  const deleted = chosen.some((id) => !before.categories.some((category) => category.id === id));
  const known = sameCategories(before.ids, seen) || (attempt !== undefined && sameCategories(before.ids, attempt));
  if (deleted || !known) return { status: 'changed', latest: before };

  const saved: TrackedCategories = { ...before, ids: inOrder(chosen) };
  const save = setTrackedCategories(userId, saved.ids);
  onItsWay.set(userId, save.catch(() => {}));
  try {
    await save;
    return { status: 'saved', latest: saved };
  } catch (caught) {
    // A code is an answer from the database. Without one the save may have been stored.
    if ((caught as { code?: string } | null)?.code) {
      console.warn('The tracked categories were not saved.', caught);
      return { status: 'failed', latest: before };
    }
  }
  const after = await loadTrackedCategories(userId).catch(() => null);
  if (!after) return { status: 'unconfirmed', latest: before };
  if (sameCategories(after.ids, chosen)) return { status: 'saved', latest: after };
  return { status: sameCategories(after.ids, before.ids) ? 'failed' : 'changed', latest: after };
}
