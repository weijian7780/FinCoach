import { describe, expect, it } from 'vitest';

import {
  describeAmountLeft,
  findBudgetErrors,
  formatBudgetMonth,
  formatBudgetMoney,
  getBudgetLeftColor,
  getLimitMetrics,
  getLimitStatus,
  getUnbudgetedCategorySpending,
  isBudgetMonth,
  monthKey,
  parseBudgetMoney,
  reviewBudgetChanges,
  sameSavedBudget,
  shiftMonth,
  validateCategoryAllocation,
  validateCustomCategory,
  validateMonthlyBudget,
} from './budget-domain';

describe('budget month helpers', () => {
  it('normalizes a date to the first day of its local month', () => {
    expect(monthKey(new Date(2026, 6, 13, 12))).toBe('2026-07-01');
  });

  it('shifts across year boundaries', () => {
    expect(shiftMonth('2026-01-01', -1)).toBe('2025-12-01');
    expect(shiftMonth('2026-12-01', 1)).toBe('2027-01-01');
  });

  it('formats a month for Malaysian English', () => {
    expect(formatBudgetMonth('2026-07-01')).toBe('July 2026');
  });

  it('accepts only real month keys from links', () => {
    expect(isBudgetMonth('2026-04-01')).toBe(true);
    for (const value of ['2026-13-01', '2026-00-01', '2026-04-02', 'abc', '', undefined, ['2026-04-01']]) {
      expect(isBudgetMonth(value)).toBe(false);
    }
  });
});

describe('budget money helpers', () => {
  it('parses and rounds valid positive decimal input', () => {
    expect(parseBudgetMoney(' 1200.555 ')).toBe(1200.56);
    expect(parseBudgetMoney('0')).toBe(0);
  });

  it('rejects malformed money input', () => {
    expect(parseBudgetMoney('RM 20')).toBeNull();
    expect(parseBudgetMoney('-20')).toBeNull();
    expect(parseBudgetMoney('')).toBeNull();
  });

  it('reads thousands commas and refuses unclear ones', () => {
    expect(parseBudgetMoney('1,500')).toBe(1500);
    expect(parseBudgetMoney('12,345,678.90')).toBe(12345678.9);
    for (const value of ['12,50', '1,5000', ',500', '1,500,', '1,,500']) expect(parseBudgetMoney(value)).toBeNull();
  });

  it('says what is left or how far over the limit the spending is', () => {
    expect(describeAmountLeft(35, 60, 'left')).toBe('RM 25.00 left');
    expect(describeAmountLeft(60, 60, 'left')).toBe('RM 0.00 left');
    expect(describeAmountLeft(100.01, 100, 'remaining')).toBe('RM 0.01 over limit');
  });

  it('formats RM with two decimal places', () => {
    expect(formatBudgetMoney(1234.5)).toBe('RM 1,234.50');
  });
});

describe('limit metrics and status', () => {
  it('keeps overspending visible while capping only visual progress', () => {
    expect(getLimitMetrics(120, 100)).toEqual({
      usedAmount: 120,
      limitAmount: 100,
      remainingAmount: 0,
      exceededAmount: 20,
      ratio: 1.2,
      progressRatio: 1,
      percentage: 120,
    });
  });

  it.each([
    [79.99, 'Within Limit'],
    [80, 'Approaching Limit'],
    [99.99, 'Approaching Limit'],
    [100, 'Limit Reached'],
    [100.01, 'Exceeded'],
  ] as const)('classifies %s%% usage as %s', (used, label) => {
    expect(getLimitStatus(used, 100).label).toBe(label);
  });

  it('never misses exactly 80%, and never warns one sen early', () => {
    // Every limit in steps of 5 sen up to RM1,000 has an exact whole-sen 80% point.
    let wrong = 0;
    for (let step = 1; step <= 20_000; step += 1) {
      const limit = (5 * step) / 100;
      if (getLimitStatus((4 * step) / 100, limit).label !== 'Approaching Limit') wrong += 1;
      if (getLimitStatus((4 * step - 1) / 100, limit).label !== 'Within Limit') wrong += 1;
    }
    expect(wrong).toBe(0);
  });

  it('finds spending categories that do not have a saved limit', () => {
    const spending = new Map([
      [1, 80],
      [2, 240.555],
      [3, 0],
    ]);

    expect(getUnbudgetedCategorySpending(spending, [1])).toEqual([
      { categoryId: 2, amount: 240.56 },
    ]);
  });
});

