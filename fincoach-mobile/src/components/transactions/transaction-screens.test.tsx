import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import TransactionsScreen from '@/app/(app)/transactions';
import TransactionDetailScreen from '@/app/transactions/[transactionId]';
import ManageTransactionScreen from '@/app/transactions/manage';
import ReviewReceiptScreen from '@/app/transactions/review';
import ScanReceiptScreen from '@/app/transactions/scan';

const m = vi.hoisted(() => ({
  params: {} as Record<string, string>, userId: 'a', focus: [] as (() => void)[],
  hardwareBack: [] as (() => boolean)[], sweep: vi.fn(), unseenPhoto: vi.fn(), unseenSave: vi.fn(), forget: vi.fn(),
  push: vi.fn(), replace: vi.fn(), back: vi.fn(), reset: vi.fn(), dialog: vi.fn(), alerts: vi.fn(),
  extract: vi.fn(), setDraft: vi.fn(), clearDraft: vi.fn(), draft: null as any,
  categories: vi.fn(), one: vi.fn(), all: vi.fn(), create: vi.fn(), edit: vi.fn(), sign: vi.fn(), remove: vi.fn(), saveReceipt: vi.fn(), replaceReceipt: vi.fn(),
}));
vi.mock('@expo/vector-icons', () => ({ MaterialIcons: 'Icon' }));
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'new-id' }));
vi.mock('expo-camera', () => ({ CameraView: 'CameraView', useCameraPermissions: () => [{ granted: true }, vi.fn()] }));
vi.mock('expo-image-picker', () => ({
  requestMediaLibraryPermissionsAsync: async () => ({ granted: true }),
  launchImageLibraryAsync: async () => ({ canceled: false, assets: [{ uri: 'file:///r.jpg', width: 1, height: 1 }] }),
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { router: { push: m.push, replace: m.replace, back: m.back }, useNavigation: () => ({ reset: m.reset }), useLocalSearchParams: () => m.params,
    useFocusEffect: (effect: () => void) => useEffect(() => { m.focus.push(effect); return effect(); }, [effect]) };
});
vi.mock('@/lib/receipt-image-cleanup', () => ({ cleanUpReceiptImages: m.sweep }));
vi.mock('react-native', () => ({ BackHandler: { addEventListener: (_: string, listener: () => boolean) => { m.hardwareBack.push(listener); return { remove: () => { m.hardwareBack.splice(m.hardwareBack.indexOf(listener), 1); } }; } }, ActivityIndicator: 'ActivityIndicator', KeyboardAvoidingView: 'KeyboardAvoidingView', Linking: {}, Platform: { OS: 'android' },
  Pressable: 'Pressable', RefreshControl: 'RefreshControl', ScrollView: 'ScrollView', StyleSheet: { absoluteFill: {} }, useWindowDimensions: () => ({ width: 400, height: 800 }), View: 'View' }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text', AppTextInput: 'TextInput' }));
vi.mock('@/components/ui/app-dialog', () => ({ appDialog: { open: m.dialog } }));
vi.mock('@/components/categories/category-icon', () => ({ CategoryIcon: 'CategoryIcon' }));
vi.mock('@/components/transactions/transaction-row', () => ({ TransactionRow: 'Row' }));
vi.mock('@/components/transactions/transaction-date-field', () => ({ TransactionDateField: 'DateField' }));
vi.mock('@/components/transactions/receipt-image-viewer', () => ({ ReceiptImageViewer: 'Viewer' }));
vi.mock('@/components/transactions/receipt-image-editor', () => ({ ReceiptImageEditor: 'Editor' }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ session: { access_token: 'token', user: { id: m.userId } } }) }));
vi.mock('@/lib/profile', () => ({ fetchProfile: vi.fn() }));
vi.mock('@/lib/alert-events', () => ({ emitBudgetAlertsAfterTransactionChange: m.alerts }));
vi.mock('@/lib/unseen-saves', () => ({ unseenSaveOfPhoto: m.unseenPhoto, findUnseenSave: m.unseenSave, forgetSave: m.forget }));
vi.mock('@/lib/receipt-ocr', () => ({ photoFingerprint: () => 'print', extractReceipt: m.extract, setReceiptDraft: m.setDraft, getReceiptDraft: () => m.draft, clearReceiptDraft: m.clearDraft }));
vi.mock('@/lib/supabase', () => ({ supabase: {} }));
vi.mock('@/lib/transactions', async (importOriginal) => ({ ...await importOriginal<object>(), fetchTransactionCategories: m.categories, fetchTransaction: m.one, fetchTransactions: m.all, fetchIncomeCandidates: vi.fn(),
  createTransactionWithRecovery: m.create, editTransaction: m.edit, deleteTransactionWithReceipt: m.remove, createReceiptSignedUrl: m.sign,
  saveReceiptTransaction: m.saveReceipt, replaceTransactionReceipt: m.replaceReceipt }));

