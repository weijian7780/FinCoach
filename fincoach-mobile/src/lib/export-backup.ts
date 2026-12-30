import { isBackupRunning } from '@/lib/backup-activity';
import { DELETION_PENDING, isDefinitiveDatabaseError, normalizeExportContents, normalizeExportSelection } from '@/lib/export-backup-domain';
import { fetchAllRows } from '@/lib/pagination';
import { monthKeysForRange } from '@/lib/report-domain';
import { supabase } from '@/lib/supabase';
import type {
  BackupRecord,
  BackupSourceData,
  BackupType,
  DataExportRecord,
  ExportContentType,
  ExportSelection,
  ExportSourceData,
  FinancialBackupDocument,
  FinancialBackupDocumentV2,
  MonthlyBudget,
  Profile,
  Report,
  RestoreFinancialBackupResult,
  SavingsGoal,
  TransactionWithCategory,
} from '@/lib/types';
import { withoutLateCopies } from '@/lib/unseen-saves';

type QueryResult = { data: unknown; error: unknown; count?: number | null };

type ExportBackupQuery = PromiseLike<QueryResult> & {
  delete: () => ExportBackupQuery;
  eq: (column: string, value: unknown) => ExportBackupQuery;
  gte: (column: string, value: unknown) => ExportBackupQuery;
  in: (column: string, values: unknown[]) => ExportBackupQuery;
  insert: (value: Record<string, unknown> | Record<string, unknown>[]) => ExportBackupQuery;
  is: (column: string, value: unknown) => ExportBackupQuery;
  limit: (value: number) => ExportBackupQuery;
  lte: (column: string, value: unknown) => ExportBackupQuery;
  maybeSingle: () => Promise<QueryResult>;
  order: (column: string, options: Record<string, unknown>) => ExportBackupQuery;
  range: (from: number, to: number) => ExportBackupQuery;
  select: (...args: unknown[]) => ExportBackupQuery;
  single: () => Promise<QueryResult>;
  update: (value: Record<string, unknown>) => ExportBackupQuery;
};

type StorageBucket = {
  upload: (
    path: string,
    body: ArrayBuffer,
    options: { contentType: string; upsert: boolean },
  ) => Promise<QueryResult>;
  download: (path: string) => Promise<QueryResult>;
  remove: (paths: string[]) => Promise<QueryResult>;
  list: (prefix: string, options: { limit: number; offset: number }) => Promise<QueryResult>;
};

export type ExportBackupDataClient = {
  from: (table: string) => ExportBackupQuery;
  storage: { from: (bucket: string) => StorageBucket };
  rpc: (name: string, params: Record<string, unknown>) => Promise<QueryResult>;
};

const defaultClient = supabase as unknown as ExportBackupDataClient;
export { defaultClient as defaultExportBackupClient };
const backupBucket = 'financial-backups';

function throwIfError(error: unknown) {
  if (error) throw error;
}

function requireRow<T>(data: unknown, message: string) {
  if (!data) throw new Error(message);
  return data as T;
}

export async function createDataExport(
  userId: string,
  selection: ExportSelection,
  fileName: string,
  client: ExportBackupDataClient = defaultClient,
) {
  const { data, error } = await client
    .from('data_exports')
    .insert({
      user_id: userId,
      format: selection.format,
      status: 'pending',
      file_name: fileName,
      date_from: selection.startDate,
      date_to: selection.endDate,
    })
    .select('*')
    .single();
  throwIfError(error);
  return requireRow<DataExportRecord>(data, 'The export record was not returned.');
}

export async function saveExportContents(
  exportId: string,
  contents: ExportContentType[],
  client: ExportBackupDataClient = defaultClient,
) {
  const payload = normalizeExportContents(contents).map((contentType) => ({
    export_id: exportId,
    content_type: contentType,
  }));
  const { error } = await client.from('export_contents').insert(payload);
  throwIfError(error);
}

