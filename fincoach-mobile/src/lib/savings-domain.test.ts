import { describe, expect, test } from 'vitest';

import {
  changedGoalFields,
  confirmedStep,
  describeGoalChanges,
  describeSavedValues,
  formatMoney,
  formatGoalDate,
  getGoalStatus,
  getSavingsMetrics,
  getSavingsSuggestion,
  parseAllowance,
  parseMoney,
  progressLabel,
  isoDateToLocalDate,
  lostChanges,
  todayIsoDate,
  validateContributionInput,
  validateGoalInput,
} from '@/lib/savings-domain';

const today = '2026-07-12';

describe('money helpers', () => {
  test('normalizes valid RM input to two decimals', () => {
    expect(parseMoney(' 12.345 ')).toBe(12.35);
    expect(parseMoney('0')).toBe(0);
    expect(formatMoney(1234.5)).toBe('RM 1,234.50');
  });

  test('rejects empty, negative, and malformed amounts', () => {
    expect(parseMoney('')).toBeNull();
    expect(parseMoney('-1')).toBeNull();
    expect(parseMoney('1.2.3')).toBeNull();
    expect(parseMoney('RM 12')).toBeNull();
  });

  test('reads a monthly allowance the way people write it', () => {
    expect(parseAllowance('1,500')).toBe(1500);
    expect(parseAllowance(' 1,234,567.50 ')).toBe(1234567.5);
    expect(parseAllowance('1500')).toBe(1500);
    expect(parseAllowance('1500.')).toBe(1500);
    expect(parseAllowance('0')).toBe(0);
  });

  test('tells an empty allowance apart from one it cannot read', () => {
    expect(parseAllowance('')).toBeNull();
    expect(parseAllowance('   ')).toBeNull();
    // "1,5" could mean 1.5 or 15, so it is refused rather than guessed.
    for (const value of ['-200', '1,5', '15,00', ',500', '1,500,', '1.2.3', 'abc', '1 500']) {
      expect(parseAllowance(value)).toBeUndefined();
    }
  });

  test('refuses an allowance the database would round, change or lose', () => {
    expect(parseAllowance('123.45')).toBe(123.45);
    expect(parseAllowance('1,500.')).toBe(1500);
    expect(parseAllowance('9,999,999,999.99')).toBe(9_999_999_999.99);
    for (const value of ['0.001', '123.456', '10000000000', '9'.repeat(310), 'Infinity', 'NaN', '1e5']) {
      expect(parseAllowance(value)).toBeUndefined();
    }
  });

  test('formats dates using the local calendar day', () => {
    expect(todayIsoDate(new Date(2026, 6, 12, 23, 30))).toBe('2026-07-12');
  });

  test('round-trips stored date-only values without a timezone shift', () => {
    const date = isoDateToLocalDate('2026-08-09');
    expect(date?.getFullYear()).toBe(2026);
    expect(date?.getMonth()).toBe(7);
    expect(date?.getDate()).toBe(9);
    expect(todayIsoDate(date ?? undefined)).toBe('2026-08-09');
    expect(formatGoalDate('2026-08-09')).toBe('9 Aug 2026');
    expect(formatGoalDate(null)).toBe('No deadline');
  });
});

describe('goal validation', () => {
  test('requires purpose and a positive target while allowing no deadline', () => {
    expect(validateGoalInput({ name: '', targetAmount: '0', deadline: '' }, { today, currentAmount: 0 })).toEqual({
      name: 'Enter a goal purpose.',
      targetAmount: 'Enter a target amount greater than RM 0.',
    });
  });

  test('rejects past deadlines', () => {
    expect(
      validateGoalInput(
        { name: 'Laptop', targetAmount: '3000', deadline: '2026-07-11' },
        { today, currentAmount: 0 },
      ).deadline,
    ).toBe('Choose today or a future date.');
  });

  test('keeps a deadline that has passed, but accepts no newly chosen one', () => {
    const context = { today, currentAmount: 0, savedDeadline: '2026-06-01' };
    const input = { name: 'Laptop', targetAmount: '3000' };
    expect(validateGoalInput({ ...input, deadline: '2026-06-01' }, context)).toEqual({});
    expect(validateGoalInput({ ...input, deadline: '2026-06-02' }, context).deadline).toBe('Choose today or a future date.');
    expect(validateGoalInput({ ...input, deadline: today }, context)).toEqual({});
  });

  test('rejects target values below recorded contributions', () => {
    expect(
      validateGoalInput(
        { name: 'Laptop', targetAmount: '400', deadline: '2026-12-01' },
        { today, currentAmount: 500 },
      ).targetAmount,
    ).toBe('Target cannot be lower than the RM 500.00 already saved.');
  });

  test('limits goal names to 100 characters', () => {
    expect(
      validateGoalInput(
        { name: 'a'.repeat(101), targetAmount: '100', deadline: '2026-12-01' },
        { today, currentAmount: 0 },
      ).name,
    ).toBe('Goal purpose must be 100 characters or fewer.');
  });

  test('accepts a valid goal', () => {
    expect(
      validateGoalInput(
        { name: 'Emergency fund', targetAmount: '1200.50', deadline: '2026-12-01' },
        { today, currentAmount: 200 },
      ),
    ).toEqual({});
  });
});