const food = { id: 1, name: 'Food', type: 'expense' };
const transport = { id: 2, name: 'Transport', type: 'expense' };
const income = { id: 3, name: 'Income', type: 'income' };
const row = (id: string, category: any = transport, date = '2026-12-01') => ({ id, user_id: 'a', category, category_id: category.id, amount: 18.5, source: 'Bus', description: null, transaction_date: date, receipt_image_path: null, updated_at: 'v1' });
let tree: ReactTestRenderer;
const text = () => tree.root.findAllByType('Text' as never).map((node) => node.children.join(''));
const button = (label: string) => tree.root.findAllByType('Pressable' as never).find((node) => node.props.accessibilityLabel === label || node.findAllByType('Text' as never).some((t) => t.children.join('') === label))!;
const press = (label: string) => act(async () => { await button(label).props.onPress(); });
const field = (value: string) => tree.root.findAllByType('TextInput' as never).find((node) => node.props.value === value)!;
const show = (screen: React.ReactElement) => act(async () => { tree = create(screen); });
function later<T>() { let done!: (value: T) => void; const promise = new Promise<T>((resolve) => { done = resolve; }); return { promise, done }; }

beforeEach(() => {
  vi.resetAllMocks();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(m, { params: {}, userId: 'a', draft: null });
  m.categories.mockResolvedValue([food, transport, income]);
  m.alerts.mockResolvedValue([]);
  m.sign.mockResolvedValue('url');
});
afterEach(async () => { vi.useRealTimers(); await act(async () => tree.unmount()); });

