import { MaterialIcons } from '@expo/vector-icons';
import { router, useFocusEffect, useNavigation } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BackupCard, formatBackupDate } from '@/components/export-backup/export-backup-components';
import { AppText as Text } from '@/components/ui/app-text';
import { appDialog } from '@/components/ui/app-dialog';
import { authColors, authFont } from '@/constants/auth-theme';
import { BackupBusyError, runBackupJob } from '@/lib/backup-activity';
import { downloadAndValidateBackup, repairMissingAttachments } from '@/lib/backup-orchestrator';
import { explainMissingFiles, removeReplacedPhotos } from '@/lib/backup-repair';
import { DELETION_PENDING, formatExportBackupError } from '@/lib/export-backup-domain';
import { deleteBackup, downloadBackupObject, fetchBackup, fetchBackups, fetchBackupSourceData, finishBackupDeletion, restoreFinancialBackup, RestoreOutcomeUnknownError, updateBackupRecord } from '@/lib/export-backup';
import { currentSignIn } from '@/lib/export-files';
import { markRestored } from '@/lib/savings-attempts';
import { useAuth } from '@/lib/auth-context';
import type { BackupRecord, FinancialBackupDocument } from '@/lib/types';
import { backupCounts } from '@/lib/backup-v2-domain';

/** `backups` is null until the list was read once. `outdated` means the latest read failed. */
type History = { userId: string; backups: BackupRecord[] | null; outdated: boolean };
/** One look at one backup. Its restore button works only while this is still the open review. */
type Review = { backupId: string };

const canRestore = (record: BackupRecord) =>
  record.status === 'completed' && Boolean(record.storage_path) && record.cleanup_warning !== DELETION_PENDING;

/** What is known about earlier restores of this backup. "Processing" alone proves nothing: the
 * attempt may have finished, failed or never arrived. */
function describeLastRestore(record: BackupRecord) {
  const completed = record.last_restored_at ? `Last completed restore of this backup: ${formatBackupDate(record.last_restored_at)}.` : '';
  if (record.last_restore_status === 'processing') {
    return `The latest restore attempt was not confirmed. ${completed || 'No completed restore of this backup is recorded.'} Check your records before you restore again.`;
  }
  if (record.last_restore_status === 'failed') return `The latest restore attempt failed. ${completed}`.trim();
  return completed;
}

const RESTORED = 'Your financial records were restored. Saved attachments are available from their restored records.';

/** An old-format backup saved only links, so its files may be gone. */
async function describeRestoredFiles(userId: string) {
  try {
    const missing = await repairMissingAttachments(userId);
    if (!missing.length) return RESTORED;
    return `Your financial records were restored, but something is missing: ${explainMissingFiles(missing)} New backups wait until this is solved.`;
  } catch (error) {
    console.warn('Missing photos will be repaired at the next backup.', error);
    return 'Your financial records were restored, but their attached files could not be checked. The next backup checks them again.';
  }
}

