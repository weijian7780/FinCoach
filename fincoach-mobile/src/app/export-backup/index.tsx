import { MaterialIcons } from '@expo/vector-icons';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Switch, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ActionCard, formatBackupDate, SectionHeading } from '@/components/export-backup/export-backup-components';
import { ExportSheet } from '@/components/export-backup/export-sheet';
import { AppText as Text } from '@/components/ui/app-text';
import { appDialog } from '@/components/ui/app-dialog';
import { authColors, authFont } from '@/constants/auth-theme';
import { holdAutomaticBackup, readBlockedBackup, runBackupJob, type BlockedBackup } from '@/lib/backup-activity';
import { performCloudBackup, removeLostPhotoLinks } from '@/lib/backup-orchestrator';
import { canUnlink, explainRemovedLinks, explainWaiting, MissingFilesError, UnconfirmedRemovalError, type RemovedLinks, type UnrecoveredFile } from '@/lib/backup-repair';
import {
  completeDataExport,
  createDataExport,
  fetchBackups,
  fetchExportSourceData,
  reconcileStaleRecords,
  saveExportContents,
  updateAutoBackupEnabled,
  updateDataExport,
} from '@/lib/export-backup';
import {
  buildExportCsv,
  buildExportHtml,
  createExportFileName,
  createExportPreset,
  formatExportBackupError as errorMessage,
  normalizeExportSelection,
} from '@/lib/export-backup-domain';
import { currentSignIn, finishExport, removeCachedExport, setCurrentExport, writeCsvExport, writeNamedPdfExport, type CurrentGeneratedExport } from '@/lib/export-files';
import { useAuth } from '@/lib/auth-context';
import type { BackupRecord, ExportFormat, ExportSelection } from '@/lib/types';

/** `backups` is null until the history was read once. `outdated` means the latest read failed. */
type History = { userId: string; backups: BackupRecord[] | null; outdated: boolean };
/** A tap on the switch. `savedAt` is when it was saved, on the clock that stamps profile changes. */
type AutoBackupChoice = { userId: string; enabled: boolean; savedAt?: string };

/** The export was left behind: the user went to another screen or signed out. */
class ExportLeftError extends Error {}

/** Asks about one photo that is gone for good. Only a tap on "Remove link" answers yes. */
function askToUnlink(file: UnrecoveredFile, number: number, total: number): Promise<boolean> {
  const isReceipt = file.bucket === 'receipts';
  const what = file.record[0].toUpperCase() + file.record.slice(1);
  return appDialog.open(
    isReceipt ? 'Remove the link to this photo?' : 'Remove the link to this picture?',
    `${what} is gone, and none of your backups holds a copy.\n\n${isReceipt
      ? 'You can remove only the link to the photo. The transaction, its amount and its receipt items stay. Or keep the link and scan the receipt again from the transaction.'
      : 'You can remove only the link to the picture. The category stays and shows its normal icon. Or keep the link and choose another picture for it.'
    }\n\n${total > 1
      ? `This is question ${number} of ${total}. No link is removed unless you agree to all of them, because a new backup needs every file to be solved.`
      : 'No new backup can be made until this is solved.'}`,
    [{ text: 'Keep link', style: 'cancel' }, { text: 'Remove link', style: 'destructive' }],
  );
}

/** The backup did not finish after the user had agreed to let go of lost photos. Tells first what
 * happened to those links, because that part is not undone. */
function unfinishedAfterRemoval(links: RemovedLinks, cause: unknown) {
  const reason = cause instanceof UnconfirmedRemovalError ? '' : errorMessage(cause);
  const why = !reason || /network request failed|failed to fetch|timed? ?out|aborted/i.test(reason) ? 'Check your connection and try again.' : reason;
  return new Error(`${explainRemovedLinks(links)} The backup could not finish. ${why}`);
}