test('Scan stays visible in Edit and carries the transaction being edited', async () => {
  m.params = { transactionId: 'tx-1' }; m.one.mockResolvedValue(row('tx-1'));
  await show(<ManageTransactionScreen />);
  await press('Scan Receipt');
  expect(m.replace).toHaveBeenCalledWith({ pathname: '/transactions/scan', params: { transactionId: 'tx-1', version: 'v1' } });
});
test('Scan from a new entry, or from an income entry, still adds a new expense', async () => {
  await show(<ManageTransactionScreen />);
  await press('Scan Receipt');
  expect(m.replace).toHaveBeenLastCalledWith('/transactions/scan');
  await act(async () => tree.unmount());
  m.params = { transactionId: 'tx-1' }; m.one.mockResolvedValue(row('tx-1', income));
  await show(<ManageTransactionScreen />);
  await press('Scan Receipt');
  expect(m.replace).toHaveBeenLastCalledWith('/transactions/scan');
});
test('Scan waits until the edited entry is known, so it can never replace an income record', async () => {
  m.params = { transactionId: 'tx-1' }; const entry = later<any>(); m.one.mockReturnValueOnce(entry.promise);
  await show(<ManageTransactionScreen />);
  await press('Scan Receipt');
  expect(m.replace).not.toHaveBeenCalled();
  await act(async () => entry.done(row('tx-1', income)));
  await press('Scan Receipt');
  expect(m.replace).toHaveBeenCalledWith('/transactions/scan');
});
test('Scan after a failed Edit load loads the entry first', async () => {
  m.params = { transactionId: 'tx-1' }; m.one.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(row('tx-1', income));
  await show(<ManageTransactionScreen />);
  await press('Scan Receipt');
  expect(m.replace).not.toHaveBeenCalled();
  await press('Scan Receipt');
  expect(m.replace).toHaveBeenCalledWith('/transactions/scan');
});
test('a new entry can go to Scan while its form is still loading', async () => {
  m.categories.mockReturnValue(new Promise(() => {}));
  await show(<ManageTransactionScreen />);
  await press('Scan Receipt');
  expect(m.replace).toHaveBeenCalledWith('/transactions/scan');
});
test('loading a failed Edit again keeps the typed fields and fills in the rest', async () => {
  m.params = { transactionId: 'tx-1' }; m.one.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(row('tx-1')); m.edit.mockResolvedValue({ saved: row('tx-1') });
  await show(<ManageTransactionScreen />);
  const [amount, , note] = tree.root.findAllByType('TextInput' as never);
  await act(async () => { amount.props.onChangeText('92.25'); note.props.onChangeText('typed note'); });
  await press('Save changes');
  expect(m.edit).not.toHaveBeenCalled();
  expect(field('Bus')).toBeTruthy();
  await press('Save changes');
  expect(m.edit.mock.calls[0][1]).toEqual({ amount: 92.25, description: 'typed note' });
});
test('a type chosen before the Edit form loaded is kept with a matching category', async () => {
  m.params = { transactionId: 'tx-1' }; m.one.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(row('tx-1')); m.edit.mockResolvedValue({ saved: row('tx-1', income) });
  await show(<ManageTransactionScreen />);
  await press('Income'); await press('Save changes'); await press('Save changes');
  expect(m.edit.mock.calls[0][1]).toEqual({ category_id: 3 });
});
test('when the transaction changed meanwhile, Edit shows that version with the typed change on top', async () => {
  const newer = { ...row('tx-1', food), amount: 20, source: 'New cafe', updated_at: 'v2' };
  m.params = { transactionId: 'tx-1' }; m.one.mockResolvedValue(row('tx-1')); m.edit.mockResolvedValueOnce({ newer }).mockResolvedValueOnce({ saved: newer });
  await show(<ManageTransactionScreen />);
  const [amount, , note] = tree.root.findAllByType('TextInput' as never);
  // The amount is typed back to what it was, so only the note is a change.
  await act(async () => { amount.props.onChangeText('19'); amount.props.onChangeText('18.50'); note.props.onChangeText('typed note'); });
  await press('Save changes');
  expect(m.edit.mock.calls[0][1]).toEqual({ description: 'typed note' });
  expect(text()).toContain('The payment details changed. Review them and save again.');
  expect([field('20'), field('New cafe'), field('typed note')].every(Boolean)).toBe(true);
  expect(m.reset).not.toHaveBeenCalled();
  await press('Save changes');
  expect(m.edit.mock.calls[1]).toEqual([newer, { description: 'typed note' }, 'a']);
  expect(m.reset).toHaveBeenCalledTimes(1);
});
test('tapping Expense again keeps the chosen category', async () => {
  m.params = { transactionId: 'tx-1' }; m.one.mockResolvedValue(row('tx-1')); m.edit.mockResolvedValue({ saved: row('tx-1') });
  await show(<ManageTransactionScreen />);
  await press('Expense');
  await press('Save changes');
  expect(m.edit.mock.calls[0]).toEqual([expect.objectContaining({ id: 'tx-1', category_id: 2 }), {}, 'a']);
});
test('12,50 stays as typed and is not saved; 1,234.50 is saved as 1234.5', async () => {
  m.create.mockResolvedValue(row('new-id'));
  await show(<ManageTransactionScreen />);
  const amount = tree.root.findAllByType('TextInput' as never)[0];
  const merchant = tree.root.findAllByType('TextInput' as never)[1];
  await act(async () => { amount.props.onChangeText('12,50'); merchant.props.onChangeText('Cafe'); });
  expect(amount.props.value).toBe('12,50');
  await press('Add transaction');
  expect(m.create).not.toHaveBeenCalled();
  await act(async () => amount.props.onChangeText('1,234.50'));
  await press('Add transaction');
  expect(m.create.mock.calls[0][1]).toMatchObject({ amount: 1234.5 });
});
test('after a failed load, Save loads the form again and keeps typed values', async () => {
  m.categories.mockRejectedValueOnce(new Error('offline'));
  await show(<ManageTransactionScreen />);
  await act(async () => tree.root.findAllByType('TextInput' as never)[0].props.onChangeText('20'));
  await press('Add transaction');
  expect(field('20')).toBeTruthy();
  expect(text()).toContain('Food');
  expect(m.create).not.toHaveBeenCalled();
});
test('editing a missing transaction never saves the blank form', async () => {
  m.params = { transactionId: 'gone' }; m.one.mockResolvedValue(null);
  await show(<ManageTransactionScreen />);
  await press('Save changes');
  expect(text()).toContain('Transaction not found.');
  expect(m.edit).not.toHaveBeenCalled();
});

