// Screen-level checks for the Export & Backup fixes. Native UI and network
// boundaries are simulated; these replace the review reproductions in .test-tmp.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import ExportScreen from '@/app/export-backup/index';
import RestoreScreen from '@/app/export-backup/restore';
import SuccessScreen from '@/app/export-backup/success';
import { forgetBlockedBackup, rememberBlockedBackup, runBackupJob } from '@/lib/backup-activity';
import { MissingFilesError, UnconfirmedRemovalError, type UnrecoveredFile } from '@/lib/backup-repair';
import { restoreFinancialBackup, RestoreOutcomeUnknownError, updateBackupRecord } from '@/lib/export-backup';
import { clearCurrentExport, clearCurrentExportUnlessOwner, getCurrentExport, setCurrentExport } from '@/lib/export-files';

type Listener = (event: { preventDefault: () => void }) => void;
const fx = vi.hoisted(() => ({
  owner: 'owner-a', profile: { id: 'owner-a', auto_backup_enabled: true, updated_at: '2026-10-01T00:00:00Z' },
  fetchBackups: vi.fn(), fetchBackup: vi.fn(), finishDeletion: vi.fn(), unlink: vi.fn(), print: vi.fn(), writeFile: vi.fn(), reconcile: vi.fn(), updatePreference: vi.fn(), refreshProfile: vi.fn(),
  createExport: vi.fn(), updateExport: vi.fn(), contents: vi.fn(), source: vi.fn(),
  deleteBackup: vi.fn(), downloadBackup: vi.fn(), backUp: vi.fn(), openBackup: vi.fn(), repairLinks: vi.fn(),
  inUse: vi.fn(), tidyUp: vi.fn(), noteRestore: vi.fn(),
  dialog: vi.fn(), share: vi.fn(), files: new Map<string, string>(),
  router: { back: vi.fn(), push: vi.fn(), replace: vi.fn(), canGoBack: vi.fn(() => true) },
  listeners: new Map<string, Listener[]>(),
}));
vi.mock('@expo/vector-icons', () => ({ MaterialIcons: 'Icon' }));
vi.mock('expo-router', async () => {
  const React = await import('react');
  const navigation = {
    addListener: (name: string, listener: Listener) => {
      fx.listeners.set(name, [...(fx.listeners.get(name) ?? []), listener]);
      return () => fx.listeners.set(name, (fx.listeners.get(name) ?? []).filter(l => l !== listener));
    },
  };
  return {
    router: fx.router,
    useFocusEffect: (effect: () => void) => React.useEffect(effect, [effect]),
    useNavigation: () => navigation,
  };
});
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', Pressable: 'Pressable', RefreshControl: 'RefreshControl',
  ScrollView: 'ScrollView', Switch: 'Switch', View: 'View',
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text' }));
vi.mock('@/components/ui/app-dialog', () => ({ appDialog: { open: fx.dialog } }));
vi.mock('@/components/export-backup/export-backup-components', () => ({
  ActionCard: 'ActionCard', BackupCard: 'BackupCard', SectionHeading: 'SectionHeading',
  formatBackupDate: (date: string) => date, formatBackupSize: () => '1 KB',
}));
vi.mock('@/components/export-backup/export-sheet', () => ({ ExportSheet: 'ExportSheet' }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({
  session: { user: { id: fx.owner } }, profile: fx.profile, refreshProfile: fx.refreshProfile,
}) }));
vi.mock('@/lib/backup-orchestrator', () => ({ performCloudBackup: fx.backUp, removeLostPhotoLinks: fx.unlink, downloadAndValidateBackup: fx.openBackup, repairMissingAttachments: fx.repairLinks }));
vi.mock('expo-crypto', () => ({}));
vi.mock('@/lib/savings-attempts', () => ({ markRestored: fx.noteRestore }));
vi.mock('@/lib/backup-repair', async (original) => ({ ...await original<typeof import('@/lib/backup-repair')>(), removeReplacedPhotos: fx.tidyUp }));
vi.mock('@/lib/export-backup', () => ({
  createDataExport: fx.createExport, fetchBackups: fx.fetchBackups, fetchExportSourceData: fx.source,
  reconcileStaleRecords: fx.reconcile, saveExportContents: fx.contents,
  updateAutoBackupEnabled: fx.updatePreference, updateDataExport: fx.updateExport,
  completeDataExport: (id: string, owner: string) => fx.updateExport(id, owner, { status: 'completed' }),
  fetchBackup: fx.fetchBackup, finishBackupDeletion: fx.finishDeletion,
  deleteBackup: fx.deleteBackup, downloadBackupObject: fx.downloadBackup, fetchBackupSourceData: fx.inUse,
  restoreFinancialBackup: vi.fn(), updateBackupRecord: vi.fn(), RestoreOutcomeUnknownError: class extends Error {},
}));
vi.mock('expo-file-system', () => ({
  Paths: { cache: 'file:///cache' },
  Directory: class {
    uri: string;
    constructor(...parts: string[]) { this.uri = parts.join('/'); }
    create() {}
    get exists() { return [...fx.files.keys()].some(key => key.startsWith(`${this.uri}/`)); }
    delete() { for (const key of [...fx.files.keys()]) if (key.startsWith(`${this.uri}/`)) fx.files.delete(key); }
  },
  File: class {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) { this.uri = parts.map(p => typeof p === 'string' ? p : p.uri).join('/'); }
    create() { fx.files.set(this.uri, ''); }
    write(text: string) { fx.files.set(this.uri, text); fx.writeFile(this.uri); }
    async move(to: { uri: string }) { fx.files.set(to.uri, fx.files.get(this.uri)!); fx.files.delete(this.uri); this.uri = to.uri; }
    get exists() { return fx.files.has(this.uri); }
    get size() { return fx.files.get(this.uri)?.length ?? 0; }
    delete() { fx.files.delete(this.uri); }
  },
}));
vi.mock('expo-print', () => ({ printToFileAsync: fx.print }));
vi.mock('expo-sharing', () => ({ isAvailableAsync: async () => true, shareAsync: fx.share }));