export async function updateDataExport(
  exportId: string,
  userId: string,
  updates: Partial<Pick<DataExportRecord, 'status' | 'file_size_bytes' | 'completed_at'>>,
  client: ExportBackupDataClient = defaultClient,
) {
  let query = client
    .from('data_exports')
    .update(updates)
    .eq('id', exportId)
    .eq('user_id', userId);
  // A completed export can never turn into a failed one.
  if (updates.status === 'failed') query = query.in('status', ['pending', 'processing']);
  const { data, error } = await query.select('*').single();
  throwIfError(error);
  return requireRow<DataExportRecord>(data, 'The export record could not be updated.');
}

/** Marks the export completed. If the reply is lost, the stored record tells whether it was. */
export async function completeDataExport(
  exportId: string,
  userId: string,
  fileSize: number | null,
  client: ExportBackupDataClient = defaultClient,
) {
  try {
    await updateDataExport(exportId, userId, {
      status: 'completed',
      file_size_bytes: fileSize,
      completed_at: new Date().toISOString(),
    }, client);
  } catch (error) {
    if (isDefinitiveDatabaseError(error)) throw error;
    let stored: Pick<DataExportRecord, 'status'> | null = null;
    try {
      const reply = await client.from('data_exports').select('status').eq('id', exportId).eq('user_id', userId).maybeSingle();
      stored = reply.data as Pick<DataExportRecord, 'status'> | null;
    } catch { /* Still unknown, so the first error stands. */ }
    if (stored?.status !== 'completed') throw error;
  }
}

/** One request shows one moment, but several can mix records from before and after a change. Then
 * everything is read again, and it is used only when two full reads in a row are the same. */
export async function fetchExportSourceData(
  userId: string,
  selection: ExportSelection,
  client: ExportBackupDataClient = defaultClient,
): Promise<ExportSourceData> {
  let before = await readExportSections(userId, selection, client);
  if (before.requests <= 1) return before.source;
  for (let tries = 0; tries < 2; tries += 1) {
    const after = await readExportSections(userId, selection, client);
    if (JSON.stringify(after.source) === JSON.stringify(before.source)) return after.source;
    before = after;
  }
  throw new Error('Your records changed while they were being exported, so no file was made. Please try again.');
}

async function readExportSections(userId: string, selection: ExportSelection, client: ExportBackupDataClient) {
  selection = normalizeExportSelection(selection);
  const months = monthKeysForRange(selection.startDate, selection.endDate);
  if (!months.length) throw new Error('The export period is invalid.');
  const firstMonth = months[0];
  const lastMonth = months[months.length - 1];
  const endOfSelectedDay = `${selection.endDate}T23:59:59.999+08:00`;
  // Only read the sections the user chose; the rest stay empty and are never written.
  const wants = (content: ExportContentType) => selection.contents.includes(content);
  const none = async <T,>(): Promise<T[]> => [];
  let requests = 0;
  const allRows = <T extends { id: string | number }>(query: () => ExportBackupQuery) =>
    fetchAllRows<T>(() => { requests += 1; return query(); });

  const [transactions, monthlyBudgets, categoryLimits, savingsGoals, reports] =
    await Promise.all([
      !wants('transaction') ? none<TransactionWithCategory>() : allRows<TransactionWithCategory>(() =>
        client
          .from('transactions')
          .select('*, category:categories(*)', { count: 'exact' })
          .eq('user_id', userId)
          .gte('transaction_date', selection.startDate)
          .lte('transaction_date', selection.endDate)
          .order('transaction_date', { ascending: true }).order('id', { ascending: true }),
      ),
      !wants('budget') ? none<MonthlyBudget>() : allRows<MonthlyBudget>(() =>
        client
          .from('monthly_budgets')
          .select('*', { count: 'exact' })
          .eq('user_id', userId)
          .gte('month', firstMonth)
          .lte('month', lastMonth)
          .order('month', { ascending: true }).order('id', { ascending: true }),
      ),
      !wants('budget') ? none<ExportSourceData['categoryLimits'][number]>() : allRows<ExportSourceData['categoryLimits'][number]>(() =>
        client
          .from('budgets')
          .select('*, category:categories(name)', { count: 'exact' })
          .eq('user_id', userId)
          .gte('month', firstMonth)
          .lte('month', lastMonth)
          .order('month', { ascending: true }).order('id', { ascending: true }),
      ),
      !wants('savings') ? none<SavingsGoal>() : allRows<SavingsGoal>(() =>
        client
          .from('savings_goals')
          .select('*', { count: 'exact' })
          .eq('user_id', userId)
          .order('created_at', { ascending: true }).order('id', { ascending: true }),
      ),
      !wants('report') ? none<Report>() : allRows<Report>(() =>
        client
          .from('reports')
          .select('*', { count: 'exact' })
          .eq('user_id', userId)
          .gte('generated_at', `${selection.startDate}T00:00:00+08:00`)
          .lte('generated_at', endOfSelectedDay)
          .order('generated_at', { ascending: true }).order('id', { ascending: true }),
      ),
    ]);
  const source: ExportSourceData = { transactions: await withoutLateCopies(userId, transactions), monthlyBudgets, categoryLimits, savingsGoals, reports };
  return { source, requests };
}

