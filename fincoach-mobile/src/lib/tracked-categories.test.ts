import { describe, expect, it, vi } from 'vitest';

import { applyChoices } from '@/lib/tracked-categories';

vi.mock('@/lib/auth-session', () => ({}));
vi.mock('@/lib/finance', () => ({}));

const categories = [2, 3, 4].map((id) => ({ id, name: String(id) })) as never;
const sets = [[], [2], [3], [4], [2, 3], [2, 4], [3, 4], [2, 3, 4]];

describe('putting the user\'s choices on top of what is saved now', () => {
  it('keeps every choice the user made, and otherwise follows what is saved', () => {
    for (const seen of sets) for (const attempt of [undefined, ...sets]) for (const chosen of sets) for (const saved of sets) {
      const merged = applyChoices(seen, attempt, chosen, { categories, ids: saved });
      const right = [2, 3, 4].filter((id) => {
        const mine = chosen.includes(id);
        const madeByUser = mine !== seen.includes(id) || (attempt !== undefined && mine !== attempt.includes(id));
        return madeByUser ? mine : saved.includes(id);
      });
      expect(merged, JSON.stringify({ seen, attempt, chosen, saved })).toEqual(right);
    }
  });

  it('drops a chosen category that was deleted', () => {
    expect(applyChoices([2], undefined, [2, 9], { categories, ids: [2] })).toEqual([2]);
    expect(applyChoices([2, 9], [2], [2, 9], { categories, ids: [2] })).toEqual([2]);
  });
});