let renderer: ReactTestRenderer | undefined;
const selection = { format: 'csv', contents: ['transaction'], startDate: '2026-10-01', endDate: '2026-10-31' };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  clearCurrentExport(); fx.files.clear(); fx.listeners.clear();
  fx.owner = 'owner-a'; fx.profile = { id: 'owner-a', auto_backup_enabled: true, updated_at: '2026-10-01T00:00:00Z' };
  clearCurrentExportUnlessOwner('owner-a');
  vi.clearAllMocks();
  fx.router.canGoBack.mockReturnValue(true);
  fx.fetchBackups.mockReset().mockResolvedValue([]); fx.reconcile.mockReset().mockResolvedValue(undefined);
  fx.updatePreference.mockReset().mockImplementation(async (_user: string, enabled: boolean) => enabled);
  fx.refreshProfile.mockReset().mockResolvedValue(undefined);
  let exports = 0;
  fx.createExport.mockReset().mockImplementation(async () => { exports += 1; return { id: `export-${exports}` }; });
  fx.fetchBackup.mockReset().mockImplementation(async () => backup); fx.finishDeletion.mockReset().mockResolvedValue(undefined);
  fx.unlink.mockReset().mockImplementation(async (_owner: string, files: unknown[]) => ({ removed: files.length, unknown: 0 })); fx.dialog.mockReset(); void forgetBlockedBackup('owner-a');
  fx.writeFile.mockReset(); fx.router.push.mockReset(); fx.share.mockReset();
  fx.print.mockReset().mockImplementation(async ({ html }: { html: string }) => { const uri = `file:///cache/Print/${fx.print.mock.calls.length}.pdf`; fx.files.set(uri, html); return { uri }; });
  vi.mocked(restoreFinancialBackup).mockReset().mockResolvedValue({} as never); vi.mocked(updateBackupRecord).mockReset().mockResolvedValue({} as never);
  fx.updateExport.mockReset().mockResolvedValue({}); fx.contents.mockReset().mockResolvedValue(undefined);
  fx.source.mockReset().mockResolvedValue({ transactions: [{ id: 'a', transaction_date: '2026-10-02',
    description: 'OWNER_A_PRIVATE_PURCHASE', amount: 15, category: { name: 'Food', type: 'expense' }, source: 'manual' }],
  monthlyBudgets: [], categoryLimits: [], savingsGoals: [], reports: [] });
  fx.deleteBackup.mockReset().mockResolvedValue(undefined); fx.downloadBackup.mockReset();
  fx.backUp.mockReset().mockResolvedValue({}); fx.openBackup.mockReset(); fx.repairLinks.mockReset().mockResolvedValue([]);
  fx.inUse.mockReset().mockResolvedValue('records before the restore'); fx.tidyUp.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined; clearCurrentExport();
});
const mount = async (screen = <ExportScreen />) => { await act(async () => { renderer = create(screen); }); };
const screenText = () => renderer!.root.findAllByType('Text' as never).flatMap(n => n.children.filter(c => typeof c === 'string')).join(' ');
const toggle = (value: boolean) => renderer!.root.findByType('Switch' as never).props.onValueChange(value);
async function openCsvSheet() {
  await act(async () => renderer!.root.findAllByType('ActionCard' as never).find(n => n.props.title === 'Export as CSV')!.props.onPress());
}
async function generate() {
  await openCsvSheet();
  await act(async () => renderer!.root.findByType('ExportSheet' as never).props.onGenerate(selection));
}
const privateFileLeft = () => [...fx.files.values()].some(text => text.includes('OWNER_A_PRIVATE_PURCHASE'));

test('a cleanup failure still loads and shows the real backup history', async () => {
  fx.reconcile.mockRejectedValue(new Error('storage unavailable'));
  fx.fetchBackups.mockResolvedValue([{ id: 'existing', status: 'completed', created_at: '2026-10-26' }]);
  await mount();
  expect(fx.fetchBackups).toHaveBeenCalled();
  expect(screenText()).toContain('Last backup: 2026-10-26');
  expect(screenText()).not.toContain('No completed cloud backup yet.');
  expect(fx.dialog).not.toHaveBeenCalled();
});

test('rapid switch taps save one at a time and the last choice wins', async () => {
  let stored = true;
  const first = deferred<void>();
  fx.updatePreference.mockImplementation(async (_user: string, enabled: boolean) => {
    if (fx.updatePreference.mock.calls.length === 1) await first.promise;
    stored = enabled;
    return enabled;
  });
  await mount();
  await act(async () => toggle(false));
  await act(async () => toggle(true));
  await act(async () => toggle(false));
  await act(async () => first.resolve());
  // The in-flight first tap finishes, the middle tap is skipped, the newest is written last.
  expect(fx.updatePreference.mock.calls.map(call => call[1])).toEqual([false, false]);
  expect(stored).toBe(false);
  expect(renderer!.root.findByType('Switch' as never).props.value).toBe(false);
});

test('a failed profile reload does not undo a saved switch choice', async () => {
  fx.refreshProfile.mockRejectedValue(new Error('offline'));
  await mount();
  await act(async () => toggle(false));
  expect(fx.updatePreference).toHaveBeenCalledWith('owner-a', false);
  expect(renderer!.root.findByType('Switch' as never).props.value).toBe(false);
  expect(fx.dialog).not.toHaveBeenCalled();
});

test('the export file is deleted when marking the export completed fails', async () => {
  fx.updateExport.mockImplementation(async (_id: string, _owner: string, updates: { status: string }) => {
    if (updates.status === 'completed') throw new Error('network failed');
    return {};
  });
  await mount(); await generate();
  expect(fx.dialog).toHaveBeenCalledWith('Export failed', 'network failed');
  expect(getCurrentExport()).toBeNull();
  expect(privateFileLeft()).toBe(false);
  expect(fx.updateExport).toHaveBeenCalledWith('export-1', 'owner-a', { status: 'failed' });
});

test('a second tap while an export is generating does not start another export', async () => {
  const source = deferred<unknown>();
  fx.source.mockReturnValue(source.promise);
  await mount(); await openCsvSheet();
  const onGenerate = renderer!.root.findByType('ExportSheet' as never).props.onGenerate;
  await act(async () => { onGenerate(selection); onGenerate(selection); });
  await act(async () => source.resolve({ transactions: [], monthlyBudgets: [], categoryLimits: [], savingsGoals: [], reports: [] }));
  expect(fx.createExport).toHaveBeenCalledTimes(1);
});

test('Supabase plain error objects show their real message, not [object Object]', async () => {
  fx.createExport.mockRejectedValue({ message: 'new row violates row-level security policy for table "financial-backups"', code: '42501' });
  await mount(); await generate();
  expect(fx.dialog).toHaveBeenCalledWith('Export failed', 'new row violates row-level security policy for table "financial-backups"');
});

