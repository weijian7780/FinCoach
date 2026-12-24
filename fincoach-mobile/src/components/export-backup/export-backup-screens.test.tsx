// Screen-level checks for the Export & Backup fixes. Native UI and network
// boundaries are simulated; these replace the review reproductions in .test-tmp.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import ExportScreen from '@/app/export-backup/index';
import RestoreScreen from '@/app/export-backup/restore';
import SuccessScreen from '@/app/export-backup/success';
import { clearCurrentExport, getCurrentExport, setCurrentExport } from '@/lib/export-files';

type Listener = (event: { preventDefault: () => void }) => void;
const fx = vi.hoisted(() => ({
  owner: 'owner-a', profile: { auto_backup_enabled: true },
  fetchBackups: vi.fn(), reconcile: vi.fn(), updatePreference: vi.fn(), refreshProfile: vi.fn(),
  createExport: vi.fn(), updateExport: vi.fn(), contents: vi.fn(), source: vi.fn(),
  deleteBackup: vi.fn(), downloadBackup: vi.fn(), backUp: vi.fn(), openBackup: vi.fn(), repairLinks: vi.fn(),
  inUse: vi.fn(), tidyUp: vi.fn(),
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
vi.mock('@/lib/backup-orchestrator', () => ({ performCloudBackup: fx.backUp, downloadAndValidateBackup: fx.openBackup, repairMissingAttachments: fx.repairLinks }));
vi.mock('@/lib/backup-repair', () => ({ removeReplacedPhotos: fx.tidyUp }));
vi.mock('@/lib/export-backup', () => ({
  createDataExport: fx.createExport, fetchBackups: fx.fetchBackups, fetchExportSourceData: fx.source,
  reconcileStaleRecords: fx.reconcile, saveExportContents: fx.contents,
  updateAutoBackupEnabled: fx.updatePreference, updateDataExport: fx.updateExport,
  deleteBackup: fx.deleteBackup, downloadBackupObject: fx.downloadBackup, fetchBackupSourceData: fx.inUse,
  restoreFinancialBackup: vi.fn(), updateBackupRecord: vi.fn(), RestoreOutcomeUnknownError: class extends Error {},
}));
vi.mock('expo-file-system', () => ({
  Paths: { cache: 'file:///cache' },
  Directory: class { uri: string; constructor(...parts: string[]) { this.uri = parts.join('/'); } create() {} },
  File: class {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) { this.uri = parts.map(p => typeof p === 'string' ? p : p.uri).join('/'); }
    create() { fx.files.set(this.uri, ''); }
    write(text: string) { fx.files.set(this.uri, text); }
    get exists() { return fx.files.has(this.uri); }
    get size() { return fx.files.get(this.uri)?.length ?? 0; }
    delete() { fx.files.delete(this.uri); }
  },
}));
vi.mock('expo-print', () => ({ printToFileAsync: vi.fn() }));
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
  fx.owner = 'owner-a'; fx.profile = { auto_backup_enabled: true };
  vi.clearAllMocks();
  fx.router.canGoBack.mockReturnValue(true);
  fx.fetchBackups.mockReset().mockResolvedValue([]); fx.reconcile.mockReset().mockResolvedValue(undefined);
  fx.updatePreference.mockReset().mockImplementation(async (_user: string, enabled: boolean) => enabled);
  fx.refreshProfile.mockReset().mockResolvedValue(undefined);
  fx.createExport.mockReset().mockResolvedValue({ id: 'export-a' });
  fx.updateExport.mockReset().mockResolvedValue({}); fx.contents.mockReset().mockResolvedValue(undefined);
  fx.source.mockReset().mockResolvedValue({ transactions: [{ id: 'a', transaction_date: '2026-10-02',
    description: 'OWNER_A_PRIVATE_PURCHASE', amount: 15, category: { name: 'Food', type: 'expense' }, source: 'manual' }],
  monthlyBudgets: [], categoryLimits: [], savingsGoals: [], reports: [] });
  fx.deleteBackup.mockReset().mockResolvedValue(undefined); fx.downloadBackup.mockReset();
  fx.backUp.mockReset().mockResolvedValue({}); fx.openBackup.mockReset(); fx.repairLinks.mockReset().mockResolvedValue(true);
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
  expect(fx.updateExport).toHaveBeenCalledWith('export-a', 'owner-a', { status: 'failed' });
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
  setCurrentExport({ uri: 'file:///cache/a.csv', size: 1, mimeType: 'text/csv', fileName: 'a.csv', format: 'csv', ownerId: 'owner-a' });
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
