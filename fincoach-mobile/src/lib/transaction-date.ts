/** Financial dates follow Malaysia time, independently of the phone's timezone. */
export function malaysiaToday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kuala_Lumpur', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function isTransactionDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Material's Android calendar represents calendar days at UTC midnight. */
export function transactionDateForPicker(value: string, today: string, android: boolean): Date {
  const day = isTransactionDate(value) && value <= today ? value : today;
  return new Date(`${day}T00:00:00${android ? '.000Z' : ''}`);
}

export function transactionDateFromPicker(date: Date, android: boolean): string {
  if (android) return date.toISOString().slice(0, 10);
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// Saves whose date the database compares with its own "today".
const DATE_CHECKED_SAVE = /\/rest\/v1\/(?:transactions|savings_contributions|rpc\/restore_financial_backup_v\d+)(?:\?|$)/;

/** The database clock runs on UTC, eight hours behind Malaysia, so until 8 AM it
 * refuses today's date as a future one. Asking for Malaysia time on these saves
 * makes its "today" match the app's. Nothing in the database itself changes. */
export function withMalaysiaDay(send: typeof fetch): typeof fetch {
  return (input, init) => {
    const method = init?.method?.toUpperCase();
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if ((method !== 'POST' && method !== 'PATCH') || !DATE_CHECKED_SAVE.test(url)) return send(input, init);
    const headers = new Headers(init?.headers);
    headers.append('Prefer', 'timezone=Asia/Kuala_Lumpur');
    return send(input, { ...init, headers });
  };
}