export async function fetchBackupSourceData(
  userId: string,
  client: ExportBackupDataClient = defaultClient,
  backupId?: string,
): Promise<BackupSourceData> {
  const { data, error } = await client.rpc('financial_backup_snapshot_v2', {
    backup_record_id: backupId ?? null,
  });
  throwIfError(error);
  const source = requireRow<BackupSourceData>(data, 'The complete backup snapshot was not returned.');
  if (source.profile && source.profile.id !== userId) throw new Error('Backup snapshot owner mismatch.');
  return source;
}

export async function completeFinancialBackup(
  backupId: string, document: FinancialBackupDocumentV2, path: string,
  size: number, checksum: string, client: ExportBackupDataClient = defaultClient,
) {
  const { data, error } = await client.rpc('complete_financial_backup_v2', {
    backup_record_id: backupId, document, object_path: path, object_size: size, checksum,
  });
  throwIfError(error);
  return requireRow<BackupRecord>(data, 'The completed backup record was not returned.');
}

export async function createBackupRecord(
  userId: string,
  type: BackupType,
  fileName: string,
  client: ExportBackupDataClient = defaultClient,
) {
  const { data, error } = await client
    .from('backups')
    .insert({
      user_id: userId,
      backup_type: type,
      status: 'pending',
      file_name: fileName,
      schema_version: 1,
    })
    .select('*')
    .single();
  throwIfError(error);
  return requireRow<BackupRecord>(data, 'The backup record was not returned.');
}

export async function updateBackupRecord(
  backupId: string,
  userId: string,
  updates: Partial<BackupRecord>,
  client: ExportBackupDataClient = defaultClient,
) {
  // Progress is written only while the backup is unfinished, and notes only once it is completed.
  // A late write can then never bring back a backup that is being deleted.
  const isProgress = 'status' in updates || 'storage_path' in updates;
  const { data, error } = await client
    .from('backups')
    .update(updates)
    .eq('id', backupId)
    .eq('user_id', userId)
    .in('status', isProgress ? ['pending', 'processing'] : ['completed'])
    .select('*')
    .single();
  // PGRST116: no such row.
  if ((error as { code?: string } | null)?.code === 'PGRST116') throw new Error('This backup changed or is no longer available.');
  throwIfError(error);
  return requireRow<BackupRecord>(data, 'The backup record could not be updated.');
}

/** The record as it is now, or null when it no longer exists. */
export async function fetchBackup(
  backupId: string,
  userId: string,
  client: ExportBackupDataClient = defaultClient,
) {
  const { data, error } = await client.from('backups').select('*').eq('id', backupId).eq('user_id', userId).maybeSingle();
  throwIfError(error);
  return data as BackupRecord | null;
}

export async function fetchBackups(
  userId: string,
  _limit = 50,
  client: ExportBackupDataClient = defaultClient,
) {
  return fetchAllRows<BackupRecord>(() =>
    client
      .from('backups')
      .select('*', { count: 'exact' })
      .eq('user_id', userId)
      .order('created_at', { ascending: false }).order('id', { ascending: false }),
  );
}