export default function RestoreBackupScreen() {
  const insets = useSafeAreaInsets();
  const { refreshProfile, session } = useAuth();
  const userId = session?.user.id;
  const [history, setHistory] = useState<History | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const navigation = useNavigation();
  // Refs, not state, so a fast second tap is blocked before the next render.
  const busy = useRef<'previewing' | 'restoring' | 'deleting' | null>(null);
  const review = useRef<Review | null>(null);
  // Goes up with every read of the list. Only the newest one may change the screen.
  const historyRead = useRef(0);
  const shown = history?.userId === userId ? history : null;
  const backups = shown?.backups ?? [];

  // Leaving mid-restore would hide its result, so Back waits until it finishes.
  useEffect(() => navigation.addListener('beforeRemove', (event) => {
    if (busy.current === 'restoring') event.preventDefault();
  }), [navigation]);

  /** A download still on its way, or a question still open, can no longer restore anything. */
  const closeReview = useCallback(() => {
    review.current = null;
    if (busy.current !== 'previewing') return;
    busy.current = null;
    setPreviewing(false);
  }, []);

  /** Returns the backups that can be restored, or null when they could not be read. */
  const load = useCallback(async (refresh = false, reportError = true) => {
    if (!userId) return null;
    const read = ++historyRead.current;
    const isNewest = () => read === historyRead.current;
    const signIn = currentSignIn();
    if (refresh) setRefreshing(true);
    else setLoading(true);
    try {
      const latest = await fetchBackups(userId, 100);
      // Retry interrupted deletion; tombstones never become restore candidates.
      for (const record of latest.filter(item => item.cleanup_warning === DELETION_PENDING)) {
        await finishBackupDeletion(record).catch(() => undefined);
      }
      const records = latest.filter(canRestore);
      if (!isNewest()) return records;
      setHistory({ userId, backups: records, outdated: false });
      setSelectedId((current) => records.some((record) => record.id === current) ? current : records[0]?.id ?? null);
      if (review.current && !records.some((record) => record.id === review.current?.backupId)) closeReview();
      return records;
    } catch (error) {
      if (!isNewest()) return null;
      setHistory((current) => ({ userId, backups: current?.userId === userId ? current.backups : null, outdated: true }));
      if (reportError && currentSignIn() === signIn) appDialog.open('Could not load backups', formatExportBackupError(error, 'Check your connection and retry.'));
      return null;
    } finally {
      if (isNewest()) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [closeReview, userId]);

  // Leaving the screen or changing account ends an open review.
  useFocusEffect(useCallback(() => {
    void load();
    return closeReview;
  }, [closeReview, load]));

  function select(backupId: string) {
    if (busy.current === 'restoring') return;
    if (review.current?.backupId !== backupId) closeReview();
    setSelectedId(backupId);
  }

  async function confirmRestore() {
    if (!selectedId || !userId || busy.current) return;
    const opened: Review = { backupId: selectedId };
    review.current = opened;
    busy.current = 'previewing';
    setPreviewing(true);
    const isOpen = () => review.current === opened;
    try {
    // Read again, because the list may be older than the last restore or deletion.
    const selected = await fetchBackup(selectedId, userId);
    if (!isOpen()) return;
    if (!selected || !canRestore(selected)) throw new Error('This backup is no longer available. Pull down to refresh the list.');
    const blob = await downloadBackupObject(selected.storage_path!);
    const document = await downloadAndValidateBackup(selected, userId, undefined, blob);
    if (!isOpen()) return;
    const counts = backupCounts(document.data);
    const lastRestore = describeLastRestore(selected);
    const summary = `${formatBackupDate(document.createdAt)}\n` +
      `${counts.transactions} transactions · ${counts.monthlyBudgets} monthly budgets · ${counts.categoryLimits} category limits\n` +
      `${counts.savingsGoals} savings goals · ${counts.savingsContributions} contributions\n` +
      `${counts.customCategories} custom categories · ${counts.userCategories} tracked categories\n` +
      `${counts.reports} reports · ${counts.reminders} reminders · ${counts.alerts} alerts\n` +
      `${counts.profile} profile · ${counts.notificationPreferences} notification settings\n` +
      (document.schemaVersion === 2 ? `${document.attachments.length} saved attachments` :
        'Legacy backup: record completeness cannot be verified; attachment files were not saved.') +
      (lastRestore ? `\n\n${lastRestore}` : '') +
      '\n\nRestoring will replace your current financial data with this backup. Records added afterward will be removed. Current privacy choices are preserved.';
    appDialog.open(
      'Replace current financial data?',
      summary,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Restore backup', style: 'destructive', onPress: () => void executeRestore(opened, selected, document) },
      ],
    );
    } catch (error) {
      if (isOpen()) appDialog.open('Backup preview unavailable', formatExportBackupError(error, 'Check your connection and retry.'));
    } finally {
      // After closeReview a newer preview may be running, which is not this one's to end.
      if (isOpen() && busy.current === 'previewing') {
        busy.current = null;
        setPreviewing(false);
      }
    }
  }

  async function executeRestore(opened: Review, reviewed: BackupRecord, document: FinancialBackupDocument) {
    if (!userId || busy.current || review.current !== opened) return;
    // One confirmation is good for one restore.
    review.current = null;
    busy.current = 'restoring';
    setRestoring(true);
    const signIn = currentSignIn();
    const isSameSignIn = () => currentSignIn() === signIn;
    let started = false;
    let committed = false;
    let result = RESTORED;
    try {
      await runBackupJob(userId, async () => {
        const current = await fetchBackup(reviewed.id, userId);
        if (!current || !canRestore(current) || current.storage_path !== reviewed.storage_path || current.checksum_sha256 !== reviewed.checksum_sha256) {
          throw new Error('This backup changed or is no longer available. Nothing was replaced. Pull down to refresh the list.');
        }
        if (current.last_restored_at !== reviewed.last_restored_at || current.last_restore_status !== reviewed.last_restore_status) {
          throw new Error('Another restore of this backup ran after you opened this review. Nothing was replaced now. Review it again to see the result.');
        }
        // Remembered so the photos this restore replaces can be tidied up afterwards.
        const before = document.schemaVersion === 2 ? await fetchBackupSourceData(userId).catch(() => null) : null;
        if (!isSameSignIn()) return;
        started = true;
        await updateBackupRecord(reviewed.id, userId, { last_restore_status: 'processing' });
        await restoreFinancialBackup(reviewed.id, document, undefined, before);
        committed = true;
        await markRestored(userId);
        // Upkeep only: if it fails, the restore itself is still complete.
        if (document.schemaVersion === 1) {
          result = await describeRestoredFiles(userId);
        } else if (before) {
          await removeReplacedPhotos(userId, before, document).catch((error) => {
            console.warn('The replaced photos were left in storage.', error);
          });
        }
      });
      if (!isSameSignIn()) return;
      await refreshProfile();
      await load(true);
      if (!isSameSignIn()) return;
      busy.current = null;
      appDialog.open('Restore completed', result, [
        { text: 'OK', onPress: () => router.back() },
      ]);
    } catch (error) {
      const isUnknown = error instanceof RestoreOutcomeUnknownError;
      if (isUnknown) await markRestored(userId);
      if (started && !committed && !isUnknown) await updateBackupRecord(reviewed.id, userId, { last_restore_status: 'failed' }).catch(() => undefined);
      if (!isSameSignIn()) return;
      if (committed) {
        appDialog.open('Restore completed', 'Your data was restored. Reopen this screen to refresh the displayed data.');
      } else if (isUnknown) {
        // Never tried again by itself: a second restore would remove records added after the first.
        await load(true, false);
        if (isSameSignIn()) appDialog.open('Restore status unconfirmed', error.message);
      } else {
        appDialog.open('Restore blocked', formatExportBackupError(error, 'The backup could not be restored.'));
      }
    } finally {
      if (busy.current === 'restoring') busy.current = null;
      setRestoring(false);
    }
  }

  /** Takes a backup off the list at once, without waiting for the list to be read again. */
  function removeFromList(backupId: string) {
    setHistory((current) => current?.backups ? { ...current, backups: current.backups.filter((backup) => backup.id !== backupId) } : current);
    setSelectedId((current) => current === backupId ? null : current);
  }

  async function executeDelete(record: BackupRecord) {
    if (busy.current || !userId) return;
    closeReview();
    busy.current = 'deleting';
    const signIn = currentSignIn();
    try {
      await runBackupJob(userId, () => deleteBackup(record));
      removeFromList(record.id);
      if (currentSignIn() === signIn) await load(true);
    } catch (error) {
      if (currentSignIn() !== signIn) return;
      if (!(error instanceof BackupBusyError)) {
        // Its files may be partly gone, so it stays hidden until the list shows that it is intact.
        removeFromList(record.id);
        const records = await load(true, false);
        // Deleted after all, or marked for deletion and finished later.
        if (records && !records.some((backup) => backup.id === record.id)) return;
        if (currentSignIn() !== signIn) return;
      }
      appDialog.open('Delete failed', formatExportBackupError(error, 'The backup could not be deleted.'));
    } finally {
      if (busy.current === 'deleting') busy.current = null;
    }
  }

  function confirmDelete(record: BackupRecord) {
    if (busy.current) return;
    appDialog.open('Delete cloud backup?', 'This permanently deletes the selected backup file and its history record.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => executeDelete(record) },
    ]);
  }

  function goBack() {
    if (busy.current === 'restoring') return;
    closeReview();
    router.back();
  }

  return (
    <View style={styles.screen}>
      <View style={[styles.topBar, { paddingTop: insets.top + 8 }]}>
        <Pressable accessibilityLabel="Go back" hitSlop={8} onPress={goBack} style={styles.roundButton}>
          <MaterialIcons name="arrow-back" size={24} color={authColors.onSurface} />
        </Pressable>
        <Text style={styles.heading}>Restore from backup</Text>
        <View style={styles.roundButton} />
      </View>
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 110, gap: 12 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} tintColor={authColors.primary} />}>
        <View style={styles.warning}>
          <MaterialIcons name="warning-amber" size={23} color="#8A4B00" />
          <Text style={styles.warningText}>Restoring will replace your current data with the selected backup.</Text>
        </View>
        <Text style={styles.sectionTitle}>{shown?.outdated && backups.length ? 'Available backups (could not be refreshed)' : 'Available backups'}</Text>
        {loading ? (
          <View style={styles.state}><ActivityIndicator color={authColors.primary} /><Text style={styles.stateText}>Loading private cloud backups…</Text></View>
        ) : backups.length === 0 ? (
          <View style={styles.state}>
            <MaterialIcons name="cloud-off" size={30} color={authColors.onSurfaceVariant} />
            <Text style={styles.stateTitle}>{shown?.outdated ? 'Backups could not be loaded' : 'No completed backups'}</Text>
            <Text style={styles.stateText}>{shown?.outdated ? 'Pull down to try again.' : 'Create a manual backup first, or leave automatic backup enabled.'}</Text>
          </View>
        ) : backups.map((backup) => (
          <BackupCard key={backup.id} backup={backup} selected={backup.id === selectedId} onSelect={() => select(backup.id)} onDelete={() => confirmDelete(backup)} />
        ))}
      </ScrollView>
      <View style={[styles.bottomBar, { paddingBottom: insets.bottom + 14 }]}>
        <Pressable disabled={!selectedId || restoring || previewing} onPress={() => void confirmRestore()} style={[styles.restoreButton, (!selectedId || restoring || previewing) && styles.disabled]}>
          {restoring || previewing ? <ActivityIndicator color={authColors.onPrimary} /> : <MaterialIcons name="restore" size={21} color={authColors.onSurface} />}
          <Text style={styles.restoreText}>{restoring ? 'Verifying and restoring…' : previewing ? 'Loading backup preview…' : 'Review selected backup'}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: authColors.surface },
  topBar: { minHeight: 64, paddingHorizontal: 20, paddingBottom: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  roundButton: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  heading: { fontFamily: authFont.semibold, fontSize: 18, color: authColors.onSurface },
  warning: { padding: 15, borderRadius: 17, flexDirection: 'row', alignItems: 'flex-start', gap: 10, backgroundColor: '#FFF3E0', borderWidth: StyleSheet.hairlineWidth, borderColor: '#F2C078' },
  warningText: { flex: 1, fontFamily: authFont.semibold, fontSize: 13, lineHeight: 19, color: '#6C3B00' },
  sectionTitle: { marginTop: 8, fontFamily: authFont.bold, fontSize: 18, color: authColors.onSurface },
  state: { padding: 28, borderRadius: 20, alignItems: 'center', gap: 9, backgroundColor: authColors.surfaceContainerLowest, borderWidth: StyleSheet.hairlineWidth, borderColor: authColors.outlineVariant },
  stateTitle: { fontFamily: authFont.semibold, fontSize: 16, color: authColors.onSurface },
  stateText: { fontFamily: authFont.regular, fontSize: 13, lineHeight: 19, textAlign: 'center', color: authColors.onSurfaceVariant },
  bottomBar: { position: 'absolute', left: 0, right: 0, bottom: 0, paddingHorizontal: 20, paddingTop: 12, backgroundColor: authColors.surface, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: authColors.outlineVariant },
  restoreButton: { minHeight: 52, borderRadius: 18, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9, backgroundColor: authColors.primary },
  restoreText: { fontFamily: authFont.bold, fontSize: 15, color: authColors.onPrimary },
  disabled: { opacity: 0.5 },
});