async function chooseImage() { await show(<ScanReceiptScreen />); await press('Choose receipt from gallery'); }
test('closing the scanner cancels the scan, so Review never opens later', async () => {
  const reply = later<any>(); m.extract.mockReturnValue(reply.promise);
  await chooseImage();
  await act(async () => { button('Use receipt photo').props.onPress(); });
  await act(async () => tree.unmount());
  expect(m.extract.mock.calls[0][2].signal.aborted).toBe(true);
  await act(async () => reply.done({}));
  expect(m.setDraft).not.toHaveBeenCalled();
  expect(m.push).not.toHaveBeenCalled();
});
test('switching account drops the pending scan', async () => {
  const reply = later<any>(); m.extract.mockReturnValue(reply.promise);
  await chooseImage();
  await act(async () => { button('Use receipt photo').props.onPress(); });
  m.userId = 'b';
  await act(async () => tree.update(<ScanReceiptScreen />));
  await act(async () => reply.done({}));
  expect(m.setDraft).not.toHaveBeenCalled();
});
test('two quick taps send one scan, linked to the edited transaction', async () => {
  m.params = { transactionId: 'tx-1', version: 'v1' }; m.extract.mockResolvedValue({ merchant: 'x' });
  await chooseImage();
  await act(async () => { const { onPress } = button('Use receipt photo').props; onPress(); onPress(); });
  expect(m.extract).toHaveBeenCalledTimes(1);
  expect(m.push).toHaveBeenCalledTimes(1);
  expect(m.setDraft).toHaveBeenCalledWith('a', expect.anything(), { merchant: 'x' }, { photo: 'print', earlierId: null, replacesId: 'tx-1', version: 'v1' });
  await press('Enter transaction manually');
  expect(m.replace).toHaveBeenCalledWith({ pathname: '/transactions/manage', params: { transactionId: 'tx-1' } });
});
test('a photo whose earlier save was not seen continues that save', async () => {
  m.extract.mockResolvedValue({ merchant: 'x' }); m.unseenPhoto.mockResolvedValue('earlier');
  await chooseImage();
  await press('Use receipt photo');
  expect(m.unseenPhoto).toHaveBeenCalledWith('a', 'print');
  expect(m.setDraft.mock.calls[0][3]).toMatchObject({ earlierId: 'earlier', replacesId: null });
});
test('a typed entry that an earlier save already stored is shown instead of added again', async () => {
  m.unseenSave.mockResolvedValueOnce(row('earlier', food)); m.create.mockResolvedValue(row('new-id', food));
  await show(<ManageTransactionScreen />);
  const [amount, merchant] = tree.root.findAllByType('TextInput' as never);
  await act(async () => { amount.props.onChangeText('18.50'); merchant.props.onChangeText('Cafe'); });
  await press('Add transaction');
  expect(m.create).not.toHaveBeenCalled();
  expect(m.dialog.mock.calls[0][0]).toBe('Payment already saved');
  expect(m.forget).toHaveBeenCalledWith('a', 'earlier');
  await press('Add transaction');
  expect(m.create).toHaveBeenCalledTimes(1);
  expect(m.forget).toHaveBeenLastCalledWith('a', 'new-id');
});
test('a failed scan shows the message and can be tried again', async () => {
  m.extract.mockRejectedValueOnce(new Error('Receipt extraction failed.')).mockResolvedValueOnce({});
  await chooseImage();
  await press('Use receipt photo');
  expect(m.dialog).toHaveBeenCalledWith('Receipt could not be read', 'Receipt extraction failed.');
  await press('Use receipt photo');
  expect(m.push).toHaveBeenCalledTimes(1);
});