test('a truly missing table still shows the setup notice', async () => {
  fx.createExport.mockRejectedValue({ message: "Could not find the table 'public.data_exports' in the schema cache", code: 'PGRST205' });
  await mount(); await generate();
  expect(fx.dialog).toHaveBeenCalledWith('Export failed', expect.stringContaining('database setup is not installed yet'));
});

test('another account cannot see or share the previous account\'s export', async () => {
  await mount(); await generate();
  expect(getCurrentExport('owner-a')).not.toBeNull();
  await act(async () => renderer!.unmount());
  fx.owner = 'owner-b';
  await mount(<SuccessScreen />);
  expect(screenText()).toContain('The previous temporary export is no longer available.');
  expect(screenText()).not.toContain('Share or save file');
  await act(async () => renderer!.root.findAllByType('Pressable' as never)[0].props.onPress());
  expect(fx.share).not.toHaveBeenCalled();
});

test('Done goes back instead of stacking a second Export & Backup screen, and deletes the file', async () => {
  await mount(); await generate();
  await act(async () => renderer!.unmount());
  await mount(<SuccessScreen />);
  const done = renderer!.root.findAllByType('Pressable' as never).at(-1)!;
  await act(async () => done.props.onPress());
  expect(fx.router.back).toHaveBeenCalled();
  expect(fx.router.replace).not.toHaveBeenCalled();
  expect(privateFileLeft()).toBe(false);
});

test('leaving the export screen with Android Back deletes the temporary file', async () => {
  setCurrentExport({ uri: 'file:///cache/a.csv', size: 1, mimeType: 'text/csv', fileName: 'a.csv', format: 'csv', ownerId: 'owner-a', exportId: 'export-a' });
  fx.files.set('file:///cache/a.csv', 'OWNER_A_PRIVATE_PURCHASE');
  await mount(<SuccessScreen />);
  await act(async () => fx.listeners.get('beforeRemove')!.forEach(listener => listener({ preventDefault: vi.fn() })));
  expect(getCurrentExport()).toBeNull();
  expect(privateFileLeft()).toBe(false);
});

const backup = { id: 'b1', user_id: 'owner-a', status: 'completed', storage_path: 'owner-a/manual/b1.json', created_at: '2026-10-26' };

test('restore ignores a second delete or a review while a delete is running', async () => {
  const deletion = deferred<void>();
  fx.fetchBackups.mockResolvedValue([backup]);
  fx.deleteBackup.mockReturnValue(deletion.promise);
  await mount(<RestoreScreen />);
  await act(async () => renderer!.root.findByType('BackupCard' as never).props.onDelete());
  const deleteAction = fx.dialog.mock.calls[0][2].find((b: { text: string }) => b.text === 'Delete');
  let running!: Promise<void>;
  await act(async () => { running = deleteAction.onPress(); });
  await act(async () => renderer!.root.findByType('BackupCard' as never).props.onDelete());
  await act(async () => renderer!.root.findAllByType('Pressable' as never).at(-1)!.props.onPress());
  expect(fx.dialog).toHaveBeenCalledTimes(1);
  expect(fx.downloadBackup).not.toHaveBeenCalled();
  await act(async () => { deletion.resolve(); await running; });
  expect(fx.deleteBackup).toHaveBeenCalledTimes(1);
});

test('restore hides a backup whose deletion is still pending', async () => {
  fx.fetchBackups.mockResolvedValue([backup, { ...backup, id: 'b2', cleanup_warning: 'Deletion pending' }]);
  await mount(<RestoreScreen />);
  expect(renderer!.root.findAllByType('BackupCard' as never).map(card => card.props.backup.id)).toEqual(['b1']);
});

test('restore shows the real message from a plain Supabase error', async () => {
  fx.fetchBackups.mockRejectedValue({ message: 'JWT expired', code: 'PGRST301' });
  await mount(<RestoreScreen />);
  expect(fx.dialog).toHaveBeenCalledWith('Could not load backups', 'JWT expired');
});

test('a second tap on Back up now does not start another backup', async () => {
  const running = deferred<unknown>();
  fx.backUp.mockReturnValue(running.promise);
  await mount();
  const backUpNow = () => renderer!.root.findAllByType('ActionCard' as never).find(n => n.props.title === 'Back up now')!.props.onPress;
  const tap = backUpNow();
  await act(async () => { tap(); tap(); });
  await act(async () => running.resolve({}));
  expect(fx.backUp).toHaveBeenCalledTimes(1);
  expect(fx.dialog).toHaveBeenCalledTimes(1);
  // The button works again once the first backup has finished.
  await act(async () => backUpNow()());
  expect(fx.backUp).toHaveBeenCalledTimes(2);
});

async function restoreVersion(schemaVersion: 1 | 2) {
  fx.fetchBackups.mockResolvedValue([backup]);
  fx.openBackup.mockResolvedValue({ schemaVersion, createdAt: '2026-10-08', data: {}, attachments: [] });
  await mount(<RestoreScreen />);
  await act(async () => renderer!.root.findAllByType('Pressable' as never).at(-1)!.props.onPress());
  const restore = fx.dialog.mock.calls[0][2].find((b: { text: string }) => b.text === 'Restore backup');
  await act(async () => restore.onPress());
}

const expectRestoreCompleted = () =>
  expect(fx.dialog).toHaveBeenLastCalledWith('Restore completed', expect.stringContaining('were restored'), expect.anything());

test('an old-format restore repairs photo links and removes no photos', async () => {
  await restoreVersion(1);
  expect(fx.repairLinks).toHaveBeenCalledWith('owner-a');
  expect(fx.tidyUp).not.toHaveBeenCalled();
  expectRestoreCompleted();
});

test('a new-format restore tidies up using the records from before the restore', async () => {
  await restoreVersion(2);
  expect(fx.tidyUp).toHaveBeenCalledWith('owner-a', 'records before the restore', expect.objectContaining({ schemaVersion: 2 }));
  expect(fx.repairLinks).not.toHaveBeenCalled();
  expectRestoreCompleted();
});

test('a failed repair or tidy-up does not turn a finished restore into an error', async () => {
  fx.repairLinks.mockRejectedValue(new Error('offline'));
  await restoreVersion(1);
  expectRestoreCompleted();
  await act(async () => renderer!.unmount());
  fx.dialog.mockClear();
  fx.tidyUp.mockRejectedValue(new Error('offline'));
  await restoreVersion(2);
  expectRestoreCompleted();
});