export default function ExportBackupScreen() {
  const insets = useSafeAreaInsets();
  const { profile, refreshProfile, session } = useAuth();
  const userId = session?.user.id;
  const [sheetFormat, setSheetFormat] = useState<ExportFormat | null>(null);
  const [generating, setGenerating] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [history, setHistory] = useState<History | null>(null);
  // Goes up with every read of the history. Only the newest one may change the screen.
  const historyRead = useRef(0);
  const [blocked, setBlocked] = useState<BlockedBackup | null>(null);
  const isInView = useRef(false);
  const runningExport = useRef<object | null>(null);
  const backingUpRef = useRef(false);
  // Switch taps are saved one at a time, and only the newest tap is written.
  const preferenceQueue = useRef<Promise<void>>(Promise.resolve());
  const preferenceTap = useRef(0);
  // The last confirmed save, for when a newer tap cannot be saved.
  const savedChoice = useRef<AutoBackupChoice | null>(null);
  const [choice, setChoice] = useState<AutoBackupChoice | null>(null);

  // A tap shows at once and counts until the reloaded profile includes it. From then on the
  // profile decides again, so a later change on another phone is shown too.
  const isSaved = choice?.savedAt !== undefined && profile?.id === choice.userId && (
    profile.auto_backup_enabled === choice.enabled || Date.parse(profile.updated_at) > Date.parse(choice.savedAt)
  );
  if (choice && (choice.userId !== userId || isSaved)) setChoice(null);
  const autoBackup = choice?.enabled ?? profile?.auto_backup_enabled ?? true;

  // An export belongs to this visit of this account.
  useEffect(() => () => { runningExport.current = null; }, [userId]);

  const load = useCallback(async (refresh = false) => {
    if (!userId) return;
    const read = ++historyRead.current;
    if (refresh) setRefreshing(true);
    try {
      // Cleanup is maintenance: if it fails, the user's real backup history must still load.
      try {
        await reconcileStaleRecords(userId, new Date(Date.now() - 15 * 60 * 1000).toISOString());
      } catch (error) {
        console.warn('Unfinished export and backup records could not be cleaned up yet.', error);
      }
      const waiting = await readBlockedBackup(userId);
      if (read === historyRead.current) setBlocked(waiting);
      const latest = await fetchBackups(userId, 20);
      if (read === historyRead.current) setHistory({ userId, backups: latest, outdated: false });
    } catch (error) {
      console.warn('Export and backup history could not be loaded.', error);
      if (read !== historyRead.current) return;
      setHistory((current) => ({ userId, backups: current?.userId === userId ? current.backups : null, outdated: true }));
    } finally {
      if (read === historyRead.current) setRefreshing(false);
    }
  }, [userId]);

  useFocusEffect(useCallback(() => {
    isInView.current = true;
    void load();
    return () => { isInView.current = false; };
  }, [load]));

  const initialSelection = useMemo<ExportSelection>(() => {
    // Worked out each time the sheet opens, so an app left open into a new month starts on that month.
    const preset = createExportPreset('current_month');
    return {
      format: sheetFormat ?? 'csv',
      startDate: preset.startDate,
      endDate: preset.endDate,
      contents: ['transaction', 'budget', 'savings'],
    };
  }, [sheetFormat]);
  const shown = history?.userId === userId ? history : null;
  const lastBackup = shown?.backups?.find((backup) => backup.status === 'completed');
  const lastBackupText = lastBackup
    ? `Last backup: ${formatBackupDate(lastBackup.completed_at ?? lastBackup.created_at)}${shown?.outdated ? ' (could not be refreshed)' : ''}`
    : !shown ? 'Checking your last backup…'
      : shown.outdated ? 'Your last backup could not be checked. Pull down to try again.'
        : 'No completed cloud backup yet.';
  const blockedText = blocked && autoBackup ? `\n${explainWaiting(blocked)}` : '';

  async function generateExport(chosen: ExportSelection) {
    // A ref, not state, so a fast second tap is blocked before the next render.
    if (!userId || runningExport.current) return;
    const running = {};
    runningExport.current = running;
    setGenerating(true);
    const signIn = currentSignIn();
    // Once the user has left, this export may only clean up its own file and record.
    const isWanted = () => runningExport.current === running && currentSignIn() === signIn;
    const stopIfLeft = () => { if (!isWanted()) throw new ExportLeftError(); };
    const selection = normalizeExportSelection(chosen);
    let exportId: string | null = null;
    let generatedUri: string | null = null;
    let held: CurrentGeneratedExport;
    try {
      const fileName = createExportFileName(selection);
      const record = await createDataExport(userId, selection, fileName);
      exportId = record.id;
      stopIfLeft();
      await saveExportContents(record.id, selection.contents);
      await updateDataExport(record.id, userId, { status: 'processing' });
      const source = await fetchExportSourceData(userId, selection);
      stopIfLeft();
      const job = { ownerId: userId, exportId: record.id };
      const generated = selection.format === 'csv'
        ? writeCsvExport(job, fileName, buildExportCsv(source, selection))
        : await writeNamedPdfExport(job, fileName, buildExportHtml(source, selection));
      generatedUri = generated.uri;
      stopIfLeft();
      await completeDataExport(record.id, userId, generated.size);
      stopIfLeft();
      held = { ...generated, ...job, fileName, format: selection.format };
      setCurrentExport(held);
    } catch (error) {
      // A file of financial data must not stay in the cache when the export did not finish.
      if (generatedUri) {
        try {
          removeCachedExport(generatedUri);
        } catch (removeError) {
          console.warn('An unfinished export file could not be removed from the cache.', removeError);
        }
      }
      // Changes nothing when the export was already recorded as completed.
      if (exportId) await updateDataExport(exportId, userId, { status: 'failed' }).catch(() => undefined);
      if (isWanted()) appDialog.open('Export failed', errorMessage(error));
      return;
    } finally {
      if (runningExport.current === running) {
        runningExport.current = null;
        setGenerating(false);
      }
    }
    setSheetFormat(null);
    try {
      router.push('/export-backup/success' as never);
    } catch (error) {
      // The export itself worked and stays recorded as completed; only its page did not open.
      console.warn('The export page could not be opened.', error);
      finishExport(held);
      appDialog.open('Export could not be opened', 'Your export was created, but its page did not open, so the temporary file was removed. Please generate the export again.');
    }
  }

  /** Backs up. When only lost photos stand in the way, it asks about each of them, and removes the
   * links after the last yes. Null when the user keeps one and so nothing was removed. When it fails
   * after a yes, the error tells which links are gone. The next try asks only about the others. */
  async function backUpAskingAboutLostPhotos(owner: string, isSameSignIn: () => boolean): Promise<BackupRecord | null> {
    // Null until the user has agreed to something.
    let links: RemovedLinks | null = null;
    for (;;) {
      try {
        return await performCloudBackup(owner, 'manual');
      } catch (error) {
        const files = error instanceof MissingFilesError ? error.files : [];
        // The question belongs to this screen. Elsewhere the message alone explains it.
        const canAsk = () => isInView.current && isSameSignIn();
        // Another missing file would still block the backup, so letting go of a photo gains nothing.
        if (!files.length || !files.every(canUnlink) || !canAsk()) throw links ? unfinishedAfterRemoval(links, error) : error;
        const before: number = links?.removed ?? 0;
        const total = before + files.length;
        for (const [index, file] of files.entries()) {
          if (await askToUnlink(file, index + 1, files.length) && canAsk()) continue;
          if (!before) return null;
          throw unfinishedAfterRemoval({ removed: before, unknown: 0, total }, new Error('Another missing photo still needs your answer.'));
        }
        links = { removed: before, unknown: 0, total };
        // When something changed meanwhile, nothing is removed and the next try shows what is left.
        const result = await runBackupJob(owner, () => removeLostPhotoLinks(owner, files))
          .catch((failure: unknown) => ({ removed: 0, unknown: 0, failure }));
        links = { removed: before + result.removed, unknown: result.unknown, total };
        if (result.failure) throw unfinishedAfterRemoval(links, result.failure);
      }
    }
  }

  async function createManualBackup() {
    // A ref, not state, so a fast second tap cannot start a second backup.
    if (!userId || backingUpRef.current) return;
    backingUpRef.current = true;
    setBackingUp(true);
    const signIn = currentSignIn();
    const isSameSignIn = () => currentSignIn() === signIn;
    try {
      const completed = await backUpAskingAboutLostPhotos(userId, isSameSignIn);
      if (!completed || !isSameSignIn()) return;
      // Shown even when the history cannot be read again right now.
      setHistory((current) => {
        const known = current?.userId === userId ? current : { backups: null, outdated: true };
        return { ...known, userId, backups: [completed, ...(known.backups ?? []).filter((backup) => backup.id !== completed.id)] };
      });
      await load(true);
      if (isSameSignIn()) appDialog.open('Backup completed', 'Your financial records and attached receipts, reports and category images were saved to your private cloud backup.');
    } catch (error) {
      if (isSameSignIn()) appDialog.open('Backup failed', errorMessage(error));
    } finally {
      backingUpRef.current = false;
      setBackingUp(false);
    }
  }

  function changeAutoBackup(enabled: boolean) {
    if (!userId) return;
    const owner = userId;
    const tap = ++preferenceTap.current;
    // "Off" counts from the tap on, also for a backup that is about to start.
    const release = enabled ? null : holdAutomaticBackup(owner);
    setChoice({ userId: owner, enabled });
    preferenceQueue.current = preferenceQueue.current.then(async () => {
      // A newer tap is waiting, so this older choice is never written.
      if (tap !== preferenceTap.current) return;
      try {
        const savedAt = new Date().toISOString();
        const saved = await updateAutoBackupEnabled(owner, enabled);
        savedChoice.current = { userId: owner, enabled: saved, savedAt };
        if (tap === preferenceTap.current) setChoice(savedChoice.current);
      } catch (error) {
        if (tap === preferenceTap.current) {
          setChoice(savedChoice.current);
          appDialog.open('Could not update preference', errorMessage(error));
        }
        return;
      }
      // The choice is already saved; a failed profile refresh must not undo it on screen.
      try {
        await refreshProfile();
      } catch (error) {
        console.warn('The saved backup preference could not be reloaded.', error);
      }
    }).finally(() => release?.());
  }

  return (
    <View style={styles.screen}>
      <View style={[styles.topBar, { paddingTop: insets.top + 8 }]}>
        <Pressable accessibilityLabel="Go back" hitSlop={8} onPress={() => router.back()} style={styles.roundButton}>
          <MaterialIcons name="arrow-back" size={24} color={authColors.onSurface} />
        </Pressable>
        <Text style={styles.heading}>Export & Backup</Text>
        <View style={styles.roundButton} />
      </View>
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 30, gap: 12 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} tintColor={authColors.primary} />}
        showsVerticalScrollIndicator={false}>
        <SectionHeading title="Export Data" description="Create PDF or CSV files from your financial records." />
        <ActionCard icon="table-view" title="Export as CSV" description="Open in spreadsheet apps or save to your device." onPress={() => setSheetFormat('csv')} />
        <ActionCard icon="picture-as-pdf" title="Export as PDF" description="Create a formatted document for sharing or printing." onPress={() => setSheetFormat('pdf')} />
        <SectionHeading title="Cloud Backup" description="Private backups are stored under your authenticated Supabase account." />
        <View style={styles.preferenceCard}>
          <View style={styles.preferenceIcon}><MaterialIcons name="cloud-sync" size={23} color={authColors.primary} /></View>
          <View style={{ flex: 1 }}>
            <Text style={styles.cardTitle}>Auto-backup to cloud</Text>
            <Text style={styles.cardDescription}>Checks for a daily backup when you sign in or reopen the app.</Text>
          </View>
          <Switch value={autoBackup} onValueChange={changeAutoBackup} trackColor={{ false: authColors.surfaceContainerHigh, true: authColors.primary }} thumbColor="#ffffff" />
        </View>
        <Text style={styles.lastBackup}>
          {lastBackupText}{blockedText}
        </Text>
        <ActionCard icon="backup" title="Back up now" description="Create a full manual backup of your current FinCoach data." loading={backingUp} disabled={backingUp} onPress={() => void createManualBackup()} />
        <ActionCard icon="restore" title="Restore from backup" description="Review, restore, or delete your available cloud backups." onPress={() => router.push('/export-backup/restore' as never)} />
      </ScrollView>
      {sheetFormat ? (
        <ExportSheet
          key={sheetFormat}
          visible
          initialSelection={initialSelection}
          generating={generating}
          onClose={() => !generating && setSheetFormat(null)}
          onGenerate={(selection) => void generateExport(selection)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: authColors.surface },
  topBar: { minHeight: 64, paddingHorizontal: 20, paddingBottom: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  roundButton: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  heading: { fontFamily: authFont.semibold, fontSize: 18, color: authColors.onSurface },
  preferenceCard: { minHeight: 88, padding: 14, borderRadius: 18, flexDirection: 'row', alignItems: 'center', gap: 13, backgroundColor: authColors.surfaceContainerLowest, borderWidth: StyleSheet.hairlineWidth, borderColor: authColors.outlineVariant },
  preferenceIcon: { width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.primaryFixed },
  cardTitle: { fontFamily: authFont.semibold, fontSize: 15, color: authColors.onSurface },
  cardDescription: { marginTop: 3, fontFamily: authFont.regular, fontSize: 12, lineHeight: 17, color: authColors.onSurfaceVariant },
  lastBackup: { marginHorizontal: 4, fontFamily: authFont.regular, fontSize: 12, color: authColors.onSurfaceVariant },
});