const draft = (more = {}) => ({ id: 'draft', imageId: 'draft', userId: 'a', replacesId: null, uploading: false, uploadedPath: null, image: { uri: 'file:///r.jpg', mimeType: 'image/jpeg' },
  extraction: { merchant: 'Cafe', transactionDate: '2026-12-01', totalAmount: '18.50', suggestedCategory: 'Food', items: [{ description: 'Tea', amount: 2 }], extractionSource: 'gemini', reviewWarnings: [], confidence: {} }, ...more });
test('Review is locked while saving and leaves a newer scan alone', async () => {
  m.draft = draft(); const saved = later<any>(); m.saveReceipt.mockReturnValue(saved.promise);
  await show(<ReviewReceiptScreen />);
  await act(async () => { button('Save transaction').props.onPress(); });
  expect(tree.root.findByType('ScrollView' as never).props.pointerEvents).toBe('none');
  expect(tree.root.findAllByType('TextInput' as never).map((node) => node.props.editable)).toEqual([false, false, false, false]);
  await act(async () => saved.done(row('draft')));
  expect(m.clearDraft).toHaveBeenCalledWith('draft');
  expect(m.forget).toHaveBeenCalledWith('a', 'draft');
  expect(m.reset).toHaveBeenCalledTimes(1);
});
const headerBack = () => act(async () => { tree.root.findAllByType('Pressable' as never)[0].props.onPress(); });
test('Back is held while the receipt is being written, then works again', async () => {
  vi.useFakeTimers({ now: new Date('2026-12-28T04:00:00Z'), toFake: ['Date'] });
  m.draft = draft(); const saved = later<any>(); m.saveReceipt.mockReturnValue(saved.promise);
  await show(<ReviewReceiptScreen />);
  expect(m.hardwareBack.map((listener) => listener())).toEqual([false]);
  await act(async () => { button('Save transaction').props.onPress(); });
  expect(m.hardwareBack.map((listener) => listener())).toEqual([true]);
  await headerBack();
  expect(m.back).not.toHaveBeenCalled();
  vi.setSystemTime(new Date('2026-12-28T04:00:31Z'));
  expect(m.hardwareBack.map((listener) => listener())).toEqual([false]);
  await headerBack();
  expect(m.back).toHaveBeenCalledTimes(1);
  await act(async () => saved.done(row('draft')));
});
test('Back works again after a failed save', async () => {
  m.draft = draft(); m.saveReceipt.mockRejectedValue(new Error('offline'));
  await show(<ReviewReceiptScreen />);
  await press('Save transaction');
  await headerBack();
  expect(m.back).toHaveBeenCalledTimes(1);
});
test('the same photo opened again waits for its first save instead of starting another', async () => {
  m.draft = draft({ uploading: true });
  await show(<ReviewReceiptScreen />);
  await press('Save transaction');
  expect(m.saveReceipt).not.toHaveBeenCalled();
  expect(m.draft.uploading).toBe(true);
  expect(text()).toContain('This receipt is already being saved.');
});
test('leaving Review during a save does not pull the user back', async () => {
  m.draft = draft(); const saved = later<any>(); m.saveReceipt.mockReturnValue(saved.promise);
  await show(<ReviewReceiptScreen />);
  await act(async () => { button('Save transaction').props.onPress(); });
  m.draft.uploading = true;
  await act(async () => tree.unmount());
  await act(async () => saved.done(row('draft')));
  expect(m.alerts).toHaveBeenCalledTimes(1);
  expect(m.reset).not.toHaveBeenCalled();
  expect(m.draft.cancelled).toBe(true);
  // Its result was not seen, so the next scan must still recognise it.
  expect(m.forget).not.toHaveBeenCalled();
});
test('leaving after the write was sent cannot call it back', async () => {
  m.draft = draft(); m.saveReceipt.mockImplementation((_user, _input, state) => { state.uploading = true; state.sent = true; return new Promise(() => {}); });
  await show(<ReviewReceiptScreen />);
  await act(async () => { button('Save transaction').props.onPress(); });
  await act(async () => tree.unmount());
  expect(m.draft.cancelled).toBeUndefined();
});
test('a scan started from Edit updates that transaction', async () => {
  m.draft = draft({ replacesId: 'tx-1' }); m.replaceReceipt.mockResolvedValue({ previous: row('tx-1'), saved: row('tx-1', food) });
  await show(<ReviewReceiptScreen />);
  await press('Save transaction');
  expect(m.saveReceipt).not.toHaveBeenCalled();
  expect(m.replaceReceipt.mock.calls[0].slice(0, 2)).toEqual(['a', 'tx-1']);
  expect(m.alerts).toHaveBeenCalledWith('a', expect.objectContaining({ category_id: 2 }), expect.objectContaining({ category_id: 1 }));
});
test('Review loads categories again on Save and refuses 12,50', async () => {
  m.draft = draft(); m.categories.mockRejectedValueOnce(new Error('offline'));
  await show(<ReviewReceiptScreen />);
  expect(text()).toContain('Could not load categories.');
  await press('Save transaction');
  expect(text()).toContain('Food');
  await act(async () => field('18.50').props.onChangeText('12,50'));
  await press('Save transaction');
  expect(m.saveReceipt).not.toHaveBeenCalled();
});