test('a restore still works when the photos in use could not be read first', async () => {
  fx.inUse.mockRejectedValue(new Error('offline'));
  await restoreVersion(2);
  expect(fx.tidyUp).not.toHaveBeenCalled();
  expectRestoreCompleted();
});

const lostLunch: UnrecoveredFile = { bucket: 'receipts', path: 'owner-a/lunch.jpg', recordId: 't1', record: 'the receipt photo of "Lunch" (2026-10-05)', version: { updated_at: '1' }, reason: 'lost', gone: true };
const lostPets: UnrecoveredFile = { bucket: 'category-icons', path: 'owner-a/pets.jpg', recordId: 7, record: 'the picture of the category "Pets"', version: { name: 'Pets' }, reason: 'lost', gone: true };
const lostReport: UnrecoveredFile = { bucket: 'financial-reports', path: 'owner-a/coach/1.pdf', recordId: 1, record: 'the PDF of the report "October"', version: {}, reason: 'lost', gone: true };

// ---- Safe outcomes for the review of 2026-12-28. The names give its check numbers. ----

const second = { ...backup, id: 'b2', created_at: '2026-10-27', storage_path: 'owner-a/manual/b2.json' };
const document = { schemaVersion: 2, createdAt: '2026-10-26', data: { transactions: [{ id: 'a' }] }, attachments: [] };
const cards = () => renderer!.root.findAllByType('BackupCard' as never);
const pressReview = () => act(async () => { renderer!.root.findAllByType('Pressable' as never).at(-1)!.props.onPress(); });
const pullDown = () => act(async () => { renderer!.root.findByType('ScrollView' as never).props.refreshControl.props.onRefresh(); });
const spinning = () => renderer!.root.findByType('ScrollView' as never).props.refreshControl.props.refreshing as boolean;
const backUpNow = () => act(async () => { renderer!.root.findAllByType('ActionCard' as never).find(n => n.props.title === 'Back up now')!.props.onPress(); });
const dialogs = () => fx.dialog.mock.calls.map(call => call[0] as string);
const lastDialog = () => fx.dialog.mock.calls.at(-1)!;
const pressDialog = (label: string, dialog = lastDialog()) =>
  act(async () => { await dialog[2].find((button: { text: string }) => button.text === label).onPress(); });
const unmount = async () => { await act(async () => renderer!.unmount()); renderer = undefined; };
async function openRestore(rows: Record<string, unknown>[] = [backup]) {
  fx.fetchBackups.mockResolvedValue(rows);
  fx.fetchBackup.mockImplementation(async (id: string) => rows.find(row => row.id === id) ?? null);
  fx.openBackup.mockResolvedValue(document);
  await mount(<RestoreScreen />);
}
async function askToDelete(card = 0) {
  await act(async () => cards()[card].props.onDelete());
  await pressDialog('Delete');
}

test('S01 going Back during a preview shows no question, and nothing is restored', async () => {
  const download = deferred<Blob>();
  fx.downloadBackup.mockReturnValue(download.promise);
  await openRestore();
  await pressReview();
  await act(async () => renderer!.root.findAllByType('Pressable' as never)[0].props.onPress());
  expect(fx.router.back).toHaveBeenCalledOnce();
  await act(async () => download.resolve(new Blob()));
  expect(fx.dialog).not.toHaveBeenCalled();
});

test('S01 a question that is still open when the screen closes can no longer restore', async () => {
  await openRestore();
  await pressReview();
  const question = lastDialog();
  await unmount();
  await pressDialog('Restore backup', question);
  expect(restoreFinancialBackup).not.toHaveBeenCalled();
});

test('S02 choosing another backup ends the first preview, and only the new choice can be restored', async () => {
  const download = deferred<Blob>();
  fx.downloadBackup.mockReturnValueOnce(download.promise).mockResolvedValue(new Blob());
  await openRestore([backup, second]);
  await pressReview();
  await act(async () => cards()[1].props.onSelect());
  await act(async () => download.resolve(new Blob()));
  expect(fx.dialog).not.toHaveBeenCalled();
  await pressReview();
  expect(dialogs()).toEqual(['Replace current financial data?']);
  await pressDialog('Restore backup');
  expect(vi.mocked(restoreFinancialBackup).mock.calls.map(call => call[0])).toEqual(['b2']);
});

test('S17 cancelling restores nothing, and one confirmation restores once', async () => {
  await openRestore();
  await pressReview();
  expect(lastDialog()[2].find((button: { text: string }) => button.text === 'Cancel').onPress).toBeUndefined();
  expect(restoreFinancialBackup).not.toHaveBeenCalled();
  const question = lastDialog();
  await pressDialog('Restore backup', question);
  await pressDialog('Restore backup', question);
  expect(restoreFinancialBackup).toHaveBeenCalledOnce();
});

test.each([
  ['was deleted', null, 'no longer available'],
  ['is being deleted', { ...backup, status: 'failed', cleanup_warning: 'Deletion pending' }, 'no longer available'],
  ['holds another file', { ...backup, checksum_sha256: 'other' }, 'no longer available'],
  ['was restored meanwhile', { ...backup, last_restore_status: 'completed', last_restored_at: '2026-10-28' }, 'Another restore of this backup ran'],
])('a backup that %s after the review replaces nothing', async (_name, now, message) => {
  await openRestore();
  await pressReview();
  fx.fetchBackup.mockResolvedValue(now);
  await pressDialog('Restore backup');
  expect(restoreFinancialBackup).not.toHaveBeenCalled();
  expect(updateBackupRecord).not.toHaveBeenCalled();
  expect(lastDialog()[0]).toBe('Restore blocked');
  expect(lastDialog()[1]).toContain(message);
});

test('S16 a restore is refused while this phone is still making a backup', async () => {
  await openRestore();
  await pressReview();
  const running = deferred<void>();
  const job = runBackupJob('owner-a', () => running.promise);
  await pressDialog('Restore backup');
  expect(restoreFinancialBackup).not.toHaveBeenCalled();
  expect(lastDialog()).toEqual(['Restore blocked', expect.stringContaining('still running on this phone')]);
  running.resolve();
  await job;
});

