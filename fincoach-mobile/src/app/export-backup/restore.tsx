import { MaterialIcons } from '@expo/vector-icons';
import { router, useFocusEffect, useNavigation } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BackupCard, formatBackupDate } from '@/components/export-backup/export-backup-components';
import { AppText as Text } from '@/components/ui/app-text';
import { appDialog } from '@/components/ui/app-dialog';
import { authColors, authFont } from '@/constants/auth-theme';
import { downloadAndValidateBackup, repairMissingAttachments } from '@/lib/backup-orchestrator';
import { removeReplacedPhotos } from '@/lib/backup-repair';
import { formatExportBackupError } from '@/lib/export-backup-domain';
import { deleteBackup, downloadBackupObject, fetchBackups, fetchBackupSourceData, restoreFinancialBackup, RestoreOutcomeUnknownError, updateBackupRecord } from '@/lib/export-backup';
import { useAuth } from '@/lib/auth-context';
import type { BackupRecord, FinancialBackupDocument } from '@/lib/types';
import { backupCounts } from '@/lib/backup-v2-domain';

export default function RestoreBackupScreen() {
  const insets = useSafeAreaInsets();
  const { refreshProfile, session } = useAuth();
  const userId = session?.user.id;
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const navigation = useNavigation();
  // Refs, not state, so a fast second tap is blocked before the next render.
  const busy = useRef<'previewing' | 'restoring' | 'deleting' | null>(null);

  // Leaving mid-restore would hide its result, so Back waits until it finishes.
  useEffect(() => navigation.addListener('beforeRemove', (event) => {
    if (busy.current === 'restoring') event.preventDefault();
  }), [navigation]);

  const load = useCallback(async (refresh = false) => {
    if (!userId) return;
    if (refresh) setRefreshing(true);
    else setLoading(true);
    try {
      const history = await fetchBackups(userId, 100);
      // Retry interrupted deletion; tombstones never become restore candidates.
      for (const record of history.filter(item => item.cleanup_warning === 'Deletion pending')) {
        await deleteBackup(record).catch(() => undefined);
      }
      const records = history.filter((record) => record.status === 'completed' && Boolean(record.storage_path) &&
        record.cleanup_warning !== 'Deletion pending');
      setBackups(records);
      setSelectedId((current) => records.some((record) => record.id === current) ? current : records[0]?.id ?? null);
    } catch (error) {
      appDialog.open('Could not load backups', formatExportBackupError(error, 'Check your connection and retry.'));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [userId]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));

  async function confirmRestore() {
    const selected = backups.find((backup) => backup.id === selectedId);
    if (!selected || !userId || busy.current || !selected.storage_path) return;
    busy.current = 'previewing';
    setPreviewing(true);
    try {
    const blob = await downloadBackupObject(selected.storage_path);
    const document = await downloadAndValidateBackup(selected, userId, undefined, blob);
    const counts = backupCounts(document.data);
    const summary = `${formatBackupDate(document.createdAt)}\n` +
      `${counts.transactions} transactions · ${counts.monthlyBudgets} monthly budgets · ${counts.categoryLimits} category limits\n` +
      `${counts.savingsGoals} savings goals · ${counts.savingsContributions} contributions\n` +
      `${counts.customCategories} custom categories · ${counts.userCategories} tracked categories\n` +
      `${counts.reports} reports · ${counts.reminders} reminders · ${counts.alerts} alerts\n` +
      `${counts.profile} profile · ${counts.notificationPreferences} notification settings\n` +
      (document.schemaVersion === 2 ? `${document.attachments.length} saved attachments` :
        'Legacy backup: record completeness cannot be verified; attachment files were not saved.') +
      '\n\nRestoring will replace your current financial data with this backup. Records added afterward will be removed. Current privacy choices are preserved.';
    appDialog.open(
      'Replace current financial data?',
      summary,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Restore backup', style: 'destructive', onPress: () => void executeRestore(selected, document) },
      ],
    );
    } catch (error) {
      appDialog.open('Backup preview unavailable', formatExportBackupError(error, 'Check your connection and retry.'));
    } finally {
      if (busy.current === 'previewing') busy.current = null;
      setPreviewing(false);
    }
  }

  async function executeRestore(selected: BackupRecord, document: FinancialBackupDocument) {
    if (!userId || busy.current || !selected.storage_path) return;
    busy.current = 'restoring';
    setRestoring(true);
    let committed = false;
    try {
      // Remembered so the photos this restore replaces can be tidied up afterwards.
      const before = document.schemaVersion === 2 ? await fetchBackupSourceData(userId).catch(() => null) : null;
      await updateBackupRecord(selected.id, userId, { last_restore_status: 'processing' });
      await restoreFinancialBackup(selected.id, document);
      committed = true;
      // Upkeep only: if it fails, the restore itself is still complete.
      if (document.schemaVersion === 1) {
        // Old-format backups saved only links to photos, so repair any link whose photo is already gone.
        await repairMissingAttachments(userId).catch((error) => {
          console.warn('Missing photos will be repaired at the next backup.', error);
        });
      } else if (before) {
        await removeReplacedPhotos(userId, before, document).catch((error) => {
          console.warn('The replaced photos were left in storage.', error);
        });
      }
      await refreshProfile();
      await load(true);
      busy.current = null;
      appDialog.open('Restore completed', 'Your financial records were restored. Saved attachments are available from their restored records.', [
        { text: 'OK', onPress: () => router.back() },
      ]);
    } catch (error) {
      if (committed) {
        appDialog.open('Restore completed', 'Your data was restored. Reopen this screen to refresh the displayed data.');
      } else if (error instanceof RestoreOutcomeUnknownError) {
        await load(true);
        appDialog.open('Restore status unconfirmed', error.message);
      } else {
        await updateBackupRecord(selected.id, userId, { last_restore_status: 'failed' }).catch(() => undefined);
        appDialog.open('Restore blocked', formatExportBackupError(error, 'The backup could not be restored.'));
      }
    } finally {
      if (busy.current === 'restoring') busy.current = null;
      setRestoring(false);
    }
  }

  function confirmDelete(record: BackupRecord) {
    if (busy.current) return;
    appDialog.open('Delete cloud backup?', 'This permanently deletes the selected backup file and its history record.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          if (busy.current) return;
          busy.current = 'deleting';
          try {
            await deleteBackup(record);
            await load(true);
          } catch (error) {
            appDialog.open('Delete failed', formatExportBackupError(error, 'The backup could not be deleted.'));
          } finally {
            if (busy.current === 'deleting') busy.current = null;
          }
        },
      },
    ]);
  }

  return (
    <View style={styles.screen}>
      <View style={[styles.topBar, { paddingTop: insets.top + 8 }]}>
        <Pressable accessibilityLabel="Go back" hitSlop={8} onPress={() => busy.current !== 'restoring' && router.back()} style={styles.roundButton}>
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
        <Text style={styles.sectionTitle}>Available backups</Text>
        {loading ? (
          <View style={styles.state}><ActivityIndicator color={authColors.primary} /><Text style={styles.stateText}>Loading private cloud backups…</Text></View>
        ) : backups.length === 0 ? (
          <View style={styles.state}>
            <MaterialIcons name="cloud-off" size={30} color={authColors.onSurfaceVariant} />
            <Text style={styles.stateTitle}>No completed backups</Text>
            <Text style={styles.stateText}>Create a manual backup first, or leave automatic backup enabled.</Text>
          </View>
        ) : backups.map((backup) => (
          <BackupCard key={backup.id} backup={backup} selected={backup.id === selectedId} onSelect={() => setSelectedId(backup.id)} onDelete={() => confirmDelete(backup)} />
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
