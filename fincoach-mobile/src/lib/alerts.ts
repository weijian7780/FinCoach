import { normalizeReminderTime } from './alerts-domain';
import { supabase } from './supabase';
import type {
  AlertRecord,
  AlertWriteInput,
  BillReminder,
  NotificationPreferences,
  NotificationPreferencesUpdate,
} from './types';

type QueryResult = { data: unknown; error: unknown; count?: number | null };

type AlertQuery = PromiseLike<QueryResult> & {
  delete: () => AlertQuery;
  eq: (column: string, value: unknown) => AlertQuery;
  insert: (value: Record<string, unknown>) => AlertQuery;
  is: (column: string, value: unknown) => AlertQuery;
  limit: (count: number) => AlertQuery;
  maybeSingle: () => Promise<QueryResult>;
  order: (column: string, options: Record<string, unknown>) => AlertQuery;
  select: (columns?: string, options?: Record<string, unknown>) => AlertQuery;
  single: () => Promise<QueryResult>;
  update: (value: Record<string, unknown>) => AlertQuery;
  upsert: (value: Record<string, unknown>, options?: Record<string, unknown>) => AlertQuery;
};

type FunctionResult = { data: unknown; error: unknown };

export type AlertDataClient = {
  from: (table: string) => AlertQuery;
  functions: {
    invoke: (name: string, options: { body: Record<string, unknown>; signal?: AbortSignal }) => Promise<FunctionResult>;
  };
};

const defaultClient = supabase as unknown as AlertDataClient;

export const DEFAULT_NOTIFICATION_PREFERENCES = {
  budget_enabled: true,
  savings_enabled: true,
  savings_lead_days: 7,
  savings_reminder_time: '09:00',
  savings_milestones_enabled: true,
  spending_enabled: true,
  spending_frequency: 'weekly' as const,
  spending_weekday: 1,
  spending_reminder_time: '20:00',
  bills_enabled: true,
  default_bill_lead_days: 3,
  default_bill_reminder_time: '09:00',
  timezone: 'Asia/Kuala_Lumpur',
};

function throwIfError(error: unknown): void {
  if (error) throw error;
}

function requireRow<T>(data: unknown, message: string): T {
  if (!data) throw new Error(message);
  return data as T;
}

export async function fetchNotificationPreferences(
  userId: string,
  client: AlertDataClient = defaultClient,
): Promise<NotificationPreferences | null> {
  const { data, error } = await client
    .from('notification_preferences')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();
  throwIfError(error);
  return data as NotificationPreferences | null;
}

export async function ensureNotificationPreferences(
  userId: string,
  client: AlertDataClient = defaultClient,
): Promise<NotificationPreferences> {
  const existing = await fetchNotificationPreferences(userId, client);
  if (existing) return existing;

  const { data, error } = await client
    .from('notification_preferences')
    .insert({ user_id: userId, ...DEFAULT_NOTIFICATION_PREFERENCES })
    .select('*')
    .single();
  // Another part of the app, or another phone, made them at the same moment.
  const winner = isUniqueViolation(error) ? await fetchNotificationPreferences(userId, client) : null;
  if (winner) return winner;
  throwIfError(error);
  return requireRow<NotificationPreferences>(
    data,
    'Notification settings were created but no row was returned.',
  );
}

/** True when the saved settings already say this. The database writes a time as "09:00:00". */
function hasSettings(saved: NotificationPreferences, wanted: NotificationPreferencesUpdate): boolean {
  const plain = (value: unknown) => (typeof value === 'string' ? normalizeReminderTime(value) ?? value : value);
  return Object.entries(wanted).every(([key, value]) => plain(saved[key as keyof NotificationPreferences]) === plain(value));
}