test.each([
  ['is done', () => {}, 1],
  ['may be done', () => vi.mocked(restoreFinancialBackup).mockRejectedValueOnce(new RestoreOutcomeUnknownError()), 1],
  ['was refused', () => vi.mocked(restoreFinancialBackup).mockRejectedValueOnce({ code: '23514', message: 'refused' }), 0],
])('unconfirmed savings are told about a restore that %s', async (_, outcome, told) => {
  await openRestore();
  outcome();
  await pressReview();
  await pressDialog('Restore backup');
  expect(restoreFinancialBackup).toHaveBeenCalledOnce();
  expect(fx.noteRestore).toHaveBeenCalledTimes(told);
});

test('S06 after a lost reply nothing is restored again without a new review and confirmation', async () => {
  await openRestore();
  vi.mocked(restoreFinancialBackup).mockRejectedValueOnce(new RestoreOutcomeUnknownError());
  await pressReview();
  await pressDialog('Restore backup');
  expect(lastDialog()[0]).toBe('Restore status unconfirmed');
  expect(restoreFinancialBackup).toHaveBeenCalledOnce();
  // An unknown outcome is not recorded as a failure.
  expect(vi.mocked(updateBackupRecord).mock.calls.map(call => call[2])).toEqual([{ last_restore_status: 'processing' }]);

  // The app is opened again. The review tells what the server knows.
  await unmount();
  fx.dialog.mockClear();
  await openRestore([{ ...backup, last_restore_status: 'completed', last_restored_at: '2026-10-28' }]);
  await pressReview();
  expect(lastDialog()[1]).toContain('Last completed restore of this backup: 2026-10-28.');
  expect(restoreFinancialBackup).toHaveBeenCalledOnce();
});

test.each([
  [{ last_restore_status: 'processing', last_restored_at: null }, 'The latest restore attempt was not confirmed. No completed restore of this backup is recorded.'],
  [{ last_restore_status: 'processing', last_restored_at: '2026-10-20' }, 'The latest restore attempt was not confirmed. Last completed restore of this backup: 2026-10-20.'],
  [{ last_restore_status: 'failed', last_restored_at: null }, 'The latest restore attempt failed.'],
])('C01 the review explains %j and still allows a new restore', async (state, text) => {
  await openRestore([{ ...backup, ...state }]);
  await pressReview();
  expect(lastDialog()[1]).toContain(text);
  await pressDialog('Restore backup');
  expect(restoreFinancialBackup).toHaveBeenCalledOnce();
});

test('a review of a backup that was never restored says nothing about earlier restores', async () => {
  await openRestore();
  await pressReview();
  expect(lastDialog()[1]).not.toMatch(/latest restore|Last completed/);
});

test('S03 a deleted backup leaves the list at once, even when the list cannot be read again', async () => {
  await openRestore([backup, second]);
  fx.fetchBackups.mockRejectedValue(new Error('offline'));
  await askToDelete();
  expect(cards().map(card => card.props.backup.id)).toEqual(['b2']);
  expect(screenText()).toContain('Available backups (could not be refreshed)');
  // Nothing is chosen any more, so nothing can be reviewed by accident.
  await pressReview();
  expect(fx.downloadBackup).not.toHaveBeenCalled();
});

test('S04 a deletion that stopped halfway keeps the backup hidden until it is known to be intact', async () => {
  await openRestore();
  fx.deleteBackup.mockRejectedValueOnce(new Error('storage offline'));
  fx.fetchBackups.mockRejectedValueOnce(new Error('offline'));
  await askToDelete();
  expect(cards()).toHaveLength(0);
  expect(lastDialog()).toEqual(['Delete failed', 'storage offline']);
  // The next successful read shows that the deletion never started.
  await pullDown();
  expect(cards()).toHaveLength(1);
});

test('S04 a deletion that did reach the server is finished without an error', async () => {
  await openRestore();
  fx.deleteBackup.mockRejectedValueOnce(new Error('reply lost'));
  const marked = { ...backup, status: 'failed', cleanup_warning: 'Deletion pending' };
  fx.fetchBackups.mockResolvedValue([marked]);
  await askToDelete();
  expect(fx.finishDeletion).toHaveBeenCalledWith(marked);
  expect(cards()).toHaveLength(0);
  expect(dialogs()).toEqual(['Delete cloud backup?']);
});

test('S05 an older answer cannot bring back a deleted backup or stop a newer refresh', async () => {
  await openRestore();
  const older = deferred<unknown[]>();
  fx.fetchBackups.mockReturnValueOnce(older.promise).mockResolvedValue([]);
  await pullDown();
  await askToDelete();
  expect(cards()).toHaveLength(0);
  await act(async () => older.resolve([backup]));
  expect(cards()).toHaveLength(0);

  const [slow, newest] = [deferred<unknown[]>(), deferred<unknown[]>()];
  fx.fetchBackups.mockReturnValueOnce(slow.promise).mockReturnValueOnce(newest.promise);
  await pullDown();
  await pullDown();
  await act(async () => slow.resolve([backup]));
  expect([spinning(), cards().length]).toEqual([true, 0]);
  await act(async () => newest.resolve([second]));
  expect([spinning(), cards().length]).toEqual([false, 1]);
});

test('S07 S08 history that could not be read never looks empty', async () => {
  fx.fetchBackups.mockRejectedValue(new Error('offline'));
  await mount();
  expect(screenText()).toContain('Your last backup could not be checked. Pull down to try again.');
  expect(screenText()).not.toContain('No completed cloud backup yet.');
  await unmount();
  await mount(<RestoreScreen />);
  expect(screenText()).toContain('Backups could not be loaded');
  expect(screenText()).not.toContain('No completed backups');
  // Only a successful empty answer means that there are none.
  fx.fetchBackups.mockResolvedValue([]);
  await pullDown();
  expect(screenText()).toContain('No completed backups');
});

test('S07 a failed refresh keeps the last known backup and says so', async () => {
  fx.fetchBackups.mockResolvedValueOnce([backup]).mockRejectedValue(new Error('offline'));
  await mount();
  await pullDown();
  expect(screenText()).toContain('Last backup: 2026-10-26 (could not be refreshed)');
});

test('S09 S10 a new manual backup shows at once and no older answer replaces it', async () => {
  const older = deferred<unknown[]>();
  fx.fetchBackups.mockReturnValueOnce(older.promise).mockRejectedValue(new Error('refresh failed'));
  fx.backUp.mockResolvedValue(second);
  await mount();
  expect(screenText()).toContain('Checking your last backup…');
  await backUpNow();
  expect(dialogs()).toEqual(['Backup completed']);
  expect(screenText()).toContain('Last backup: 2026-10-27');
  await act(async () => older.resolve([]));
  expect(screenText()).toContain('Last backup: 2026-10-27');
});