export async function uploadBackupObject(
  path: string,
  bytes: ArrayBuffer,
  client: ExportBackupDataClient = defaultClient,
) {
  const { data, error } = await client.storage.from(backupBucket).upload(path, bytes, {
    contentType: 'application/json',
    upsert: false,
  });
  throwIfError(error);
  return requireRow<{ path: string }>(data, 'The backup object was not returned.');
}

export async function downloadBackupObject(
  path: string,
  client: ExportBackupDataClient = defaultClient,
) {
  const { data, error } = await client.storage.from(backupBucket).download(path);
  throwIfError(error);
  return requireRow<Blob>(data, 'The backup object could not be downloaded.');
}

export async function removeBackupObject(path: string, client: ExportBackupDataClient = defaultClient) {
  const { error } = await client.storage.from(backupBucket).remove([path]);
  throwIfError(error);
}

/** Deletes this backup whatever its status is, so only for a backup chosen by the user, by the
 * keep-five rule, or by the attempt that made it. */
export async function deleteBackup(
  record: BackupRecord,
  client: ExportBackupDataClient = defaultClient,
) {
  // A durable tombstone prevents restore from offering partially removed files.
  const begun = await client.rpc('begin_financial_backup_delete_v2', { backup_record_id: record.id });
  throwIfError(begun.error);
  await finishBackupDeletion(record, client);
}

/** Removes the files, then the record, of a backup already marked as being deleted. Can be repeated. */
export async function finishBackupDeletion(
  record: BackupRecord,
  client: ExportBackupDataClient = defaultClient,
) {
  // Keep lifecycle code out of module initialization to avoid a circular import.
  const { removeBackupAttachmentCopies } = await import('./backup-attachments');
  await removeBackupAttachmentCopies(record.user_id, record.id, client);
  if (record.storage_path) {
    const { error: storageError } = await client.storage
      .from(backupBucket)
      .remove([record.storage_path]);
    throwIfError(storageError);
  }
  const { error } = await client
    .from('backups')
    .delete()
    .eq('id', record.id)
    .eq('user_id', record.user_id)
    .eq('cleanup_warning', DELETION_PENDING);
  throwIfError(error);
}

export async function fetchAutoBackupEnabled(
  userId: string,
  client: ExportBackupDataClient = defaultClient,
) {
  const { data, error } = await client
    .from('profiles')
    .select('auto_backup_enabled')
    .eq('id', userId)
    .maybeSingle();
  throwIfError(error);
  return (data as Pick<Profile, 'auto_backup_enabled'> | null)?.auto_backup_enabled ?? true;
}

export async function updateAutoBackupEnabled(
  userId: string,
  enabled: boolean,
  client: ExportBackupDataClient = defaultClient,
) {
  const { data, error } = await client
    .from('profiles')
    .update({ auto_backup_enabled: enabled, updated_at: new Date().toISOString() })
    .eq('id', userId)
    .select('auto_backup_enabled')
    .single();
  throwIfError(error);
  return requireRow<Pick<Profile, 'auto_backup_enabled'>>(
    data,
    'The backup preference could not be updated.',
  ).auto_backup_enabled;
}

export class RestoreOutcomeUnknownError extends Error {
  constructor() {
    super('The server reply was lost, so this restore may or may not have finished. Check your records, then review this backup again. The review shows whether the last restore was completed.');
    this.name = 'RestoreOutcomeUnknownError';
  }
}