describe('contribution validation', () => {
  test('rejects future dates and amounts above the remaining target', () => {
    expect(
      validateContributionInput(
        { amount: '501', contributedOn: '2026-07-13', note: '' },
        { today, remainingAmount: 500 },
      ),
    ).toEqual({
      amount: 'Contribution cannot exceed the RM 500.00 remaining.',
      contributedOn: 'Contribution date cannot be in the future.',
    });
  });

  test('requires a positive amount and contribution date', () => {
    expect(
      validateContributionInput(
        { amount: '0', contributedOn: '', note: '' },
        { today, remainingAmount: 500 },
      ),
    ).toEqual({
      amount: 'Enter a contribution greater than RM 0.',
      contributedOn: 'Choose a contribution date.',
    });
  });

  test('limits optional notes to 200 characters', () => {
    expect(
      validateContributionInput(
        { amount: '50', contributedOn: today, note: 'a'.repeat(201) },
        { today, remainingAmount: 500 },
      ).note,
    ).toBe('Note must be 200 characters or fewer.');
  });

  test('accepts a contribution equal to the remaining target', () => {
    expect(
      validateContributionInput(
        { amount: '500', contributedOn: today, note: 'Final contribution' },
        { today, remainingAmount: 500 },
      ),
    ).toEqual({});
  });
});

describe('progress and status', () => {
  test('caps display progress and never returns negative remaining amount', () => {
    expect(getSavingsMetrics(1200, 1000)).toEqual({
      currentAmount: 1200,
      targetAmount: 1000,
      remainingAmount: 0,
      ratio: 1,
      percentLabel: '100%',
    });
  });

  test('says 100% only when the target is reached', () => {
    expect([99.5, 99.99, 99.4, 0, 100].map((amount) => getSavingsMetrics(amount, 100).percentLabel)).toEqual(['<100%', '<100%', '99%', '0%', '100%']);
    expect(getSavingsMetrics(9_999_999_999.98, 9_999_999_999.99)).toMatchObject({ percentLabel: '<100%', remainingAmount: 0.01 });
    expect(progressLabel(0)).toBe('0%');
  });

  test('counts from the day in Malaysia on which the goal was created', () => {
    const goal = { currentAmount: 0, targetAmount: 100, deadline: '2027-01-02' };
    const status = (createdAt: string) => getGoalStatus({ ...goal, createdAt }, '2026-12-29').label;
    expect(status('2026-12-28T17:00:00Z')).toBe('On Track');
    expect(status('2026-12-28T17:00:00.123456+00:00')).toBe('On Track');
    expect(status('2026-12-29T01:00:00+08:00')).toBe('On Track');
    expect(status('2026-12-28T15:59:00Z')).toBe('Needs Attention');
  });

  test('marks a completed goal as reached', () => {
    expect(
      getGoalStatus(
        { currentAmount: 1000, targetAmount: 1000, createdAt: '2026-01-01T00:00:00Z', deadline: today },
        today,
      ).label,
    ).toBe('Goal reached!');
  });

  test('gives overdue incomplete goals precedence over percentage thresholds', () => {
    expect(
      getGoalStatus(
        { currentAmount: 900, targetAmount: 1000, createdAt: '2026-01-01T00:00:00Z', deadline: '2026-07-11' },
        today,
      ).label,
    ).toBe('Needs Attention');
  });

  test('marks non-overdue goals at 80 percent as almost there', () => {
    expect(
      getGoalStatus(
        { currentAmount: 800, targetAmount: 1000, createdAt: '2026-07-01T00:00:00Z', deadline: '2026-08-01' },
        today,
      ).label,
    ).toBe('Almost there!');
  });

  test('uses deadline pace to distinguish on-track from needs-attention goals', () => {
    const base = { targetAmount: 1000, createdAt: '2026-07-01T00:00:00Z', deadline: '2026-07-31' };
    expect(getGoalStatus({ ...base, currentAmount: 300 }, today).label).toBe('On Track');
    expect(getGoalStatus({ ...base, currentAmount: 100 }, today).label).toBe('Needs Attention');
  });

  test('uses the reference 40 percent threshold for legacy goals without a deadline', () => {
    const base = { targetAmount: 1000, createdAt: '2026-01-01T00:00:00Z', deadline: null };
    expect(getGoalStatus({ ...base, currentAmount: 400 }, today).label).toBe('On Track');
    expect(getGoalStatus({ ...base, currentAmount: 399 }, today).label).toBe('Needs Attention');
  });
});