describe('budget validation', () => {
  it('requires the monthly budget to cover allocated category limits', () => {
    expect(validateMonthlyBudget('500', 600)).toBe(
      'Overall budget cannot be lower than the RM 600.00 already allocated.',
    );
    expect(validateMonthlyBudget('600', 600)).toBeNull();
  });

  it('prevents a category allocation from exceeding the remaining budget', () => {
    expect(
      validateCategoryAllocation('301', { overallLimit: 1000, otherAllocated: 700 }),
    ).toBe('Only RM 300.00 remains available for this category.');
    expect(
      validateCategoryAllocation('300', { overallLimit: 1000, otherAllocated: 700 }),
    ).toBeNull();
  });

  it('validates custom category ownership fields and duplicate names', () => {
    expect(
      validateCustomCategory(
        { name: ' food ', icon: '', color: '' },
        ['Food', 'Transport'],
      ),
    ).toEqual({
      name: 'A category named Food already exists.',
      icon: 'Choose an icon.',
      color: 'Choose a colour.',
    });
  });
});

describe('saving a month that changed after it was opened', () => {
  const saved = (overall: number | null, limits: Record<number, number>) => ({ overall, limits: new Map(Object.entries(limits).map(([id, amount]) => [Number(id), amount])) });
  const draft = (overall: string, amounts: Record<number, string>) => ({ overall, categoryIds: Object.keys(amounts).map(Number), amounts });
  const opened = saved(100, { 1: 60 });

  const elsewhere = (amount: string) => `Changed to RM ${amount} somewhere else. Save again to use your amount.`;

  it('needs nothing when only this form changed the month', () => {
    expect(reviewBudgetChanges(opened, opened, draft('120', { 1: '50', 2: '10' }))).toBeNull();
    expect(reviewBudgetChanges(opened, opened, draft('100', {}))).toBeNull();
    expect(reviewBudgetChanges(saved(null, {}), saved(null, {}), draft('100', {}))).toBeNull();
  });

  it('needs nothing when the month already is what this form would save', () => {
    expect(reviewBudgetChanges(opened, saved(1200, { 1: 50 }), draft('1,200', { 1: '50.00' }))).toBeNull();
    expect(reviewBudgetChanges(opened, saved(100, {}), draft('100', {}))).toBeNull();
  });

  it('shows what changed elsewhere in the fields the user left alone', () => {
    expect(reviewBudgetChanges(opened, saved(200, { 1: 60, 2: 25 }), draft('100', { 1: '50' })))
      .toEqual({ draft: { overall: '200', categoryIds: [1, 2], amounts: { 1: '50', 2: '25' } }, notes: {} });
    expect(reviewBudgetChanges(opened, saved(100, { 1: 70 }), draft('100', { 1: '60' })))
      .toEqual({ draft: draft('100', { 1: '70' }), notes: {} });
    expect(reviewBudgetChanges(opened, saved(100, {}), draft('100', { 1: '60' }))?.draft.categoryIds).toEqual([]);
  });

  it('keeps the typed amount and names the other one when both changed', () => {
    expect(reviewBudgetChanges(opened, saved(150, { 1: 75 }), draft('130', { 1: '50' })))
      .toEqual({ draft: draft('130', { 1: '50' }), notes: { overall: elsewhere('150.00'), 'category-1': elsewhere('75.00') } });
    expect(reviewBudgetChanges(saved(null, {}), saved(300, {}), draft('200', {}))?.notes).toEqual({ overall: elsewhere('300.00') });
  });

  it('asks again when one side removed a limit and the other changed it', () => {
    // Removed here, changed elsewhere: shown again with the new amount.
    expect(reviewBudgetChanges(opened, saved(100, { 1: 75 }), draft('100', {}))?.draft).toEqual(draft('100', { 1: '75' }));
    // Removed elsewhere, changed here.
    expect(reviewBudgetChanges(opened, saved(100, {}), draft('100', { 1: '55' })))
      .toEqual({ draft: draft('100', { 1: '55' }), notes: { 'category-1': 'Removed somewhere else. Save again to keep it.' } });
  });

  it('never brings back a deleted month without asking', () => {
    const form = draft('100', { 1: '60' });
    expect(reviewBudgetChanges(opened, saved(null, {}), form))
      .toEqual({ draft: form, notes: { overall: 'This budget is no longer saved. Save again to create it.' } });
  });

  it('never takes an emptied amount for a removed limit', () => {
    expect(reviewBudgetChanges(opened, saved(120, { 1: 60 }), draft('100', { 1: '' })))
      .toEqual({ draft: draft('120', { 1: '' }), notes: {} });
    expect(reviewBudgetChanges(opened, saved(100, { 1: 75 }), draft('', { 1: '' }))?.draft).toEqual(draft('', { 1: '75' }));
    expect(reviewBudgetChanges(opened, saved(120, { 1: 60 }), draft('', { 1: '60' }))?.draft.overall).toBe('120');
  });

  it('asks once: a second save of the reviewed form goes through', () => {
    const amounts = [null, 50, 60, 75];
    const months = amounts.flatMap((food) => amounts.map((taxi) => Object.fromEntries([[1, food], [2, taxi]].filter(([, amount]) => amount !== null)) as Record<number, number>));
    for (const before of months) for (const now of months) for (const mine of months) for (const total of [200, 300]) {
      const [was, is] = [saved(200, before), saved(total, now)];
      const form = draft('200', Object.fromEntries(Object.entries(mine).map(([id, amount]) => [id, String(amount)])));
      const review = reviewBudgetChanges(was, is, form);
      // Anything stored that differs from the opened month and from the form must be reviewed first.
      const unseen = is.overall !== was.overall || [1, 2].some((id) => now[id] !== before[id] && now[id] !== mine[id]);
      expect(review !== null).toBe(unseen);
      if (review) expect(reviewBudgetChanges(is, is, review.draft)).toBeNull();
    }
  });

  it('compares two saved months', () => {
    expect(sameSavedBudget(opened, saved(100, { 1: 60 }))).toBe(true);
    for (const other of [saved(null, { 1: 60 }), saved(100, {}), saved(100, { 1: 61 }), saved(100, { 2: 60 }), saved(100, { 1: 60, 2: 5 })]) expect(sameSavedBudget(opened, other)).toBe(false);
  });

  it('reports every wrong field at once', () => {
    expect(findBudgetErrors(draft('100', { 1: '125', 2: '' }))).toEqual({
      overall: 'Overall budget cannot be lower than the RM 125.00 already allocated.',
      'category-1': 'Only RM 100.00 remains available for this category.',
      'category-2': 'Enter a category limit greater than RM 0.',
    });
    expect(findBudgetErrors(draft('1,000', { 1: '600.10', 2: '399.90' }))).toEqual({});
  });
});

describe('category limit colour by budget left', () => {
  it('runs green at 100% left, yellow at 50%, red at 0% and beyond', () => {
    expect(getBudgetLeftColor(0, 600).bar).toBe('#2e9e5b');
    expect(getBudgetLeftColor(300, 600).bar).toBe('#e5b400');
    expect(getBudgetLeftColor(600, 600).bar).toBe('#d93025');
    expect(getBudgetLeftColor(5000, 600).bar).toBe('#d93025');
  });

  it('blends between the stops and darkens the text shade', () => {
    const quarterSpent = getBudgetLeftColor(150, 600);
    expect(quarterSpent.bar).toBe('#8aa92e');
    expect(quarterSpent.text).toBe('#637a21');
    expect(getBudgetLeftColor(100, 0).bar).toBe('#d93025');
  });
});
