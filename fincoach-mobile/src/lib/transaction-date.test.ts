import { createClient } from '@supabase/supabase-js';
import { describe, expect, test, vi } from 'vitest';

import { isTransactionDate, malaysiaToday, transactionDateForPicker, transactionDateFromPicker, withMalaysiaDay } from './transaction-date';

describe('transaction calendar dates', () => {
  test('rolls today over at midnight in Malaysia rather than UTC', () => {
    expect(malaysiaToday(new Date('2026-09-21T15:59:59Z'))).toBe('2026-09-21');
    expect(malaysiaToday(new Date('2026-09-21T16:00:00Z'))).toBe('2026-09-22');
    expect(malaysiaToday(new Date('2026-12-31T16:00:00Z'))).toBe('2027-01-01');
  });

  test('rejects impossible extracted dates and accepts leap days', () => {
    expect(isTransactionDate('2026-02-29')).toBe(false);
    expect(isTransactionDate('2024-02-29')).toBe(true);
    expect(isTransactionDate('2026-13-01')).toBe(false);
    expect(isTransactionDate('')).toBe(false);
  });

  test('opens missing, invalid and future dates on today', () => {
    for (const value of ['', 'not a date', '2026-02-30', '2026-09-23']) {
      expect(transactionDateForPicker(value, '2026-09-22', true).toISOString()).toBe('2026-09-22T00:00:00.000Z');
    }
  });

  test('round-trips Android UTC calendar days without a timezone shift', () => {
    for (const day of ['2024-02-29', '2026-01-01', '2026-09-22']) {
      const nativeDate = transactionDateForPicker(day, '2026-09-22', true);
      expect(nativeDate.toISOString()).toBe(`${day}T00:00:00.000Z`);
      expect(transactionDateFromPicker(nativeDate, true)).toBe(day);
    }
  });

  test('round-trips local calendar components on other platforms', () => {
    const nativeDate = transactionDateForPicker('2026-09-22', '2026-09-22', false);
    expect(nativeDate.getDate()).toBe(22);
    expect(transactionDateFromPicker(nativeDate, false)).toBe('2026-09-22');
  });
});

describe('saves dated today between midnight and 8 AM', () => {
  function client() {
    const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const supabase = createClient('https://project.supabase.test', 'a-publishable-key-for-tests', {
      auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: withMalaysiaDay(send) },
    });
    const prefer = () => new Headers(send.mock.calls[0][1]?.headers).get('Prefer') ?? '';
    return { supabase, prefer };
  }

  test('asks the database for Malaysia time on every date it checks', async () => {
    const saves: ((supabase: ReturnType<typeof client>['supabase']) => PromiseLike<unknown>)[] = [
      (db) => db.from('transactions').insert({ transaction_date: '2026-12-25' }).select('*').single(),
      (db) => db.from('transactions').update({ transaction_date: '2026-12-25' }).eq('id', 'a').select('*').single(),
      (db) => db.from('savings_contributions').insert({ contributed_on: '2026-12-25' }).select('*').single(),
      (db) => db.rpc('restore_financial_backup_v2', { payload: {} }),
      (db) => db.rpc('restore_financial_backup_v1', { payload: {} }),
    ];
    for (const save of saves) {
      const { supabase, prefer } = client();
      await save(supabase);
      expect(prefer()).toContain('timezone=Asia/Kuala_Lumpur');
    }
  });

  test('keeps the other request preferences', async () => {
    const { supabase, prefer } = client();
    await supabase.from('transactions').insert({ transaction_date: '2026-12-25' }).select('*').single();
    expect(prefer()).toContain('return=representation');
  });

  test('leaves reads, deletes and every other table alone', async () => {
    const others: ((supabase: ReturnType<typeof client>['supabase']) => PromiseLike<unknown>)[] = [
      (db) => db.from('transactions').select('*'),
      (db) => db.from('transactions').delete().eq('id', 'a'),
      (db) => db.from('reminders').insert({ due_at: '2026-12-25T00:00:00Z' }).select('*').single(),
      (db) => db.from('profiles').update({ full_name: 'A' }).eq('id', 'a'),
      (db) => db.rpc('save_budget_month', {}),
    ];
    for (const request of others) {
      const { supabase, prefer } = client();
      await request(supabase);
      expect(prefer()).not.toContain('timezone');
    }
  });
});