describe('saving suggestions', () => {
  test('calculates a practical weekly amount before a future deadline', () => {
    expect(getSavingsSuggestion({ currentAmount: 500, targetAmount: 1000, deadline: '2026-08-09' }, today)).toBe(
      'Save about RM 125.00 per week to reach this goal by 9 Aug 2026.',
    );
  });

  test('never suggests payments that miss the target or are RM 0.00', () => {
    const suggest = (currentAmount: number, targetAmount: number, deadline: string) => getSavingsSuggestion({ currentAmount, targetAmount, deadline }, today);
    expect(suggest(99.99, 100, '2026-08-02')).toBe('Save RM 0.01 by 2 Aug 2026 to reach this goal.');
    expect(suggest(0, 100, '2026-08-02')).toBe('Save about RM 33.34 per week, with RM 33.32 as the last payment, to reach this goal by 2 Aug 2026.');
    expect(suggest(0, 50, '2026-07-15')).toBe('Save RM 50.00 by 15 Jul 2026 to reach this goal.');
    // Whatever the amount and the time, the payments add up to exactly what is left.
    for (const sen of [1, 2, 3, 7, 99, 100, 101, 9_999, 123_457]) {
      for (let weeks = 1; weeks <= 9; weeks += 1) {
        const text = suggest(0, sen / 100, new Date(Date.UTC(2026, 6, 12 + weeks * 7)).toISOString().slice(0, 10));
        const [first, last = first] = [...text.matchAll(/RM ([\d,.]+\d)/g)].map((match) => Math.round(Number(match[1].replace(/,/g, '')) * 100));
        const payments = text.startsWith('Save about') ? Math.ceil(sen / first) : 1;
        expect(first * (payments - 1) + last, text).toBe(sen);
        expect(payments, text).toBeLessThanOrEqual(weeks);
        expect(Math.min(first, last), text).toBeGreaterThan(0);
      }
    }
  });

  test('handles reached, due-today, overdue, and legacy no-deadline goals', () => {
    expect(getSavingsSuggestion({ currentAmount: 1000, targetAmount: 1000, deadline: today }, today)).toBe(
      'Goal reached. Keep these savings set aside for their intended purpose.',
    );
    expect(getSavingsSuggestion({ currentAmount: 750, targetAmount: 1000, deadline: today }, today)).toBe(
      'RM 250.00 remains to reach this goal today.',
    );
    expect(getSavingsSuggestion({ currentAmount: 750, targetAmount: 1000, deadline: '2026-07-11' }, today)).toBe(
      'RM 250.00 remains and the deadline has passed. Choose a new deadline or revise your contribution plan.',
    );
    expect(getSavingsSuggestion({ currentAmount: 750, targetAmount: 1000, deadline: null }, today)).toBe(
      'RM 250.00 remains. Set a deadline to calculate a weekly saving amount.',
    );
  });
});

describe('two versions of one goal', () => {
  const goal = { id: 'g', user_id: 'u', name: 'Laptop', target_amount: 100, current_amount: 10, deadline: null, created_at: '', updated_at: '1' };

  test('finds what the user changed, and always includes what was asked before', () => {
    expect(changedGoalFields(goal, { name: ' Laptop ', target_amount: 100.001, deadline: '' })).toEqual({});
    expect(changedGoalFields(goal, { name: 'Trip', target_amount: 100.01, deadline: today })).toEqual({ name: 'Trip', target_amount: 100.01, deadline: today });
    expect(changedGoalFields(goal, goal, ['target_amount'])).toEqual({ target_amount: 100 });
  });

  test('says what a newer version changed', () => {
    expect(describeGoalChanges(goal, { ...goal, target_amount: 150, current_amount: 60 })).toBe('Target: RM 150.00. Saved: RM 60.00.');
    expect(describeGoalChanges({ ...goal, deadline: today }, goal)).toBe('Deadline: none.');
    expect(describeGoalChanges(goal, { ...goal, updated_at: '2' })).toBe('Its contribution history was changed.');
  });

  test('judges edits by the last one the user asked for', () => {
    const now = { ...goal, target_amount: 150 };
    expect(lostChanges(now, [{ target_amount: 100 }, { target_amount: 150 }])).toBeNull();
    expect(lostChanges(now, [{ target_amount: 150 }, { target_amount: 150 }])).toBeNull();
    expect(lostChanges(now, [])).toBeNull();
    // The first one won, but the user had changed their mind.
    const wanted = { target_amount: 100, deadline: null };
    // The deadline already matches, so the draft only needs the target.
    expect(lostChanges(now, [{ target_amount: 150 }, wanted])).toEqual({ target_amount: 100 });
    expect(describeSavedValues(now, wanted)).toBe('The goal says now: Target: RM 150.00. Deadline: none. It was changed first, or changed again since.');
  });

  test('trusts a milestone only when this contribution alone explains the new total', () => {
    const contribution = { id: 7, goal_id: 'g', amount: 20.1, contributed_on: today, note: null, created_at: '' };
    const after = { goal: { ...goal, current_amount: 30.1 }, contributions: [contribution], isConsistent: true };
    const step = { before: goal, contribution };
    expect(confirmedStep(step, after)).toBe(true);
    expect(confirmedStep(step, { ...after, isConsistent: false })).toBe(false);
    expect(confirmedStep(step, { ...after, contributions: [] })).toBe(false);
    expect(confirmedStep(step, { ...after, goal: { ...after.goal, target_amount: 99 } })).toBe(false);
    expect(confirmedStep(step, { ...after, goal: { ...after.goal, current_amount: 31 } })).toBe(false);
  });
});