test('S11 the switch follows the reloaded profile again once the tap was saved', async () => {
  const shows = () => renderer!.root.findByType('Switch' as never).props.value as boolean;
  const reload = async (enabled: boolean, updated_at: string) => {
    fx.profile = { ...fx.profile, auto_backup_enabled: enabled, updated_at };
    await act(async () => renderer!.update(<ExportScreen />));
  };
  await mount();
  await act(async () => toggle(false));
  // A reload that was already on its way still carries the old value.
  await reload(true, '2026-10-01T00:00:01Z');
  expect(shows()).toBe(false);
  await reload(false, new Date().toISOString());
  expect(shows()).toBe(false);
  // Switched on again, for example on another phone.
  await reload(true, new Date(Date.now() + 60_000).toISOString());
  expect(shows()).toBe(true);
});

test('S11 a tap that could not be saved goes back to what is saved', async () => {
  fx.updatePreference.mockRejectedValue(new Error('offline'));
  await mount();
  await act(async () => toggle(false));
  expect(renderer!.root.findByType('Switch' as never).props.value).toBe(true);
  expect(dialogs()).toEqual(['Could not update preference']);
});

const otherData = { transactions: [{ id: 'b', transaction_date: '2026-10-03', description: 'OWNER_B_PURCHASE', amount: 3, category: { name: 'Food', type: 'expense' }, source: 'manual' }],
  monthlyBudgets: [], categoryLimits: [], savingsGoals: [], reports: [] };

describe.each(['csv', 'pdf'])('%s exports of two accounts for the same period', (format) => {
  const start = async () => {
    await openCsvSheet();
    await act(async () => renderer!.root.findByType('ExportSheet' as never).props.onGenerate({ ...selection, format }));
  };

  test.each([
    ['before its file is written', 'succeeds'],
    ['after its file is written', 'succeeds'],
    ['after its file is written', 'fails'],
  ])('S12 S13 S18 an export left %s that later %s touches only its own file', async (moment, ending) => {
    const [reading, saving] = [deferred<void>(), deferred<void>()];
    const written = moment.startsWith('after');
    const own = await fx.source();
    fx.source.mockImplementationOnce(async () => { if (!written) await reading.promise; return own; });
    fx.updateExport.mockImplementation(async (_id: string, owner: string, updates: { status: string }) => {
      if (owner !== 'owner-a' || updates.status !== 'completed') return {};
      await saving.promise;
      if (ending === 'fails') throw new Error('connection lost');
      return {};
    });
    await mount(); await start(); await unmount();
    expect(privateFileLeft()).toBe(written);
    clearCurrentExportUnlessOwner(null); clearCurrentExportUnlessOwner('owner-b');
    fx.owner = 'owner-b'; fx.source.mockResolvedValue(otherData);
    await mount(); await start();
    const file = getCurrentExport('owner-b')!;
    expect(fx.router.push).toHaveBeenCalledOnce();
    expect(fx.files.get(file.uri)).toContain('OWNER_B_PURCHASE');

    await act(async () => reading.resolve());
    await act(async () => saving.resolve());
    expect(privateFileLeft()).toBe(false);
    expect(fx.files.get(file.uri)).toContain('OWNER_B_PURCHASE');
    expect([...fx.files.keys()]).toEqual([file.uri]);
    expect(getCurrentExport('owner-b')).toBe(file);
    expect(fx.router.push).toHaveBeenCalledOnce();
    expect(fx.dialog).not.toHaveBeenCalled();
  });

  test('S12 logging out and in again as the same person does not open the earlier export', async () => {
    const saving = deferred<unknown>();
    fx.updateExport.mockImplementation(async (_id: string, _owner: string, updates: { status: string }) => updates.status === 'completed' ? saving.promise : {});
    await mount(); await start();
    clearCurrentExportUnlessOwner(null); clearCurrentExportUnlessOwner('owner-a');
    await act(async () => saving.resolve({}));
    expect(getCurrentExport()).toBeNull();
    expect(fx.files.size).toBe(0);
    expect(fx.router.push).not.toHaveBeenCalled();
  });

  test('S14 an export page that does not open keeps the export completed and removes the file', async () => {
    fx.router.push.mockImplementationOnce(() => { throw new Error('route unavailable'); });
    await mount(); await start();
    expect(fx.updateExport.mock.calls.map(call => call[2].status)).toEqual(['processing', 'completed']);
    expect(lastDialog()).toEqual(['Export could not be opened', expect.stringContaining('Please generate the export again.')]);
    expect(getCurrentExport()).toBeNull();
    expect(fx.files.size).toBe(0);
  });

  test('a renewed login of the same person keeps the export', async () => {
    await mount(); await start();
    clearCurrentExportUnlessOwner('owner-a');
    expect(getCurrentExport('owner-a')?.fileName).toBe(`FinCoach_2026-10-01_to_2026-10-31.${format}`);
    expect(fx.files.size).toBe(1);
  });
});

test('a full disk leaves no half-written export behind', async () => {
  fx.writeFile.mockImplementation(() => { throw new Error('No space left on device'); });
  await mount(); await generate();
  expect(fx.dialog).toHaveBeenCalledWith('Export failed', 'No space left on device');
  expect(fx.files.size).toBe(0);
});

test('a file that Android already cleared is reported and not shared', async () => {
  await mount(); await generate(); await unmount();
  await mount(<SuccessScreen />);
  fx.files.clear();
  await act(async () => renderer!.root.findAllByType('Pressable' as never)[0].props.onPress());
  expect(fx.share).not.toHaveBeenCalled();
  expect(lastDialog()).toEqual(['Could not share export', expect.stringContaining('no longer on the device')]);
});

test('S15 a legacy restore names a file that could not be recovered', async () => {
  fx.repairLinks.mockResolvedValue([lostLunch]);
  await restoreVersion(1);
  expect(lastDialog()[0]).toBe('Restore completed');
  expect(lastDialog()[1]).toContain('restored, but something is missing: the receipt photo of "Lunch" (2026-10-05). The file is gone and none of your backups holds a copy.');
  expect(lastDialog()[1]).not.toContain('Saved attachments are available');
});