export async function restoreFinancialBackup(
  backupId: string,
  document: FinancialBackupDocument,
  client: ExportBackupDataClient = defaultClient,
  /** The records in use now. A report PDF this backup already restored is then used again. */
  current: BackupSourceData | null = null,
) {
  const { validateBackupDocument } = await import('./export-backup-domain');
  validateBackupDocument(document, document.userId);
  // Compare authoritative server history if a reply is lost after commit.
  const before = await client.from('backups').select('last_restored_at').eq('id', backupId).eq('user_id', document.userId).maybeSingle();
  throwIfError(before.error);
  const prepared = document.schemaVersion === 2
    ? await (await import('./backup-attachments')).prepareRestoreAttachments(backupId, document, client, undefined, current)
    : null;
  try {
  const { data, error } = await client.rpc(document.schemaVersion === 2 ? 'restore_financial_backup_v2' : 'restore_financial_backup_v1', {
    payload: document,
    backup_record_id: backupId,
    ...(prepared ? { restored_paths: prepared.paths } : {}),
  });
  throwIfError(error);
  return requireRow<RestoreFinancialBackupResult>(data, 'The restore result was not returned.');
  } catch (error) {
    // A network timeout has an unknown commit outcome. Do not delete files that
    // may now be referenced by a committed restore; database errors roll back.
    if (isDefinitiveDatabaseError(error)) {
      if (prepared) await prepared.cleanup();
      throw error;
    }
    try {
      const after = await client.from('backups').select('last_restore_status,last_restored_at')
        .eq('id', backupId).eq('user_id', document.userId).maybeSingle();
      const current = after.data as Pick<BackupRecord, 'last_restore_status' | 'last_restored_at'> | null;
      const previous = before.data as Pick<BackupRecord, 'last_restored_at'> | null;
      if (!after.error && current?.last_restore_status === 'completed' && current.last_restored_at &&
        current.last_restored_at !== previous?.last_restored_at) {
        return (await import('./backup-v2-domain')).backupCounts(document.data);
      }
    } catch { /* An unreachable server cannot establish a commit outcome. */ }
    throw new RestoreOutcomeUnknownError();
  }
}

// A backup that still looks unfinished may be running on another phone, which cannot be seen from
// here. No request can still be travelling after a day, so only then is it taken as abandoned.
const abandonedAfterMs = 24 * 60 * 60 * 1000;

/** Marks one unfinished backup for deletion, unless it completed or changed since it was listed.
 * The condition and the mark are a single database step, so a backup that finishes at the same
 * moment is either marked first and cannot complete, or completes first and is left alone. */
async function claimStaleBackup(record: BackupRecord, cutoffIso: string, client: ExportBackupDataClient) {
  const failed = record.status === 'failed';
  const before = failed ? cutoffIso : new Date(Date.parse(cutoffIso) - abandonedAfterMs).toISOString();
  if (Date.parse(record.created_at) > Date.parse(before)) return null;
  const { data, error } = await client
    .from('backups')
    .update({ status: 'failed', cleanup_warning: DELETION_PENDING })
    .eq('id', record.id)
    .eq('user_id', record.user_id)
    .in('status', failed ? ['failed'] : ['pending', 'processing'])
    .lte('created_at', before)
    .select('*');
  throwIfError(error);
  const claimed = (data ?? []) as BackupRecord[];
  return claimed.length === 1 ? claimed[0] : null;
}

export async function reconcileStaleRecords(
  userId: string,
  cutoffIso: string,
  client: ExportBackupDataClient = defaultClient,
) {
  const exportResult = await client
    .from('data_exports')
    .update({ status: 'failed' })
    .eq('user_id', userId)
    .in('status', ['pending', 'processing'])
    .lte('created_at', cutoffIso);
  throwIfError(exportResult.error);
  // Failed and abandoned backups are removed, so that their full server snapshot copy and any
  // uploaded files do not accumulate. This list is only a set of candidates.
  const stale = await client
    .from('backups')
    .select('*')
    .eq('user_id', userId)
    .in('status', ['pending', 'processing', 'failed'])
    .lte('created_at', cutoffIso)
    .order('created_at', { ascending: true })
    .limit(50);
  throwIfError(stale.error);
  // One record that cannot be deleted must not stop the others being cleaned up.
  let firstError: unknown = null;
  for (const record of (stale.data ?? []) as BackupRecord[]) {
    if (isBackupRunning(record.id)) continue;
    try {
      // If the reply is lost, the files stay and the next cleanup finds the marked record.
      const claimed = await claimStaleBackup(record, cutoffIso, client);
      if (claimed) await finishBackupDeletion(claimed, client);
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError) throw firstError;
}