test('deleting returns to the history', async () => {
  m.params = { transactionId: 'tx-1' }; m.one.mockResolvedValue({ ...row('tx-1'), receipt_image_path: 'a/r.jpg' });
  m.remove.mockResolvedValue(null);
  await show(<TransactionDetailScreen />);
  await press('Delete transaction');
  await act(async () => { await m.dialog.mock.calls[0][2][1].onPress(); });
  expect(m.remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'tx-1', receipt_image_path: 'a/r.jpg', updated_at: 'v1' }), 'a');
  expect(text()).not.toContain('Could not delete this transaction.');
  expect(m.reset).toHaveBeenCalledTimes(1);
});
test('deleting an outdated page shows the newer version instead', async () => {
  m.params = { transactionId: 'tx-1' }; m.one.mockResolvedValue(row('tx-1')); m.remove.mockResolvedValue({ ...row('tx-1'), amount: 41 });
  await show(<TransactionDetailScreen />);
  await press('Delete transaction');
  await act(async () => { await m.dialog.mock.calls[0][2][1].onPress(); });
  expect(text()).toContain('-RM 41.00');
  expect(m.reset).not.toHaveBeenCalled();
});
test('the page reads the transaction again whenever the user comes back to it', async () => {
  m.params = { transactionId: 'tx-1' }; m.one.mockResolvedValueOnce(row('tx-1')).mockResolvedValueOnce({ ...row('tx-1'), amount: 41 });
  m.focus.length = 0;
  await show(<TransactionDetailScreen />);
  await act(async () => { m.focus.at(-1)!(); });
  expect(text()).toContain('-RM 41.00');
});
const images = () => tree.root.findAllByType('Image' as never).map((node) => node.props.source.uri);
test('an old photo link that arrives late never replaces the newer photo', async () => {
  const oldLink = later<string>();
  m.params = { transactionId: 'tx-1' }; m.focus.length = 0;
  m.sign.mockReturnValueOnce(oldLink.promise).mockResolvedValueOnce('new-link');
  m.one.mockResolvedValueOnce({ ...row('tx-1'), receipt_image_path: 'a/old.jpg' }).mockResolvedValueOnce({ ...row('tx-1'), receipt_image_path: 'a/new.jpg' });
  await show(<TransactionDetailScreen />);
  await act(async () => { m.focus.at(-1)!(); });
  expect(images()).toEqual(['new-link']);
  await act(async () => oldLink.done('old-link'));
  expect(images()).toEqual(['new-link']);
});
test('when the new photo cannot be loaded, the old one is not shown in its place', async () => {
  m.params = { transactionId: 'tx-1' }; m.focus.length = 0;
  m.sign.mockResolvedValueOnce('old-link').mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('new-link');
  m.one.mockResolvedValueOnce({ ...row('tx-1'), receipt_image_path: 'a/old.jpg' }).mockResolvedValue({ ...row('tx-1'), receipt_image_path: 'a/new.jpg' });
  await show(<TransactionDetailScreen />);
  expect(images()).toEqual(['old-link']);
  await act(async () => { m.focus.at(-1)!(); });
  expect(images()).toEqual([]);
  expect(text()).toContain('Could not load this transaction.');
  await act(async () => { m.focus.at(-1)!(); });
  expect(images()).toEqual(['new-link']);
  expect(text()).not.toContain('Could not load this transaction.');
});
test('a real delete failure still says so', async () => {
  m.params = { transactionId: 'tx-1' }; m.one.mockResolvedValue({ ...row('tx-1'), receipt_image_path: 'a/r.jpg' }); m.remove.mockRejectedValue(new Error('offline'));
  await show(<TransactionDetailScreen />);
  await press('Delete transaction');
  await act(async () => { await m.dialog.mock.calls[0][2][1].onPress(); });
  expect(text()).toContain('Could not delete this transaction.');
  expect(m.reset).not.toHaveBeenCalled();
});