test('S15 a legacy restore whose files could not be checked says so', async () => {
  fx.repairLinks.mockRejectedValue(new Error('offline'));
  await restoreVersion(1);
  expect(lastDialog()).toEqual(['Restore completed', expect.stringContaining('could not be checked'), expect.anything()]);
});

// ---- Second review of 2026-12-28: letting go of a photo that is gone for good. ----

/** Answers each question about a link in turn, the way the real dialog does. */
function answerQuestions(...answers: (boolean | Promise<boolean>)[]) {
  fx.dialog.mockImplementation((title: string) => (title.startsWith('Remove the link') ? Promise.resolve(answers.shift() ?? false) : Promise.resolve(true)));
}

test('each lost photo is asked about on its own, and the links go after the last yes', async () => {
  fx.backUp.mockRejectedValueOnce(new MissingFilesError([lostLunch, lostPets])).mockResolvedValue(second);
  answerQuestions(true, true);
  await mount();
  await backUpNow();
  expect(dialogs()).toEqual(['Remove the link to this photo?', 'Remove the link to this picture?', 'Backup completed']);
  const [[, receiptText, buttons], [, pictureText]] = fx.dialog.mock.calls;
  expect(receiptText).toContain('The receipt photo of "Lunch" (2026-10-05) is gone, and none of your backups holds a copy.');
  expect(receiptText).toContain('The transaction, its amount and its receipt items stay.');
  expect(pictureText).toContain('The category stays and shows its normal icon.');
  expect(buttons).toEqual([{ text: 'Keep link', style: 'cancel' }, { text: 'Remove link', style: 'destructive' }]);
  expect(receiptText).toContain('This is question 1 of 2. No link is removed unless you agree to all of them');
  expect(pictureText).toContain('This is question 2 of 2.');
  expect(fx.unlink.mock.calls).toEqual([['owner-a', [lostLunch, lostPets]]]);
  expect(fx.dialog.mock.invocationCallOrder[1]).toBeLessThan(fx.unlink.mock.invocationCallOrder[0]);
  expect(fx.backUp).toHaveBeenCalledTimes(2);
});

test('a yes for one photo removes nothing when the next one is kept', async () => {
  fx.backUp.mockRejectedValue(new MissingFilesError([lostLunch, lostPets]));
  answerQuestions(true, false);
  await mount();
  await backUpNow();
  expect(dialogs()).toEqual(['Remove the link to this photo?', 'Remove the link to this picture?']);
  expect(fx.unlink).not.toHaveBeenCalled();
  expect(fx.backUp).toHaveBeenCalledOnce();
});

test.each([
  ['a lost report PDF', lostReport, 'the PDF of the report "October". The file is gone and none of your backups holds a copy. The report and its link are kept.'],
  ['a photo that could not be checked', { ...lostPets, reason: 'unreachable' as const, gone: false }, 'the picture of the category "Pets". It could not be checked.'],
])('no link is asked for while %s blocks the backup anyway', async (_name, blocker, message) => {
  fx.backUp.mockRejectedValue(new MissingFilesError([lostLunch, blocker]));
  answerQuestions(true, true);
  await mount();
  await backUpNow();
  expect(dialogs()).toEqual(['Backup failed']);
  // The message names what really stands in the way, and does not promise a question that never comes.
  expect(lastDialog()[1]).toContain(`This backup needs ${message}`);
  expect(lastDialog()[1]).toContain('1 more file needs attention too.');
  expect(lastDialog()[1]).not.toContain('remove only the link');
  expect(fx.unlink).not.toHaveBeenCalled();
});

test('when something changed during the questions, nothing is removed and the backup decides again', async () => {
  fx.backUp.mockRejectedValueOnce(new MissingFilesError([lostLunch])).mockResolvedValue(second);
  fx.unlink.mockResolvedValue({ removed: 0, unknown: 0 });
  answerQuestions(true);
  await mount();
  await backUpNow();
  expect(dialogs()).toEqual(['Remove the link to this photo?', 'Backup completed']);
});

test('keeping the first link removes nothing, asks nothing more and makes no backup', async () => {
  fx.backUp.mockRejectedValue(new MissingFilesError([lostLunch, lostPets]));
  answerQuestions(false);
  await mount();
  await backUpNow();
  expect(dialogs()).toEqual(['Remove the link to this photo?']);
  expect(fx.unlink).not.toHaveBeenCalled();
  expect(fx.backUp).toHaveBeenCalledOnce();
  // The button works again, and the question comes back.
  await backUpNow();
  expect(dialogs()).toHaveLength(2);
});

test.each([
  ['a damaged copy', { ...lostLunch, reason: 'damaged' as const }],
  ['a backup without its list of files', { ...lostLunch, reason: 'unlisted' as const }],
  ['a lost connection', { ...lostLunch, reason: 'unreachable' as const }],
  ['a refused recovery', { ...lostLunch, reason: 'refused' as const }],
  ['a lost report PDF', lostReport],
])('%s never leads to the question', async (_name, file) => {
  fx.backUp.mockRejectedValue(new MissingFilesError([file]));
  answerQuestions(true);
  await mount();
  await backUpNow();
  expect(dialogs()).toEqual(['Backup failed']);
  expect(lastDialog()[1]).toContain(file.record);
  expect(fx.unlink).not.toHaveBeenCalled();
});

test('an answer given after leaving the screen or signing out changes nothing', async () => {
  for (const leave of [unmount, async () => clearCurrentExportUnlessOwner(null)]) {
    const answer = deferred<boolean>();
    fx.backUp.mockRejectedValue(new MissingFilesError([lostLunch]));
    answerQuestions(answer.promise);
    await mount();
    await backUpNow();
    await leave();
    await act(async () => answer.resolve(true));
    expect(fx.unlink).not.toHaveBeenCalled();
    if (renderer) await unmount();
    clearCurrentExportUnlessOwner('owner-a');
  }
});

test('leaving the screen during the backup gives the message instead of the question', async () => {
  const running = deferred<void>();
  fx.backUp.mockImplementation(async () => { await running.promise; throw new MissingFilesError([lostLunch]); });
  await mount();
  await backUpNow();
  await unmount();
  await act(async () => running.resolve());
  expect(dialogs()).toEqual(['Backup failed']);
});