/** These settings of a row. How often and on which day are one choice: with one of them comes the other. */
function pickSettings(row: NotificationPreferencesUpdate, names: string[]): NotificationPreferencesUpdate {
  const schedule = ['spending_frequency', 'spending_weekday'];
  const whole = names.some((name) => schedule.includes(name)) ? [...names, ...schedule] : names;
  return Object.fromEntries(whole.map((name) => [name, row[name as keyof NotificationPreferencesUpdate]]));
}

/** The answers that differ from the settings the user started with, to save only what they changed. */
export function changedSettings(opened: NotificationPreferences, answers: NotificationPreferencesUpdate): NotificationPreferencesUpdate {
  const names = Object.keys(answers) as (keyof NotificationPreferencesUpdate)[];
  return pickSettings(answers, names.filter((name) => answers[name] !== opened[name]));
}

export type SettingsSaveResult =
  | { status: 'saved'; settings: NotificationPreferences }
  /** `latest` are the settings as they are now, when they could be read. */
  | { status: 'failed'; latest?: NotificationPreferences };

/** Saves only these settings, for somebody who was looking at `seen`. A change that another phone
 * made to other settings is kept. One to these settings is never replaced: the user has not seen it. */
export async function saveNotificationPreferences(
  seen: NotificationPreferences,
  updates: NotificationPreferencesUpdate,
  { client = defaultClient, stillOpen = () => true }: { client?: AlertDataClient; stillOpen?: () => boolean } = {},
): Promise<SettingsSaveResult> {
  let latest = seen;
  let mayHaveArrived = false;
  for (let attempt = 1; ; attempt += 1) {
    const { data, error } = await client
      .from('notification_preferences')
      .update(updates)
      .eq('user_id', seen.user_id)
      .eq('updated_at', latest.updated_at)
      .select('*')
      .maybeSingle();
    if (data) return { status: 'saved', settings: data as NotificationPreferences };
    // A code is an answer of the database, so it refused this.
    if (error && typeof error === 'object' && 'code' in error && error.code) return { status: 'failed' };
    mayHaveArrived ||= Boolean(error);

    const saved = await ensureNotificationPreferences(seen.user_id, client).catch(() => undefined);
    if (!saved) return { status: 'failed' };
    if (hasSettings(saved, updates)) return { status: 'saved', settings: saved };
    // After a lost answer a new version can mean that this did arrive and somebody took it back.
    const isTheirs = mayHaveArrived ? saved.updated_at !== latest.updated_at : !hasSettings(saved, pickSettings(seen, Object.keys(updates)));
    if (isTheirs || attempt === 2 || !stillOpen()) return { status: 'failed', latest: saved };
    latest = saved;
  }
}

export async function fetchReminders(
  userId: string,
  client: AlertDataClient = defaultClient,
): Promise<BillReminder[]> {
  const { data, error } = await client
    .from('reminders')
    .select('*')
    .eq('user_id', userId)
    .order('next_trigger_at', { ascending: true, nullsFirst: false })
    .order('due_at', { ascending: true });
  throwIfError(error);
  return (data ?? []) as BillReminder[];
}

export async function fetchReminder(
  reminderId: string,
  userId: string,
  client: AlertDataClient = defaultClient,
): Promise<BillReminder | null> {
  const { data, error } = await client
    .from('reminders')
    .select('*')
    .eq('id', reminderId)
    .eq('user_id', userId)
    .maybeSingle();
  throwIfError(error);
  return data as BillReminder | null;
}

export async function fetchAlerts(
  userId: string,
  client: AlertDataClient = defaultClient,
  limit = 100,
): Promise<AlertRecord[]> {
  const { data, error } = await client
    .from('alerts')
    .select('*')
    .eq('user_id', userId)
    .is('dismissed_at', null)
    .order('created_at', { ascending: false })
    .limit(limit);
  throwIfError(error);
  return (data ?? []) as AlertRecord[];
}