const refresh = () => tree.root.findAllByType('ScrollView' as never).find((node) => node.props.refreshControl)!.props.refreshControl.props.onRefresh();
const rows = () => tree.root.findAllByType('Row' as never).map((node) => node.props.transaction.id);
test('a slow old history request cannot hide newer records', async () => {
  m.all.mockResolvedValueOnce([row('one')]);
  await show(<TransactionsScreen />);
  const old = later<any>(); m.all.mockReturnValueOnce(old.promise).mockResolvedValueOnce([row('one'), row('two')]);
  await act(async () => { refresh(); refresh(); });
  await act(async () => old.done([row('one')]));
  expect(rows()).toEqual(['one', 'two']);
});
test('a filter whose last transaction is gone falls back to All', async () => {
  m.all.mockResolvedValueOnce([row('bus'), row('rice', food)]).mockResolvedValueOnce([row('rice', food)]);
  await show(<TransactionsScreen />);
  await press('Transport');
  expect(rows()).toEqual(['bus']);
  await act(async () => { refresh(); });
  expect(rows()).toEqual(['rice']);
});
test('TODAY follows Malaysia time just after midnight', async () => {
  vi.useFakeTimers({ now: new Date('2026-12-31T16:30:00Z'), toFake: ['Date'] });
  m.all.mockResolvedValue([row('new', food, '2027-01-01'), row('old', food, '2026-12-31')]);
  await show(<TransactionsScreen />);
  expect(text().filter((line) => line === 'TODAY')).toHaveLength(1);
  expect(text()).toContain('31 DECEMBER 2026');
});