test('a removal that fails is reported, and the next try asks again', async () => {
  fx.backUp.mockRejectedValueOnce(new MissingFilesError([lostLunch])).mockRejectedValueOnce(new MissingFilesError([lostLunch])).mockResolvedValue(second);
  fx.unlink.mockResolvedValueOnce({ removed: 0, unknown: 0, failure: new Error('FinCoach could not read the receipt photo.') });
  answerQuestions(true, true);
  await mount();
  await backUpNow();
  expect(dialogs()).toEqual(['Remove the link to this photo?', 'Backup failed']);
  await backUpNow();
  expect(dialogs().slice(2)).toEqual(['Remove the link to this photo?', 'Backup completed']);
});

test('a backup that fails after the removal does not ask about the same photo again', async () => {
  fx.backUp.mockRejectedValueOnce(new MissingFilesError([lostLunch])).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(second);
  answerQuestions(true);
  await mount();
  await backUpNow();
  expect(lastDialog()).toEqual(['Backup failed', 'The missing photo link was removed. Your financial records are unchanged. The backup could not finish. offline']);
  await backUpNow();
  expect(dialogs()).toEqual(['Remove the link to this photo?', 'Backup failed', 'Backup completed']);
  expect(fx.unlink).toHaveBeenCalledOnce();
});

test('a waiting automatic backup is shown until it is solved, but not while the switch is off', async () => {
  const waits = 'Automatic backup is waiting, because the receipt photo of "Lunch" (2026-10-05) is gone and no backup holds a copy. 1 more file needs attention too. Tap "Back up now" to see what you can do.';
  fx.fetchBackups.mockResolvedValue([backup]);
  await rememberBlockedBackup('owner-a', { record: lostLunch.record, reason: 'lost', gone: true, more: 1 });
  await mount();
  expect(screenText()).toContain('Last backup: 2026-10-26');
  expect(screenText()).toContain(waits);
  await act(async () => toggle(false));
  expect(screenText()).not.toContain('Automatic backup is waiting');
  await act(async () => toggle(true));
  expect(screenText()).toContain(waits);
  // The real backup forgets it when it completes.
  fx.backUp.mockImplementation(async () => { await forgetBlockedBackup('owner-a'); return second; });
  await backUpNow();
  expect(screenText()).not.toContain('Automatic backup is waiting');
});

test('the warning of another account is not shown', async () => {
  await rememberBlockedBackup('owner-b', { record: lostLunch.record, reason: 'lost', gone: true, more: 0 });
  await mount();
  expect(screenText()).not.toContain('Automatic backup is waiting');
  await forgetBlockedBackup('owner-b');
});

// ---- Last fix before the freeze: a removal that stops halfway. ----

const lostConnection = { message: 'TypeError: Network request failed', code: '' };
const connection = 'Your financial records are unchanged. The backup could not finish. Check your connection and try again.';

test.each([
  ['before the first removal', { removed: 0, unknown: 0, failure: lostConnection }, `No photo link was removed. ${connection}`],
  ['after the first removal', { removed: 1, unknown: 0, failure: lostConnection }, `One of two missing photo links was removed. ${connection}`],
  ['with an uncertain second removal', { removed: 1, unknown: 1, failure: new UnconfirmedRemovalError() },
    `One of two missing photo links was removed. For one more, it could not be checked whether it was removed. ${connection}`],
])('a connection lost %s is told exactly', async (_name, result, message) => {
  fx.backUp.mockRejectedValue(new MissingFilesError([lostLunch, lostPets]));
  fx.unlink.mockResolvedValue(result);
  answerQuestions(true, true);
  await mount();
  await backUpNow();
  expect(lastDialog()).toEqual(['Backup failed', message]);
  expect(fx.backUp).toHaveBeenCalledOnce();
});

test('a connection lost after every removal tells that the links are gone but the backup is not made', async () => {
  fx.backUp.mockRejectedValueOnce(new MissingFilesError([lostLunch, lostPets])).mockRejectedValueOnce(lostConnection);
  answerQuestions(true, true);
  await mount();
  await backUpNow();
  expect(lastDialog()).toEqual(['Backup failed', `Both missing photo links were removed. ${connection}`]);
  expect(dialogs()).not.toContain('Backup completed');
});

test('the next try asks only about the link that is left', async () => {
  fx.backUp.mockRejectedValueOnce(new MissingFilesError([lostLunch, lostPets])).mockRejectedValueOnce(new MissingFilesError([lostPets])).mockResolvedValue(second);
  fx.unlink.mockResolvedValueOnce({ removed: 1, unknown: 0, failure: lostConnection });
  answerQuestions(true, true, true);
  await mount();
  await backUpNow();
  fx.dialog.mockClear();
  await backUpNow();
  expect(dialogs()).toEqual(['Remove the link to this picture?', 'Backup completed']);
  expect(fx.dialog.mock.calls[0][1]).not.toContain('question 1 of');
  expect(fx.unlink).toHaveBeenLastCalledWith('owner-a', [lostPets]);
});

test('a record that changed meanwhile is asked about again, and keeping it tells what is already removed', async () => {
  const edited = { ...lostPets, version: { name: 'Animals' }, record: 'the picture of the category "Animals"' };
  fx.backUp.mockRejectedValueOnce(new MissingFilesError([lostLunch, lostPets])).mockRejectedValueOnce(new MissingFilesError([edited]));
  fx.unlink.mockResolvedValueOnce({ removed: 1, unknown: 0 });
  answerQuestions(true, true, false);
  await mount();
  await backUpNow();
  expect(fx.unlink).toHaveBeenCalledOnce();
  expect(lastDialog()).toEqual(['Backup failed', 'One of two missing photo links was removed. Your financial records are unchanged. The backup could not finish. Another missing photo still needs your answer.']);
});

test('counts add up when the second round of questions succeeds and the backup then fails', async () => {
  fx.backUp.mockRejectedValueOnce(new MissingFilesError([lostLunch, lostPets])).mockRejectedValueOnce(new MissingFilesError([lostPets])).mockRejectedValueOnce(lostConnection);
  fx.unlink.mockResolvedValueOnce({ removed: 1, unknown: 0 }).mockResolvedValueOnce({ removed: 1, unknown: 0 });
  answerQuestions(true, true, true);
  await mount();
  await backUpNow();
  expect(lastDialog()[1]).toBe(`Both missing photo links were removed. ${connection}`);
});

test('a failure without any question keeps its own message', async () => {
  fx.backUp.mockRejectedValue(new Error('The backup could not be verified.'));
  await mount();
  await backUpNow();
  expect(lastDialog()).toEqual(['Backup failed', 'The backup could not be verified.']);
});