export async function fetchUnreadAlertCount(
  userId: string,
  client: AlertDataClient = defaultClient,
): Promise<number> {
  const { count, error } = await client
    .from('alerts')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .is('read_at', null)
    .is('dismissed_at', null);
  throwIfError(error);
  return count ?? 0;
}

export async function markAlertRead(
  alertId: string,
  userId: string,
  client: AlertDataClient = defaultClient,
): Promise<void> {
  const { error } = await client
    .from('alerts')
    .update({ read_at: new Date().toISOString() })
    .eq('id', alertId)
    .eq('user_id', userId);
  throwIfError(error);
}

/** Marks the alert of a tapped notification as read and returns it, or null when this account has none. */
export async function readTappedAlert(
  alertId: string,
  userId: string,
  client: AlertDataClient = defaultClient,
): Promise<AlertRecord | null> {
  const { data, error } = await client
    .from('alerts')
    .update({ read_at: new Date().toISOString() })
    .eq('id', alertId)
    .eq('user_id', userId)
    .select('*')
    .maybeSingle();
  throwIfError(error);
  return data as AlertRecord | null;
}

export async function markAllAlertsRead(
  userId: string,
  client: AlertDataClient = defaultClient,
): Promise<void> {
  const { error } = await client
    .from('alerts')
    .update({ read_at: new Date().toISOString() })
    .eq('user_id', userId)
    .is('read_at', null)
    .is('dismissed_at', null);
  throwIfError(error);
}

export async function dismissAlert(
  alertId: string,
  userId: string,
  client: AlertDataClient = defaultClient,
): Promise<void> {
  const timestamp = new Date().toISOString();
  const { error } = await client
    .from('alerts')
    .update({ read_at: timestamp, dismissed_at: timestamp })
    .eq('id', alertId)
    .eq('user_id', userId);
  throwIfError(error);
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === '23505');
}

export async function createIdempotentAlert(
  userId: string,
  input: AlertWriteInput,
  client: AlertDataClient = defaultClient,
): Promise<AlertRecord> {
  const { data, error } = await client
    .from('alerts')
    .insert({ user_id: userId, ...input })
    .select('*')
    .single();

  if (!error) {
    return requireRow<AlertRecord>(data, 'Alert was created but no row was returned.');
  }
  if (!isUniqueViolation(error)) throw error;

  const { data: existing, error: lookupError } = await client
    .from('alerts')
    .select('*')
    .eq('user_id', userId)
    .eq('dedupe_key', input.dedupe_key)
    .maybeSingle();
  throwIfError(lookupError);
  return requireRow<AlertRecord>(existing, 'The existing alert could not be loaded.');
}

type DeviceRegistrationResponse = {
  active: boolean;
  lastSeenAt?: string;
};

async function invokeDeviceAction(
  body: Record<string, unknown>,
  client: AlertDataClient,
  signal?: AbortSignal,
): Promise<DeviceRegistrationResponse> {
  const { data, error } = await client.functions.invoke('register-device', { body, signal });
  throwIfError(error);
  return requireRow<DeviceRegistrationResponse>(data, 'Device registration returned no result.');
}

export function registerDevice(
  expoPushToken: string,
  platform: 'android' | 'ios',
  deviceName: string | null,
  client: AlertDataClient = defaultClient,
  signal?: AbortSignal,
): Promise<DeviceRegistrationResponse> {
  return invokeDeviceAction(
    { action: 'register', expoPushToken, platform, deviceName },
    client,
    signal,
  );
}

export function refreshDeviceRegistration(
  expoPushToken: string,
  client: AlertDataClient = defaultClient,
  signal?: AbortSignal,
): Promise<DeviceRegistrationResponse> {
  return invokeDeviceAction({ action: 'refresh', expoPushToken }, client, signal);
}

export function deactivateDevice(
  expoPushToken: string,
  client: AlertDataClient = defaultClient,
): Promise<DeviceRegistrationResponse> {
  return invokeDeviceAction({ action: 'deactivate', expoPushToken }, client);
}
