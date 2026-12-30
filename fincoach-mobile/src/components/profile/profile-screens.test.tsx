import { useEffect, type ComponentType } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// These tests are kept outside src/app, where every file becomes a screen.
import EditProfileScreen from '@/app/profile/edit';
import ProfileSetupScreen from '@/app/profile/setup';
import { AuthProvider, useAuth } from '@/lib/auth-context';

// The real screens, the real provider and the real data functions run here, against a small
// pretend server that can delay, refuse, cut short or lose the answer of any request.

type Row = Record<string, unknown>;
type Kind = 'read profile' | 'save profile' | 'read categories' | 'read tracked' | 'save tracked' | 'upload photo';
type Rule = {
  /** The request reaches the server only after this. */
  arrives?: Promise<unknown>;
  /** The server has answered already, but the answer reaches the phone only after this. */
  answers?: Promise<unknown>;
  fails?: 'refused' | 'offline' | 'lost reply';
  /** The server sends no more than this many rows. */
  cut?: number;
};

const fx = vi.hoisted(() => ({
  server: null as unknown as { from: (table: string) => unknown; rpc: unknown; storage: unknown },
  session: null as { user: { id: string; email: string } } | null,
  listener: null as null | ((event: string, session: unknown) => void),
  back: vi.fn(), push: vi.fn(), replace: vi.fn(), dialog: vi.fn(), pick: vi.fn(),
  hardwareBack: [] as (() => boolean)[],
  /** Another page opens over the screen, and closes again. */
  coverScreen: () => {}, uncoverScreen: () => {},
  signIns: 0,
  /** Waiting for an earlier request gives up at once, as after a long time. */
  waitIsOver: false,
}));

vi.mock('@expo/vector-icons', () => ({ MaterialIcons: 'Icon' }));
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('expo-image-picker', () => ({
  default: undefined, launchImageLibraryAsync: fx.pick, requestMediaLibraryPermissionsAsync: async () => ({ granted: true }),
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    router: { back: fx.back, push: fx.push, replace: fx.replace },
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(() => {
      let stop = effect();
      fx.coverScreen = () => { stop?.(); stop = undefined; };
      fx.uncoverScreen = () => { stop = effect(); };
      return () => stop?.();
    }, [effect]),
  };
});
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', AppState: { addEventListener: () => ({ remove: () => {} }) },
  BackHandler: {
    addEventListener: (_: string, listener: () => boolean) => {
      fx.hardwareBack.push(listener);
      return { remove: () => { fx.hardwareBack.splice(fx.hardwareBack.indexOf(listener), 1); } };
    },
  },
  Platform: { OS: 'android' }, Pressable: 'Pressable', ScrollView: 'ScrollView', StatusBar: { currentHeight: 24 }, View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/components/categories/category-icon', () => ({ CategoryIcon: 'CategoryIcon' }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text', AppTextInput: 'TextInput' }));
vi.mock('@/components/ui/app-dialog', () => ({ appDialog: { open: fx.dialog } }));

// Everything the provider needs that has nothing to do with the profile.
vi.mock('expo-linking', () => ({ createURL: (path: string) => path }));
vi.mock('expo-auth-session', () => ({ makeRedirectUri: () => '' }));
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => {} }));
vi.mock('@react-native-google-signin/google-signin', () => ({ GoogleSignin: { configure: () => {} } }));
vi.mock('@/lib/alerts', () => ({ deactivateDevice: async () => {} }));
vi.mock('@/lib/backup-orchestrator', () => ({ runEligibleAutomaticBackup: async () => {} }));
vi.mock('@/lib/env', () => ({ googleAuthWebClientId: '', isGoogleOAuthConfigured: false, isSupabaseConfigured: true }));
vi.mock('@/lib/export-files', () => ({ clearCurrentExportUnlessOwner: () => {}, currentSignIn: () => fx.signIns }));
vi.mock('@/lib/notification-platform', () => ({ getCurrentExpoPushToken: () => null, setCurrentExpoPushToken: () => {} }));
vi.mock('@/lib/pending-sign-out', () => ({ forgetPendingSignOut: async () => {}, rememberPendingSignOut: async () => {} }));
vi.mock('@/lib/auth-session', () => ({
  clearSession: async () => ({ removed: true, serverConfirmed: true, settled: Promise.resolve() }),
  findUnfinishedSignOut: async () => 'none',
  readSession: async () => (fx.session ? { status: 'ready', session: fx.session } : { status: 'empty' }),
  savedSessionOwner: async () => fx.session?.user.id ?? null,
  within: async (work: Promise<unknown>) => Promise.race([
    work.catch(() => undefined), new Promise((giveUp) => { if (fx.waitIsOver) setTimeout(giveUp, 0); }),
  ]),
}));
vi.mock('@/lib/supabase', () => ({
  hadSavedSession: Promise.resolve(true),
  supabase: {
    auth: {
      getUser: async () => ({ data: { user: fx.session?.user ?? null }, error: null }),
      onAuthStateChange: (listener: (event: string, session: unknown) => void) => {
        fx.listener = listener;
        return { data: { subscription: { unsubscribe: () => { fx.listener = null; } } } };
      },
      startAutoRefresh: () => {}, stopAutoRefresh: () => {},
    },
    from: (table: string) => fx.server.from(table),
    rpc: (...args: unknown[]) => (fx.server.rpc as (...values: unknown[]) => unknown)(...args),
    get storage() { return fx.server.storage; },
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---- The pretend server ----
let profiles: Row[];
let categories: { id: number; name: string; user_id: string | null }[];
let tracked: Record<string, number[]>;
let rules: Partial<Record<Kind, Rule[]>>;
let log: { kind: Kind; sent?: unknown }[];

const plan = (kind: Kind, ...next: Rule[]) => { rules[kind] = [...(rules[kind] ?? []), ...next]; };
const sent = (kind: Kind) => log.filter((entry) => entry.kind === kind).map((entry) => entry.sent);
const profileOf = (id: string) => profiles.find((row) => row.id === id)!;

/** Every change counts, so a test can tell which of two answers is the older one. */
const change = (row: Row, values: Row) => Object.assign(row, values, { version: Number(row.version) + 1 });

type Answer = { data: unknown; error: unknown; count?: number | null };
const lostConnection: Answer = { data: null, error: { message: 'TypeError: Network request failed', code: '' }, count: null };

async function request(kind: Kind, body: unknown, run: (rule: Rule) => Answer): Promise<Answer> {
  log.push({ kind, sent: body });
  const rule = rules[kind]?.shift() ?? {};
  await rule.arrives;
  if (rule.fails === 'offline') return lostConnection;
  if (rule.fails === 'refused') return { data: null, error: { message: 'permission denied', code: '42501' }, count: null };
  const answer = run(rule);
  await rule.answers;
  onAnswer(kind, answer, rule.fails !== 'lost reply', body);
  return rule.fails === 'lost reply' ? lostConnection : answer;
}
/** Told about every request the server carried out, and whether its answer reached the phone. */
let onAnswer: (kind: Kind, answer: Answer, arrived: boolean, body: unknown) => void;

function table(name: string) {
  const filters: [string, unknown][] = [];
  let patch: Row | null = null;
  let columns = '*';
  let range: [number, number] | null = null;
  const matching = (rows: Row[]) => rows.filter((row) => filters.every(([column, value]) => row[column] === value));

  const list = () => request(name === 'categories' ? 'read categories' : 'read tracked', undefined, (rule) => {
    const rows = name === 'categories'
      ? [...categories]
      : Object.entries(tracked).flatMap(([user_id, ids]) => ids.map((category_id) => ({ user_id, category_id })));
    const found = matching(rows as Row[]).sort((a, b) => Number(a.category_id ?? a.id) - Number(b.category_id ?? b.id));
    const page = found.slice(range?.[0] ?? 0, (range?.[1] ?? 1e6) + 1).slice(0, rule.cut);
    const [as, column] = columns.split(':');
    return { data: column ? page.map((row) => ({ [as]: row[column] })) : page, error: null, count: found.length };
  });
  const oneProfile = (missing: Answer) => request(patch ? 'save profile' : 'read profile', patch, () => {
    const [row] = matching(profiles);
    if (!row) return missing;
    if (patch) change(row, patch);
    return { data: { ...row }, error: null };
  });
  const query = {
    select: (wanted = '*') => { columns = wanted; return query; },
    // The time of a save comes from the phone and is not what these tests look at.
    update: ({ updated_at: _time, ...values }: Row) => { patch = values; return query; },
    eq: (column: string, value: unknown) => { filters.push([column, value]); return query; },
    is: (column: string, value: unknown) => { filters.push([column, value]); return query; },
    order: () => query,
    range: (from: number, to: number) => { range = [from, to]; return list(); },
    maybeSingle: () => oneProfile({ data: null, error: null }),
    single: () => oneProfile({ data: null, error: { message: 'no rows', code: 'PGRST116' } }),
    then: (done: (answer: Answer) => unknown, failed?: (error: unknown) => unknown) => list().then(done, failed),
  };
  return query;
}

const server = {
  from: table,
  rpc: (_: string, { p_user_id, p_category_ids }: { p_user_id: string; p_category_ids: number[] }) => request('save tracked', p_category_ids, () => {
    if (p_category_ids.some((id) => !categories.some((category) => category.id === id))) {
      return { data: null, error: { message: 'Invalid tracked category', code: 'P0001' } };
    }
    tracked[p_user_id] = [...p_category_ids];
    return { data: null, error: null };
  }),
  storage: {
    from: () => ({
      upload: () => request('upload photo', undefined, () => ({ data: {}, error: null })),
      getPublicUrl: () => ({ data: { publicUrl: 'https://photos.test/student' } }),
    }),
  },
};

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((done) => { release = done; });
  return { promise, release: async () => { release(); await settle(); } };
}

// ---- The phone ----
let page: ReactTestRenderer | null = null;
let auth: ReturnType<typeof useAuth>;
function Probe() {
  const current = useAuth();
  useEffect(() => { auth = current; }, [current]);
  return null;
}
/** Lets everything that is not held back finish. Real timers would take most of the time of these tests. */
const settle = () => act(async () => {
  for (let turn = 0; turn < 6; turn += 1) {
    vi.advanceTimersByTime(1);
    await new Promise((done) => setImmediate(done));
  }
});
const signIn = (id: string) => { fx.signIns += 1; fx.session = { user: { id, email: `${id}@example.test` } }; };

/** As in the app, a screen opens only after the start has found the signed-in person. */
async function open(Page: ComponentType) {
  await act(async () => { page = create(<AuthProvider><Probe /></AuthProvider>); });
  await settle();
  await act(async () => { page!.update(<AuthProvider><Probe /><Page /></AuthProvider>); });
  await settle();
}
/** Leaves the screen while the rest of the app stays open. */
async function leaveScreen() {
  await act(async () => { page!.update(<AuthProvider><Probe /></AuthProvider>); });
}
async function openAgain(Page: ComponentType) {
  await leaveScreen();
  await act(async () => { page!.update(<AuthProvider><Probe /><Page /></AuthProvider>); });
  await settle();
}
async function closePage() {
  const last = page;
  page = null;
  await act(async () => { last?.unmount(); });
}

const all = (type: string) => page!.root.findAllByType(type as never);
const texts = () => all('Text').map((item) => item.children.join(''));
const shownText = () => texts().join('\n');
const labelled = (item: ReactTestInstance, label: string) => item.findAllByType('Text' as never).some((text) => text.children.join('') === label);
const button = (label: string) => all('Pressable').find((item) => labelled(item, label))!;
/** Presses like a finger: a disabled button does nothing. */
async function press(label: string) {
  const target = button(label);
  expect(target, `button ${label}`).toBeDefined();
  await act(async () => { if (!target.props.disabled) target.props.onPress(); });
  await settle();
}
const backArrow = () => all('Pressable').find((item) => item.findAllByType('Icon' as never).some((icon) => icon.props.name === 'arrow-back'))!;
const pressBackArrow = async () => { await act(async () => { if (!backArrow().props.disabled) backArrow().props.onPress(); }); };
/** What the newest Android Back listener answers. False lets the system leave the screen. */
const androidBackIsHeld = () => fx.hardwareBack.some((listener) => listener());
const amountBox = () => all('TextInput').find((item) => item.props.keyboardType === 'decimal-pad')!;
const nameBox = () => all('TextInput').find((item) => item.props.keyboardType !== 'decimal-pad')!;
/** Types even while the box is locked: a key press can already be on its way when it locks. */
const typeInto = async (box: () => ReactTestInstance, value: string) => { await act(async () => { box().props.onChangeText(value); }); };
const isChosen = (label: string) => button(label).props.style.borderColor !== 'transparent';
const toLastStep = async () => { for (let step = 0; step < 3; step += 1) await press('Continue'); };
/** Something else in the app, such as a renewed login, makes the provider read the profile again. */
const renewLogin = async () => { await act(async () => { fx.listener!('TOKEN_REFRESHED', { ...fx.session }); }); await settle(); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  profiles = ['student', 'other'].map((id) => ({
    id, full_name: id === 'student' ? 'Alex' : 'Sam', monthly_allowance: 1200, university: 'UMS Labuan', year_of_study: 'Year 2',
    income_source: 'PTPTN', financial_status: 'Stable', coaching_style: null, avatar_url: null,
    onboarding_completed: true, spending_records_consent: 'granted', version: 1,
  }));
  categories = [{ id: 2, name: 'Food', user_id: null }, { id: 3, name: 'Rent', user_id: null }, { id: 4, name: 'Travel', user_id: null }];
  tracked = { student: [2], other: [4] };
  rules = {}; log = [];
  onAnswer = () => {};
  fx.server = server;
  fx.hardwareBack.length = 0;
  fx.waitIsOver = false;
  fx.dialog.mockResolvedValue(true);
  signIn('student');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => { if (page) await closePage(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Edit Profile: tracked categories that could not be read are never overwritten', () => {
  it('saves only the allowance after a failed read, and Retry brings the choices back', async () => {
    plan('read tracked', { fails: 'refused' });
    await open(EditProfileScreen);
    await typeInto(amountBox, '900');
    await press('Retry');
    expect(isChosen('Food')).toBe(true);
    expect(amountBox().props.value).toBe('900');
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(900);
    expect(sent('save tracked')).toEqual([]);
  });

  it('saves only the name while the read is still running', async () => {
    const slow = deferred();
    plan('read tracked', { answers: slow.promise });
    await open(EditProfileScreen);
    await typeInto(nameBox, 'Nora');
    await press('Save Changes');
    expect(sent('save profile')).toEqual([{ full_name: 'Nora' }]);
    expect(sent('save tracked')).toEqual([]);
    expect(tracked.student).toEqual([2]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('reads the rest of a list that the server cut short', async () => {
    tracked.student = [2, 3];
    plan('read tracked', { cut: 1 });
    await open(EditProfileScreen);
    expect([isChosen('Food'), isChosen('Rent')]).toEqual([true, true]);
    await typeInto(amountBox, '950');
    await press('Save Changes');
    expect(tracked.student).toEqual([2, 3]);
    expect(sent('save tracked')).toEqual([]);
  });

  it('refuses a list that hides one of the tracked categories', async () => {
    tracked.student = [2, 99];
    await open(EditProfileScreen);
    expect(button('Food')).toBeUndefined();
    expect(button('Retry')).toBeDefined();
    await typeInto(nameBox, 'Nora');
    await press('Save Changes');
    expect(tracked.student).toEqual([2, 99]);
  });

  it('still clears every category when the user deselects the last one', async () => {
    await open(EditProfileScreen);
    await press('Food');
    await press('Save Changes');
    expect(sent('save tracked')).toEqual([[]]);
    expect(sent('save profile')).toEqual([]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('writes nothing when nothing changed', async () => {
    await open(EditProfileScreen);
    await press('Rent');
    await press('Rent');
    await typeInto(nameBox, 'Alex ');
    await typeInto(amountBox, '1,200.00');
    await press('Save Changes');
    expect([...sent('save tracked'), ...sent('save profile')]).toEqual([]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });
});

describe('Edit Profile: a late or changed profile', () => {
  it('never offers empty answers while the profile is missing', async () => {
    plan('read profile', { fails: 'offline' }, { fails: 'offline' });
    await open(EditProfileScreen);
    expect(button('Save Changes')).toBeUndefined();
    await press('Retry');
    expect(nameBox().props.value).toBe('Alex');
    expect(amountBox().props.value).toBe('1200');
    await typeInto(nameBox, 'Nora');
    await press('Save Changes');
    expect(profileOf('student')).toMatchObject({ full_name: 'Nora', monthly_allowance: 1200, university: 'UMS Labuan' });
  });

  it('shows a newer allowance and leaves it out of a name-only save', async () => {
    await open(EditProfileScreen);
    await typeInto(nameBox, 'Nora');
    profileOf('student').monthly_allowance = 900;
    await renewLogin();
    expect(amountBox().props.value).toBe('900');
    expect(nameBox().props.value).toBe('Nora');
    await press('Save Changes');
    expect(sent('save profile')).toEqual([{ full_name: 'Nora' }]);
    expect(profileOf('student').monthly_allowance).toBe(900);
  });

  it('keeps a newer allowance that this phone has not seen', async () => {
    await open(EditProfileScreen);
    profileOf('student').monthly_allowance = 900;
    await typeInto(nameBox, 'Nora');
    await press('Save Changes');
    expect(profileOf('student')).toMatchObject({ full_name: 'Nora', monthly_allowance: 900 });
  });

  it('shows both values when the same answer changed elsewhere, and saves only after a second tap', async () => {
    await open(EditProfileScreen);
    await typeInto(amountBox, '800');
    profileOf('student').monthly_allowance = 900;
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(900);
    expect(amountBox().props.value).toBe('800');
    expect(shownText()).toContain('RM 900.00');
    expect(fx.back).not.toHaveBeenCalled();
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(800);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('asks for a review when the change arrived before Save was tapped', async () => {
    await open(EditProfileScreen);
    await typeInto(amountBox, '800');
    profileOf('student').monthly_allowance = null;
    await renewLogin();
    expect(amountBox().props.value).toBe('800');
    await press('Save Changes');
    expect(sent('save profile')).toEqual([]);
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(800);
  });

  it('stops for review when the categories changed elsewhere, and loses neither change', async () => {
    await open(EditProfileScreen);
    await press('Rent');
    tracked.student = [2, 4];
    await press('Save Changes');
    expect(sent('save tracked')).toEqual([]);
    expect(fx.back).not.toHaveBeenCalled();
    expect(['Food', 'Rent', 'Travel'].map(isChosen)).toEqual([true, true, true]);
    await press('Save Changes');
    expect(tracked.student).toEqual([2, 3, 4]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('drops a chosen category that was deleted elsewhere instead of failing for good', async () => {
    await open(EditProfileScreen);
    await press('Rent');
    await press('Travel');
    categories = categories.filter((category) => category.id !== 3);
    await press('Save Changes');
    expect(button('Rent')).toBeUndefined();
    await press('Save Changes');
    expect(tracked.student).toEqual([2, 4]);
  });
});

describe('Edit Profile: requests that fail or lose their answer', () => {
  it('says that only the profile was saved, and retries only the categories', async () => {
    plan('save tracked', { fails: 'refused' });
    await open(EditProfileScreen);
    await typeInto(amountBox, '800');
    await press('Rent');
    await press('Save Changes');
    expect(texts()).toContain('Profile saved. Your category changes still need to be saved.');
    expect(isChosen('Rent')).toBe(true);
    expect(fx.back).not.toHaveBeenCalled();
    await press('Save Changes');
    expect(sent('save profile')).toEqual([{ monthly_allowance: 800 }]);
    expect(tracked.student).toEqual([2, 3]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('counts saves as done when only their answers were lost', async () => {
    plan('save profile', { fails: 'lost reply' });
    plan('save tracked', { fails: 'lost reply' });
    await open(EditProfileScreen);
    await typeInto(amountBox, '800');
    await press('Rent');
    await press('Save Changes');
    expect(sent('save profile')).toHaveLength(1);
    expect(sent('save tracked')).toHaveLength(1);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('says it could not confirm a save, then checks before it repeats anything', async () => {
    plan('save profile', { fails: 'lost reply' });
    await open(EditProfileScreen);
    plan('read profile', { fails: 'offline' }, { fails: 'offline' });
    await typeInto(amountBox, '800');
    await press('Save Changes');
    expect(texts()).toContain('We couldn’t confirm your changes. Check your connection and try again.');
    expect(amountBox().props.value).toBe('800');
    expect(fx.back).not.toHaveBeenCalled();
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(800);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('checks the categories first when their last save could not be confirmed', async () => {
    plan('save tracked', { fails: 'lost reply' });
    await open(EditProfileScreen);
    await press('Rent');
    // The read before the save works; the one that would confirm it does not.
    plan('read tracked', {}, { fails: 'offline' });
    await press('Save Changes');
    expect(shownText()).toContain('We couldn’t confirm your changes.');
    await press('Save Changes');
    expect(sent('save tracked')).toEqual([[2, 3]]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('keeps every answer when the phone is offline', async () => {
    plan('save profile', { fails: 'offline' });
    await open(EditProfileScreen);
    await typeInto(amountBox, '800');
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(1200);
    expect(amountBox().props.value).toBe('800');
    expect(fx.back).not.toHaveBeenCalled();
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(800);
  });
});

describe('Edit Profile: after a save that could not be confirmed', () => {
  const NOT_CONFIRMED = 'We couldn’t confirm your changes. Check your connection and try again.';
  /** RM800 is stored, but the phone could not find that out. */
  async function loseAmountAnswer() {
    await open(EditProfileScreen);
    plan('save profile', { fails: 'lost reply' });
    plan('read profile', { fails: 'offline' }, { fails: 'offline' });
    await typeInto(amountBox, '800');
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(800);
    expect(texts()).toContain(NOT_CONFIRMED);
    log = [];
  }
  /** Food and Rent are stored, but the phone could not find that out. */
  async function loseCategoryAnswer() {
    await open(EditProfileScreen);
    plan('save tracked', { fails: 'lost reply' });
    plan('read tracked', {}, { fails: 'offline' });
    await press('Rent');
    await press('Save Changes');
    expect(tracked.student).toEqual([2, 3]);
    expect(texts()).toContain(NOT_CONFIRMED);
    log = [];
  }

  it('looks before it repeats the same amount', async () => {
    await loseAmountAnswer();
    await press('Save Changes');
    expect(log.map((entry) => entry.kind)).toEqual(['read profile']);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('really saves the old amount when the user typed it back', async () => {
    await loseAmountAnswer();
    await typeInto(amountBox, '1200');
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(1200);
    expect(log[0].kind).toBe('read profile');
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('keeps the old amount that was typed back when the profile is read again by itself', async () => {
    await loseAmountAnswer();
    await typeInto(amountBox, '1200');
    await renewLogin();
    expect(amountBox().props.value).toBe('1200');
    expect(shownText()).not.toContain('somewhere else');
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(1200);
  });

  it('stays open while it still cannot find out, whatever is typed', async () => {
    await loseAmountAnswer();
    await typeInto(amountBox, '1200');
    plan('read profile', { fails: 'offline' });
    await press('Save Changes');
    expect(texts()).toContain(NOT_CONFIRMED);
    expect(amountBox().props.value).toBe('1200');
    expect(sent('save profile')).toEqual([]);
    expect(fx.back).not.toHaveBeenCalled();
  });

  it('asks for a review when a third value is stored by then', async () => {
    await loseAmountAnswer();
    await typeInto(amountBox, '1200');
    profileOf('student').monthly_allowance = 950;
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(950);
    expect(amountBox().props.value).toBe('1200');
    expect(shownText()).toContain('RM 950.00');
    expect(fx.back).not.toHaveBeenCalled();
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(1200);
  });

  it('never opens an income draft for another amount than the one on the screen', async () => {
    await loseAmountAnswer();
    await typeInto(amountBox, '1200');
    fx.dialog.mockResolvedValueOnce(false);
    await press('Record monthly income');
    expect(fx.push).not.toHaveBeenCalled();
    expect(log).toEqual([]);
    await press('Record monthly income');
    expect(fx.push).toHaveBeenCalledTimes(1);
    expect(profileOf('student').monthly_allowance).toBe(1200);
  });

  it('shows the stored amount first when the screen was closed and opened again', async () => {
    await loseAmountAnswer();
    await openAgain(EditProfileScreen);
    expect(amountBox().props.value).toBe('1200');
    await press('Record monthly income');
    expect(fx.push).not.toHaveBeenCalled();
    expect(amountBox().props.value).toBe('800');
    await press('Record monthly income');
    expect(fx.push).toHaveBeenCalledTimes(1);
    expect(sent('save profile')).toEqual([]);
  });

  it('really removes a category that the user deselected again', async () => {
    await loseCategoryAnswer();
    await press('Rent');
    await press('Save Changes');
    expect(tracked.student).toEqual([2]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('stays open while the categories still cannot be checked', async () => {
    await loseCategoryAnswer();
    await press('Rent');
    plan('read tracked', { fails: 'offline' });
    await press('Save Changes');
    expect(texts()).toContain(NOT_CONFIRMED);
    expect(sent('save tracked')).toEqual([]);
    expect(fx.back).not.toHaveBeenCalled();
    await press('Save Changes');
    expect(tracked.student).toEqual([2]);
  });

  it.each([
    ['was stored', [2, 3, 4]], ['was not stored', [2, 4]],
  ])('keeps the choices of both phones when that save %s and Travel was added elsewhere', async (_, stored) => {
    await loseCategoryAnswer();
    await press('Rent');
    tracked.student = stored;
    await press('Save Changes');
    expect(['Food', 'Rent', 'Travel'].map(isChosen)).toEqual([true, false, true]);
    expect(fx.back).not.toHaveBeenCalled();
    await press('Save Changes');
    expect(tracked.student).toEqual([2, 4]);
  });
});

describe('Edit Profile: a save that takes very long', () => {
  it('never lets an old category save arrive after a newer one', async () => {
    const slow = deferred();
    plan('save tracked', { arrives: slow.promise });
    await open(EditProfileScreen);
    await press('Rent');
    await press('Save Changes');
    fx.waitIsOver = true;
    await openAgain(EditProfileScreen);
    // What will be stored is not known yet, so there is nothing to choose from.
    expect(button('Travel')).toBeUndefined();
    await slow.release();
    await press('Retry');
    expect(['Food', 'Rent', 'Travel'].map(isChosen)).toEqual([true, true, false]);
    await press('Travel');
    await press('Save Changes');
    expect(tracked.student).toEqual([2, 3, 4]);
  });

  it('says that an earlier change is still being saved, and sends nothing meanwhile', async () => {
    const slow = deferred();
    plan('save profile', { arrives: slow.promise });
    await open(EditProfileScreen);
    await typeInto(amountBox, '800');
    await press('Save Changes');
    fx.waitIsOver = true;
    await openAgain(EditProfileScreen);
    await typeInto(nameBox, 'Nora');
    await press('Save Changes');
    expect(shownText()).toContain('still being saved');
    expect(sent('save profile')).toEqual([{ monthly_allowance: 800 }]);
    expect(fx.back).not.toHaveBeenCalled();
    await slow.release();
    expect([nameBox().props.value, amountBox().props.value]).toEqual(['Nora', '800']);
    await press('Save Changes');
    expect(profileOf('student')).toMatchObject({ full_name: 'Nora', monthly_allowance: 800 });
  });
});

describe('Edit Profile: the profile is read while a save is still on its way', () => {
  const NOT_CONFIRMED = 'We couldn’t confirm your changes. Check your connection and try again.';
  /** RM800 is stored, then another phone stores RM950, and this phone hears of RM950 first. */
  async function hearNewerAmountFirst() {
    const slow = deferred();
    await open(EditProfileScreen);
    plan('save profile', { answers: slow.promise });
    await typeInto(amountBox, '800');
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(800);
    profileOf('student').monthly_allowance = 950;
    await renewLogin();
    return slow;
  }

  it('does not call the older amount saved while it cannot look again', async () => {
    const slow = await hearNewerAmountFirst();
    plan('read profile', { fails: 'offline' }, { fails: 'offline' }, { fails: 'offline' });
    await slow.release();
    expect(texts()).toContain(NOT_CONFIRMED);
    expect(fx.back).not.toHaveBeenCalled();
    await openAgain(EditProfileScreen);
    await press('Record monthly income');
    expect(fx.push).not.toHaveBeenCalled();
    expect(texts()).toContain(NOT_CONFIRMED);
    // Connected again: what is really stored is shown, and the draft is opened for that amount.
    await press('Record monthly income');
    expect(amountBox().props.value).toBe('950');
    if (!fx.push.mock.calls.length) await press('Record monthly income');
    expect(fx.push).toHaveBeenCalledTimes(1);
    expect(profileOf('student').monthly_allowance).toBe(950);
  });

  it('shows the newer amount for review when it can look again', async () => {
    const slow = await hearNewerAmountFirst();
    await slow.release();
    expect(fx.back).not.toHaveBeenCalled();
    expect(amountBox().props.value).toBe('800');
    expect(shownText()).toContain('RM 950.00');
    expect(profileOf('student').monthly_allowance).toBe(950);
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(800);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('does not keep a saved amount as a draft when a newer one arrives in the same moment', async () => {
    const save = deferred();
    const early = deferred();
    await open(EditProfileScreen);
    await typeInto(amountBox, '800');
    plan('save profile', { answers: save.promise });
    await press('Record monthly income');
    plan('read profile', { answers: early.promise });
    await renewLogin();
    profileOf('student').monthly_allowance = 1200;
    await save.release();
    await early.release();
    // The newer amount is shown for review, and saving does not undo it.
    expect(fx.push).not.toHaveBeenCalled();
    expect(amountBox().props.value).toBe('1200');
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(1200);
    expect(sent('save profile')).toHaveLength(1);
  });

  it.each([[true, 0], [false, 1]])('handles a read from before the save arrived, offline afterwards: %s', async (offline, closed) => {
    const slow = deferred();
    await open(EditProfileScreen);
    plan('save profile', { arrives: slow.promise });
    await typeInto(amountBox, '800');
    await press('Save Changes');
    profileOf('student').full_name = 'Alexander';
    await renewLogin();
    if (offline) plan('read profile', { fails: 'offline' }, { fails: 'offline' });
    await slow.release();
    expect(profileOf('student')).toMatchObject({ monthly_allowance: 800, full_name: 'Alexander' });
    expect(fx.back).toHaveBeenCalledTimes(closed);
    expect(texts().includes(NOT_CONFIRMED)).toBe(offline);
    await press('Save Changes');
    expect(fx.back).toHaveBeenCalled();
    expect(sent('save profile')).toHaveLength(1);
  });
});

describe('Edit Profile: Record monthly income after a change on another phone', () => {
  it.each([
    ['amount', { monthly_allowance: 950 }, () => amountBox().props.value === '950'],
    ['source', { income_source: 'Scholarship' }, () => all('ChipGroup').length === 0 && isChosen('Scholarship')],
  ])('shows the new %s first, then opens the draft', async (_, change, isShown) => {
    await open(EditProfileScreen);
    Object.assign(profileOf('student'), change);
    await press('Record monthly income');
    expect(fx.push).not.toHaveBeenCalled();
    expect(isShown()).toBe(true);
    await press('Record monthly income');
    expect(fx.push).toHaveBeenCalledTimes(1);
    expect(sent('save profile')).toEqual([]);
  });

  it('saves the name, but shows the new source before the draft', async () => {
    await open(EditProfileScreen);
    await typeInto(nameBox, 'Nora');
    // The change reaches the server between the check and the save.
    const slow = deferred();
    plan('save profile', { arrives: slow.promise });
    await press('Record monthly income');
    profileOf('student').income_source = 'Scholarship';
    await slow.release();
    expect(profileOf('student')).toMatchObject({ full_name: 'Nora', income_source: 'Scholarship' });
    expect(fx.push).not.toHaveBeenCalled();
    expect(isChosen('Scholarship')).toBe(true);
    await press('Record monthly income');
    expect(fx.push).toHaveBeenCalledTimes(1);
  });
});

describe('Edit Profile: the income changes while the categories are being saved', () => {
  async function recordWithSlowCategories() {
    const slow = deferred();
    await open(EditProfileScreen);
    await press('Rent');
    plan('save tracked', { answers: slow.promise });
    await press('Record monthly income');
    expect(fx.push).not.toHaveBeenCalled();
    return slow;
  }

  it.each([
    ['another amount', { monthly_allowance: 950 }, '950', true],
    ['another source', { income_source: 'Scholarship' }, '1200', true],
    ['zero', { monthly_allowance: 0 }, '0', false],
    ['nothing', { monthly_allowance: null }, '', false],
  ])('shows %s for review instead of opening the draft', async (_, changed, amount, canGoOn) => {
    const slow = await recordWithSlowCategories();
    change(profileOf('student'), changed);
    await slow.release();
    expect(fx.push).not.toHaveBeenCalled();
    expect(shownText()).toContain('somewhere else');
    expect(amountBox().props.value).toBe(amount);
    await press('Record monthly income');
    expect(fx.push).toHaveBeenCalledTimes(canGoOn ? 1 : 0);
    expect(sent('save tracked')).toEqual([[2, 3]]);
    expect(sent('save profile')).toEqual([]);
  });

  it('also looks again when saving the amount itself took long', async () => {
    const slow = deferred();
    await open(EditProfileScreen);
    await typeInto(amountBox, '800');
    plan('save profile', { answers: slow.promise });
    await press('Record monthly income');
    // This phone hears that RM800 is stored, and only then another phone changes it.
    await renewLogin();
    change(profileOf('student'), { monthly_allowance: 950 });
    await slow.release();
    expect(fx.push).not.toHaveBeenCalled();
    expect(amountBox().props.value).toBe('950');
    expect(shownText()).toContain('somewhere else');
    await press('Record monthly income');
    expect(fx.push).toHaveBeenCalledTimes(1);
    expect(profileOf('student').monthly_allowance).toBe(950);
  });

  it('opens the draft at once when only the name changed', async () => {
    const slow = await recordWithSlowCategories();
    change(profileOf('student'), { full_name: 'Alexander' });
    await slow.release();
    expect(fx.push).toHaveBeenCalledTimes(1);
  });

  it('stays when it cannot look again, and does not save the categories twice', async () => {
    const slow = await recordWithSlowCategories();
    plan('read profile', { fails: 'offline' });
    await slow.release();
    expect(fx.push).not.toHaveBeenCalled();
    expect(texts()).toContain('We couldn’t confirm your changes. Check your connection and try again.');
    await press('Record monthly income');
    expect(fx.push).toHaveBeenCalledTimes(1);
    expect(sent('save tracked')).toEqual([[2, 3]]);
  });

  it('looks only once when there are no categories to save', async () => {
    await open(EditProfileScreen);
    log = [];
    await press('Record monthly income');
    expect(log.map((entry) => entry.kind)).toEqual(['read profile']);
    expect(fx.push).toHaveBeenCalledTimes(1);
  });
});

describe('trying again after only one half was saved', () => {
  async function saveOnlyTheAmount() {
    await open(EditProfileScreen);
    await typeInto(amountBox, '800');
    await press('Rent');
    plan('save tracked', { fails: 'refused' });
    await press('Save Changes');
    expect(texts()).toContain('Profile saved. Your category changes still need to be saved.');
    log = [];
  }
  async function saveOnlyTheCategories() {
    profileOf('student').onboarding_completed = false;
    await open(ProfileSetupScreen);
    await toLastStep();
    await press('Rent');
    plan('save profile', { fails: 'refused' });
    await press('Get Started');
    expect(shownText()).toContain('Your category choices are saved');
    log = [];
  }

  it('Edit shows an amount that was changed since, and keeps the chosen category', async () => {
    await saveOnlyTheAmount();
    change(profileOf('student'), { monthly_allowance: 950 });
    await press('Save Changes');
    expect(amountBox().props.value).toBe('950');
    expect(isChosen('Rent')).toBe(true);
    expect(fx.back).not.toHaveBeenCalled();
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(950);
    expect(tracked.student).toEqual([2, 3]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('Edit keeps an amount that the user typed since, next to a note', async () => {
    await saveOnlyTheAmount();
    await typeInto(amountBox, '700');
    change(profileOf('student'), { monthly_allowance: 950 });
    await press('Save Changes');
    expect(amountBox().props.value).toBe('700');
    expect(shownText()).toContain('RM 950.00');
    expect(profileOf('student').monthly_allowance).toBe(950);
    await press('Save Changes');
    expect(profileOf('student').monthly_allowance).toBe(700);
    expect(tracked.student).toEqual([2, 3]);
  });

  it('Edit keeps everything when it cannot look, and saves no half twice', async () => {
    await saveOnlyTheAmount();
    plan('read profile', { fails: 'offline' });
    await press('Save Changes');
    expect([amountBox().props.value, isChosen('Rent')]).toEqual(['800', true]);
    expect(fx.back).not.toHaveBeenCalled();
    await press('Save Changes');
    expect(sent('save profile')).toEqual([]);
    expect(sent('save tracked')).toEqual([[2, 3]]);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('Setup shows categories that were changed since, before it finishes', async () => {
    await saveOnlyTheCategories();
    tracked.student = [2, 4];
    await press('Get Started');
    expect(['Food', 'Rent', 'Travel'].map(isChosen)).toEqual([true, false, true]);
    expect(profileOf('student').onboarding_completed).toBe(false);
    expect(fx.replace).not.toHaveBeenCalled();
    await press('Get Started');
    expect(tracked.student).toEqual([2, 4]);
    expect(sent('save tracked')).toEqual([]);
    expect(profileOf('student').onboarding_completed).toBe(true);
  });

  it('Setup puts a new choice on top of them', async () => {
    await saveOnlyTheCategories();
    await press('Food');
    tracked.student = [2, 3, 4];
    await press('Get Started');
    expect(['Food', 'Rent', 'Travel'].map(isChosen)).toEqual([false, true, true]);
    await press('Get Started');
    expect(tracked.student).toEqual([3, 4]);
    expect(profileOf('student').onboarding_completed).toBe(true);
  });

  it('Setup does not finish while it cannot look, and saves no half twice', async () => {
    await saveOnlyTheCategories();
    plan('read tracked', { fails: 'offline' }, { fails: 'offline' });
    await press('Get Started');
    // They are saved; only the look at them failed.
    expect(texts()).toContain('We couldn’t confirm your changes. Check your connection and try again.');
    await press('Get Started');
    expect(profileOf('student').onboarding_completed).toBe(false);
    await press('Get Started');
    expect(sent('save tracked')).toEqual([]);
    expect(profileOf('student').onboarding_completed).toBe(true);
    expect(fx.replace).toHaveBeenCalledTimes(1);
  });
});

describe('leaving a screen while it is still finding out what is saved', () => {
  const letTimePass = () => { const now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now + 31_000); };

  it.each([
    ['leaves', true], ['stays', false],
  ])('Edit sends the new amount only when the user %s', async (_, leaves) => {
    await open(EditProfileScreen);
    plan('save profile', { fails: 'lost reply' });
    plan('read profile', { fails: 'offline' }, { fails: 'offline' });
    await typeInto(amountBox, '800');
    await press('Save Changes');
    log = [];
    const slow = deferred();
    plan('read profile', { answers: slow.promise });
    await typeInto(amountBox, '950');
    await press('Save Changes');
    letTimePass();
    if (leaves) { await pressBackArrow(); await leaveScreen(); }
    await slow.release();
    expect(sent('save profile')).toEqual(leaves ? [] : [{ monthly_allowance: 950 }]);
    expect(profileOf('student').monthly_allowance).toBe(leaves ? 800 : 950);
    expect(fx.back).toHaveBeenCalledTimes(1);
    expect(fx.dialog).not.toHaveBeenCalled();
  });

  it.each([
    ['Get Started', true], ['Get Started', false], ['Skip for now', true], ['Skip for now', false],
  ])('Setup is finished by %s only when the user stays (leaves: %s)', async (label, leaves) => {
    profileOf('student').onboarding_completed = false;
    await open(ProfileSetupScreen);
    await typeInto(nameBox, 'Nora');
    await toLastStep();
    plan('save profile', { fails: 'offline' });
    plan('read profile', { fails: 'offline' }, { fails: 'offline' });
    await press(label);
    log = [];
    const slow = deferred();
    plan('read profile', { answers: slow.promise });
    await press(label);
    letTimePass();
    if (leaves) await leaveScreen();
    await slow.release();
    expect(sent('save profile')).toHaveLength(leaves ? 0 : 1);
    expect(profileOf('student').onboarding_completed).toBe(!leaves);
    expect(fx.replace).toHaveBeenCalledTimes(leaves ? 0 : 1);
  });

  describe('while Back was accepted but the page has not closed yet', () => {
    it.each([
      ['the amount', async () => {
        plan('save profile', { fails: 'lost reply' });
        plan('read profile', { fails: 'offline' }, { fails: 'offline' });
        await typeInto(amountBox, '800');
        await press('Save Changes');
        await typeInto(amountBox, '950');
      }, 'read profile'],
      ['the categories', async () => { await press('Rent'); }, 'read tracked'],
    ] as const)('sends nothing more of %s and goes back once', async (_, prepare, waitsFor) => {
      await open(EditProfileScreen);
      await prepare();
      log = [];
      const before = { amount: profileOf('student').monthly_allowance, ids: tracked.student };
      const slow = deferred();
      plan(waitsFor, { answers: slow.promise });
      const tapSave = button('Save Changes').props.onPress;
      await press('Save Changes');
      letTimePass();
      await pressBackArrow();
      // An impatient second tap, and one more on Save, while the page is closing.
      await pressBackArrow();
      await act(async () => { tapSave(); });
      await slow.release();
      expect([...sent('save profile'), ...sent('save tracked')]).toEqual([]);
      expect({ amount: profileOf('student').monthly_allowance, ids: tracked.student }).toEqual(before);
      expect(fx.back).toHaveBeenCalledTimes(1);
    });

    it('does the same for Android Back, and leaves the screen usable when it does not close', async () => {
      profileOf('student').onboarding_completed = false;
      await open(ProfileSetupScreen);
      await toLastStep();
      await press('Rent');
      const slow = deferred();
      plan('read tracked', { answers: slow.promise });
      await press('Get Started');
      expect(androidBackIsHeld()).toBe(true);
      letTimePass();
      // Setup is the first page, so Android only puts the app in the background.
      await act(async () => { expect(androidBackIsHeld()).toBe(false); });
      await slow.release();
      expect(sent('save tracked')).toEqual([]);
      expect(profileOf('student').onboarding_completed).toBe(false);
      expect(isChosen('Rent')).toBe(true);
      await press('Get Started');
      expect(tracked.student).toEqual([2, 3]);
      expect(fx.replace).toHaveBeenCalledTimes(1);
    });

    it('keeps the choices of another phone when it is saved after all', async () => {
      await open(EditProfileScreen);
      await press('Rent');
      const slow = deferred();
      plan('read tracked', { arrives: slow.promise });
      await press('Save Changes');
      letTimePass();
      await act(async () => { androidBackIsHeld(); });
      tracked.student = [2, 4];
      await slow.release();
      expect(sent('save tracked')).toEqual([]);
      await press('Save Changes');
      expect(shownText()).toContain('somewhere else');
      await press('Save Changes');
      expect(tracked.student).toEqual([2, 3, 4]);
    });

    it('lets the user wait longer than that and still saves once', async () => {
      await open(EditProfileScreen);
      await press('Rent');
      const slow = deferred();
      plan('read tracked', { answers: slow.promise });
      await press('Save Changes');
      letTimePass();
      await slow.release();
      expect(sent('save tracked')).toEqual([[2, 3]]);
      expect(fx.back).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ['fails', { fails: 'offline' } as Rule, [2]], ['shows a change', {}, [4]], ['shows nothing new', {}, [2]],
  ])('is quiet when the first look at the categories %s after the user has left', async (_, rule, stored) => {
    const slow = deferred();
    await open(EditProfileScreen);
    await press('Rent');
    plan('read tracked', { ...rule, arrives: slow.promise });
    await press('Save Changes');
    await leaveScreen();
    tracked.student = stored;
    await slow.release();
    expect(tracked.student).toEqual(stored);
    expect(fx.dialog).not.toHaveBeenCalled();
  });

  it.each([
    ['this save was refused', async (slow: Promise<void>) => { plan('save tracked', { arrives: slow, fails: 'refused' }); }],
    ['an earlier one is still unconfirmed', async (slow: Promise<void>) => {
      plan('save tracked', { fails: 'lost reply' });
      plan('read tracked', {}, { fails: 'offline' }, { arrives: slow, fails: 'offline' });
      await press('Save Changes');
    }],
  ])('still tells a user who has left that %s', async (_, prepare) => {
    const slow = deferred();
    await open(EditProfileScreen);
    await press('Rent');
    await prepare(slow.promise);
    await press('Save Changes');
    await leaveScreen();
    expect(fx.dialog).not.toHaveBeenCalled();
    await slow.release();
    expect(fx.dialog).toHaveBeenCalledTimes(1);
  });

  it('does not send a save that was still waiting for an earlier one', async () => {
    const slow = deferred();
    await open(EditProfileScreen);
    // Something else in the app is saving the profile.
    plan('save profile', { arrives: slow.promise });
    await act(async () => { void auth.updateProfile({ spending_records_consent: 'withdrawn' }); });
    await typeInto(amountBox, '800');
    await press('Save Changes');
    await leaveScreen();
    await slow.release();
    expect(sent('save profile')).toEqual([{ spending_records_consent: 'withdrawn' }]);
    expect(profileOf('student')).toMatchObject({ monthly_allowance: 1200, spending_records_consent: 'withdrawn' });
  });

  it('lets a save finish that was sent before the user left, and shows it when they are back', async () => {
    const slow = deferred();
    await open(EditProfileScreen);
    plan('save profile', { arrives: slow.promise });
    await typeInto(amountBox, '800');
    await press('Save Changes');
    await leaveScreen();
    await slow.release();
    await openAgain(EditProfileScreen);
    expect(profileOf('student').monthly_allowance).toBe(800);
    expect(amountBox().props.value).toBe('800');
  });

  it('is quiet when it hears of a change elsewhere after the user has left', async () => {
    await open(EditProfileScreen);
    plan('save profile', { fails: 'lost reply' });
    plan('read profile', { fails: 'offline' }, { fails: 'offline' });
    await typeInto(amountBox, '800');
    await press('Save Changes');
    const slow = deferred();
    plan('read profile', { arrives: slow.promise });
    await press('Save Changes');
    profileOf('student').monthly_allowance = 950;
    await leaveScreen();
    await slow.release();
    expect(fx.dialog).not.toHaveBeenCalled();
    expect(profileOf('student').monthly_allowance).toBe(950);
  });

  it('is quiet when only categories were waiting and nothing was sent', async () => {
    const slow = deferred();
    await open(EditProfileScreen);
    await press('Rent');
    plan('read tracked', { answers: slow.promise });
    await press('Save Changes');
    await leaveScreen();
    await slow.release();
    expect(tracked.student).toEqual([2]);
    expect(fx.dialog).not.toHaveBeenCalled();
  });
});

describe('a category that was chosen again after an unconfirmed save', () => {
  it.each([
    ['Edit Profile', EditProfileScreen, 'Save Changes'], ['Setup', ProfileSetupScreen, 'Get Started'],
  ])('%s keeps it next to a category from another phone', async (_, Page, label) => {
    profileOf('student').onboarding_completed = Page === EditProfileScreen;
    await open(Page);
    if (Page === ProfileSetupScreen) await toLastStep();
    await press('Food');
    plan('save tracked', { fails: 'lost reply' });
    plan('read tracked', {}, { fails: 'offline' });
    await press(label);
    expect(tracked.student).toEqual([]);
    await press('Food');
    tracked.student = [4];
    await press(label);
    expect(['Food', 'Rent', 'Travel'].map(isChosen)).toEqual([true, false, true]);
    expect(sent('save tracked')).toEqual([[]]);
    await press(label);
    expect(sent('save tracked')).toEqual([[], [2, 4]]);
    expect(tracked.student).toEqual([2, 4]);
  });
});

describe('Edit Profile: a university that was never saved', () => {
  beforeEach(() => { profileOf('student').university = null; });

  it('saves the campus on the screen when the user chooses it', async () => {
    await open(EditProfileScreen);
    await press('UMS Kota Kinabalu');
    await press('Save Changes');
    expect(sent('save profile')).toEqual([{ university: 'UMS Kota Kinabalu' }]);
  });

  it('stays empty when the user leaves it alone', async () => {
    await open(EditProfileScreen);
    await typeInto(nameBox, 'Nora');
    await press('Save Changes');
    expect(sent('save profile')).toEqual([{ full_name: 'Nora' }]);
  });
});

describe('Edit Profile: one action at a time', () => {
  it('saves once when Save is tapped twice, and closes once', async () => {
    await open(EditProfileScreen);
    await typeInto(amountBox, '800');
    const save = button('Save Changes').props.onPress;
    await act(async () => { save(); save(); });
    await settle();
    expect(sent('save profile')).toHaveLength(1);
    expect(fx.back).toHaveBeenCalledTimes(1);
  });

  it('takes no new amount while the earlier one is being saved', async () => {
    const slow = deferred();
    plan('save profile', { answers: slow.promise });
    await open(EditProfileScreen);
    await typeInto(amountBox, '700');
    await press('Save Changes');
    await typeInto(amountBox, '800');
    expect(amountBox().props.value).toBe('700');
    expect(amountBox().props.editable).toBe(false);
    await slow.release();
    expect(profileOf('student').monthly_allowance).toBe(700);
  });

  it('holds both Back buttons during a save, so the screen closes only once', async () => {
    const slow = deferred();
    plan('save profile', { answers: slow.promise });
    await open(EditProfileScreen);
    expect(androidBackIsHeld()).toBe(false);
    await typeInto(amountBox, '700');
    await press('Save Changes');
    expect(androidBackIsHeld()).toBe(true);
    await pressBackArrow();
    expect(fx.back).not.toHaveBeenCalled();
    await slow.release();
    expect(fx.back).toHaveBeenCalledTimes(1);
    expect(androidBackIsHeld()).toBe(false);
  });

  it('gives Back again on a stuck connection, and then reports what was not saved', async () => {
    const slow = deferred();
    plan('save profile', { answers: slow.promise });
    await open(EditProfileScreen);
    await typeInto(amountBox, '700');
    await press('Rent');
    await press('Save Changes');
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 31_000);
    expect(androidBackIsHeld()).toBe(false);
    await pressBackArrow();
    expect(fx.back).toHaveBeenCalledTimes(1);
    await leaveScreen();
    fx.back.mockClear();
    await slow.release();
    expect(fx.back).not.toHaveBeenCalled();
    expect(sent('save tracked')).toEqual([]);
    expect(fx.dialog.mock.calls[0][1]).toBe('Profile saved. Your category changes still need to be saved.');
  });

  it('does not go back a second time when the user left before the save ended', async () => {
    const slow = deferred();
    plan('save profile', { answers: slow.promise });
    await open(EditProfileScreen);
    await typeInto(amountBox, '700');
    await press('Save Changes');
    await leaveScreen();
    await slow.release();
    expect(profileOf('student').monthly_allowance).toBe(700);
    expect(fx.back).not.toHaveBeenCalled();
    expect(fx.dialog).not.toHaveBeenCalled();
  });

  it('does not close a page that was opened over it during the save', async () => {
    const slow = deferred();
    plan('save profile', { answers: slow.promise });
    await open(EditProfileScreen);
    await typeInto(amountBox, '700');
    await press('Rent');
    await press('Save Changes');
    expect(androidBackIsHeld()).toBe(true);
    fx.coverScreen();
    // Back belongs to the page on top now.
    expect(androidBackIsHeld()).toBe(false);
    await slow.release();
    expect(fx.back).not.toHaveBeenCalled();
    expect(tracked.student).toEqual([2, 3]);
    fx.uncoverScreen();
    await press('Save Changes');
    expect(fx.back).toHaveBeenCalledTimes(1);
    expect(sent('save profile')).toHaveLength(1);
  });

  it('makes Save wait for the photo picker, and frees the screen when it is cancelled', async () => {
    let choose!: (result: unknown) => void;
    fx.pick.mockImplementationOnce(() => new Promise((done) => { choose = done; }));
    await open(EditProfileScreen);
    await typeInto(amountBox, '700');
    await act(async () => { all('Pressable')[1].props.onPress(); });
    await settle();
    await press('Save Changes');
    expect(sent('save profile')).toEqual([]);
    await act(async () => { choose({ canceled: true, assets: null }); });
    await settle();
    await press('Save Changes');
    expect(sent('save profile')).toEqual([{ monthly_allowance: 700 }]);
  });

  it('saves a new photo on its own and keeps the answers that are not saved yet', async () => {
    fx.pick.mockResolvedValueOnce({ canceled: false, assets: [{ uri: 'me.png', base64: 'AAAA' }] });
    await open(EditProfileScreen);
    await typeInto(amountBox, '700');
    await act(async () => { all('Pressable')[1].props.onPress(); });
    await settle();
    expect(sent('save profile')).toEqual([{ avatar_url: expect.stringContaining('https://photos.test/student') }]);
    expect(all('Image')[0].props.source.uri).toContain('https://photos.test/student');
    expect(amountBox().props.value).toBe('700');
  });

  it('does nothing in the next account when a save finishes after logout', async () => {
    const slow = deferred();
    plan('save profile', { answers: slow.promise });
    await open(EditProfileScreen);
    await typeInto(amountBox, '700');
    await press('Rent');
    await press('Save Changes');
    await act(async () => { await auth.signOut(); });
    signIn('other');
    await act(async () => { fx.listener!('SIGNED_IN', fx.session); });
    await settle();
    await slow.release();
    expect(fx.back).not.toHaveBeenCalled();
    expect(fx.dialog).not.toHaveBeenCalled();
    expect(tracked).toEqual({ student: [2], other: [4] });
    expect([nameBox().props.value, amountBox().props.value]).toEqual(['Sam', '1200']);
    expect(['Food', 'Rent', 'Travel'].map(isChosen)).toEqual([false, false, true]);
  });
});

describe('monthly allowance', () => {
  it.each([
    ['three decimals', '123.456'], ['less than one sen', '0.001'], ['a negative amount', '-200'], ['an unclear comma', '12,50'],
    ['more than the database can store', '10000000000'], ['a very long paste', '9'.repeat(310)],
  ])('refuses %s beside its field and saves nothing', async (_, value) => {
    await open(EditProfileScreen);
    await typeInto(amountBox, value);
    await press('Save Changes');
    expect(sent('save profile')).toEqual([]);
    expect(fx.back).not.toHaveBeenCalled();
    expect(shownText()).toContain('at most 2 decimals');
    await typeInto(amountBox, '1500.');
    expect(shownText()).not.toContain('at most 2 decimals');
    await press('Save Changes');
    expect(sent('save profile')).toEqual([{ monthly_allowance: 1500 }]);
  });

  it.each([['', null], ['0', 0], ['1,500', 1500], ['9,999,999,999.99', 9_999_999_999.99]])('saves "%s" exactly', async (value, saved) => {
    await open(EditProfileScreen);
    await typeInto(amountBox, value);
    await press('Save Changes');
    expect(sent('save profile')).toEqual([{ monthly_allowance: saved }]);
  });
});

describe('Record monthly income', () => {
  it('writes nothing and opens nothing on Cancel', async () => {
    fx.dialog.mockResolvedValueOnce(false);
    await open(EditProfileScreen);
    await typeInto(amountBox, '2000');
    await press('Record monthly income');
    expect([...sent('save profile'), ...sent('save tracked')]).toEqual([]);
    expect(fx.push).not.toHaveBeenCalled();
  });

  it('opens one draft after saving, and does not ask again when nothing else changed', async () => {
    await open(EditProfileScreen);
    await typeInto(amountBox, '2,000');
    await press('Rent');
    await press('Record monthly income');
    expect(fx.push).toHaveBeenCalledTimes(1);
    expect(profileOf('student').monthly_allowance).toBe(2000);
    // The second tap of a double tap reaches the screen while the draft is opening over it.
    fx.coverScreen();
    await press('Record monthly income');
    expect(fx.push).toHaveBeenCalledTimes(1);
    fx.uncoverScreen();
    await press('Record monthly income');
    expect(fx.push).toHaveBeenCalledTimes(2);
    expect(fx.dialog).toHaveBeenCalledTimes(1);
    expect(sent('save tracked')).toEqual([[2, 3]]);
    await press('Save Changes');
    expect(sent('save profile')).toHaveLength(1);
    expect(sent('save tracked')).toHaveLength(1);
  });

  it('does not open the draft until every requested change is saved', async () => {
    plan('save tracked', { fails: 'refused' });
    await open(EditProfileScreen);
    await typeInto(amountBox, '2000');
    await press('Rent');
    await press('Record monthly income');
    expect(fx.push).not.toHaveBeenCalled();
    expect(texts()).toContain('Profile saved. Your category changes still need to be saved.');
  });
});

describe('Setup', () => {
  beforeEach(() => { profileOf('student').onboarding_completed = false; });
  const setupDone = () => profileOf('student').onboarding_completed;

  it.each<[string, Rule]>([
    ['failed', { fails: 'refused' }],
    ['is still running', { answers: new Promise(() => {}) }],
  ])('does not finish or clear anything while the category read %s', async (_, rule) => {
    plan('read tracked', rule);
    await open(ProfileSetupScreen);
    await toLastStep();
    await press('Get Started');
    expect(sent('save tracked')).toEqual([]);
    expect(setupDone()).toBe(false);
    expect(fx.replace).not.toHaveBeenCalled();
    await press('Skip for now');
    expect(sent('save profile')).toEqual([{ onboarding_completed: true }]);
    expect(tracked.student).toEqual([2]);
    expect(fx.replace).toHaveBeenCalledWith('/(app)');
  });

  it('keeps the answers when Retry loads the categories', async () => {
    plan('read tracked', { fails: 'offline' });
    await open(ProfileSetupScreen);
    await press('Continue');
    await typeInto(amountBox, '1,500');
    await press('Continue');
    await press('Continue');
    await press('Retry');
    await press('Rent');
    await press('Get Started');
    expect(tracked.student).toEqual([2, 3]);
    expect(sent('save profile')).toEqual([{ monthly_allowance: 1500, onboarding_completed: true }]);
    expect(fx.replace).toHaveBeenCalledTimes(1);
  });

  it('is not finished when the categories could not be saved', async () => {
    plan('save tracked', { fails: 'refused' });
    await open(ProfileSetupScreen);
    await toLastStep();
    await press('Rent');
    await press('Get Started');
    expect(setupDone()).toBe(false);
    expect(fx.replace).not.toHaveBeenCalled();
    expect(shownText()).toContain('category changes were not saved');
    await press('Get Started');
    expect(tracked.student).toEqual([2, 3]);
    expect(setupDone()).toBe(true);
  });

  it('explains what was saved when only the last step failed, and Skip asks first', async () => {
    plan('save profile', { fails: 'refused' });
    await open(ProfileSetupScreen);
    await toLastStep();
    await press('Rent');
    await press('Get Started');
    expect(shownText()).toContain('Your category choices are saved');
    expect(fx.replace).not.toHaveBeenCalled();

    fx.dialog.mockResolvedValueOnce(false);
    await press('Skip for now');
    expect(fx.dialog.mock.calls[0][1]).toContain('category choices are already saved');
    expect(setupDone()).toBe(false);

    await press('Get Started');
    expect(sent('save tracked')).toEqual([[2, 3]]);
    expect(setupDone()).toBe(true);
    expect(fx.replace).toHaveBeenCalledTimes(1);
  });

  it('does not finish with a category that the user deselected after an unconfirmed save', async () => {
    plan('save tracked', { fails: 'lost reply' });
    await open(ProfileSetupScreen);
    await toLastStep();
    plan('read tracked', {}, { fails: 'offline' });
    await press('Rent');
    await press('Get Started');
    expect(setupDone()).toBe(false);
    await press('Rent');
    await press('Get Started');
    expect(tracked.student).toEqual([2]);
    expect(setupDone()).toBe(true);
  });

  it.each(['Get Started', 'Skip for now'])('looks before it repeats an unconfirmed %s', async (label) => {
    plan('save profile', { fails: 'lost reply' });
    await open(ProfileSetupScreen);
    await toLastStep();
    plan('read profile', { fails: 'offline' }, { fails: 'offline' });
    await press(label);
    expect(fx.replace).not.toHaveBeenCalled();
    log = [];
    await press(label);
    expect(sent('save profile')).toEqual([]);
    expect(sent('read profile')).toHaveLength(1);
    expect(fx.replace).toHaveBeenCalledTimes(1);
  });

  it.each(['refused', 'offline'] as const)('stays when Skip is %s', async (fails) => {
    plan('save profile', { fails });
    await open(ProfileSetupScreen);
    await press('Skip for now');
    expect(fx.replace).not.toHaveBeenCalled();
    expect(shownText()).toMatch(/not saved/);
    await press('Skip for now');
    expect(fx.replace).toHaveBeenCalledTimes(1);
  });

  it('counts Skip as done when only its answer was lost', async () => {
    plan('save profile', { fails: 'lost reply' });
    await open(ProfileSetupScreen);
    await press('Skip for now');
    expect(sent('save profile')).toHaveLength(1);
    expect(fx.replace).toHaveBeenCalledTimes(1);
  });

  it('sends the end of setup also when this phone wrongly believes that it is done', async () => {
    profileOf('student').onboarding_completed = true;
    await open(ProfileSetupScreen);
    profileOf('student').onboarding_completed = false;
    await toLastStep();
    await press('Get Started');
    expect(setupDone()).toBe(true);
    expect(fx.replace).toHaveBeenCalledTimes(1);
  });

  it('never saves typed answers on Skip', async () => {
    await open(ProfileSetupScreen);
    await press('Continue');
    await typeInto(amountBox, '1234');
    await press('Skip for now');
    expect(sent('save profile')).toEqual([{ onboarding_completed: true }]);
    expect(sent('save tracked')).toEqual([]);
  });

  it('runs Finish or Skip, never both, and holds Back meanwhile', async () => {
    const slow = deferred();
    plan('save profile', { answers: slow.promise });
    await open(ProfileSetupScreen);
    await toLastStep();
    const skip = button('Skip for now').props.onPress;
    await press('Get Started');
    await act(async () => { skip(); });
    await settle();
    expect(androidBackIsHeld()).toBe(true);
    await pressBackArrow();
    expect(texts()).toContain('4/4');
    expect(fx.replace).not.toHaveBeenCalled();
    await slow.release();
    expect(sent('save profile')).toHaveLength(1);
    expect(fx.replace).toHaveBeenCalledTimes(1);
  });

  it('fills in a profile that arrives late instead of saving empty answers', async () => {
    plan('read profile', { fails: 'offline' }, { fails: 'offline' });
    await open(ProfileSetupScreen);
    expect(all('TextInput')).toEqual([]);
    await press('Retry');
    expect(nameBox().props.value).toBe('Alex');
    await toLastStep();
    await press('Get Started');
    expect(profileOf('student')).toMatchObject({ full_name: 'Alex', monthly_allowance: 1200, university: 'UMS Labuan', onboarding_completed: true });
  });

  it('goes back to an answer that changed elsewhere before finishing', async () => {
    await open(ProfileSetupScreen);
    await press('Continue');
    await typeInto(amountBox, '800');
    await press('Continue');
    await press('Continue');
    profileOf('student').monthly_allowance = 900;
    await press('Get Started');
    expect(setupDone()).toBe(false);
    expect(texts()).toContain('2/4');
    expect(amountBox().props.value).toBe('800');
    expect(shownText()).toContain('RM 900.00');
    await press('Continue');
    await press('Continue');
    await press('Get Started');
    expect(profileOf('student')).toMatchObject({ monthly_allowance: 800, onboarding_completed: true });
  });

  it('starts from the first step for the next account', async () => {
    await open(ProfileSetupScreen);
    await typeInto(nameBox, 'Nora');
    await press('Continue');
    signIn('other');
    await act(async () => { fx.listener!('SIGNED_IN', fx.session); });
    await settle();
    expect(texts()).toContain('1/4');
    expect(nameBox().props.value).toBe('Sam');
  });
});

// Many short stories in random order. Whatever happens, a screen may only say that it is done when
// what is stored is what the user saw, except for a change on another phone that this phone never heard of.
describe('random mixes of typing, choosing, saving, lost answers and another phone', () => {
  const first = Number(process.env.PROFILE_MIX_FROM ?? 1);
  const count = Number(process.env.PROFILE_MIXES ?? 40);
  const NAMES = ['Food', 'Rent', 'Travel'];

  it.each(Array.from({ length: count }, (_, index) => first + index))('mix %i', async (seed) => {
    let state = seed * 2654435761;
    const random = () => { state = Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9 | 0; return ((state ^ (state >>> 13)) >>> 0) / 2 ** 32; };
    const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
    const inSetup = seed % 3 === 0;
    const Page = inSetup ? ProfileSetupScreen : EditProfileScreen;
    const story: string[] = [];
    /** What this phone knows. `amountBefore` is what it knew when it sent its last save: the answer to
     * that save may be the first it hears of a change on another phone. */
    const heard = { version: 0, amount: '1200', amountBefore: '1200', chosen: '2', lostAmount: null as string | null, lostChosen: null as string | null };
    // What the user typed since the screen was opened, and a save from this screen that nobody could
    // confirm. A screen that was opened later shows the review instead: it never knew of that save.
    let typed: string | null = null;
    let lostHere: string | null = null;
    // What this phone knew when it opened the income draft.
    let knownAtDraft: string | null = null;
    fx.push.mockImplementation(() => { knownAtDraft = heard.amount; });
    let clock = 0;
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clock);
    const otherPhone = () => {
      if (random() < 0.5) change(profileOf('student'), { monthly_allowance: pick([800, 950, 1200, null]) });
      else tracked.student = pick([[2], [2, 3], [4], [], [2, 3, 4]]);
      story.push(`other phone: ${storedAmount()} / ${storedIds()}`);
    };
    /** Setup shows one step at a time, so the amount is read before the last step. Once the phone knows
     * that this amount is saved, it is no change any more, and a newer one from elsewhere may replace it. */
    let setupAmount = '1200';
    let setupEdited = false;
    onAnswer = (kind, { data, error }, arrived, body) => {
      if (error) return;
      if (kind === 'save profile' && !arrived) heard.lostAmount = lostHere = storedAmount();
      if (kind === 'save profile') heard.amountBefore = heard.amount;
      if (kind.endsWith('profile') && arrived && data) {
        // An answer that took longer may be older than what the phone knows already.
        const { version, monthly_allowance: amount } = data as { version: number; monthly_allowance: number | null };
        if (version >= heard.version) Object.assign(heard, { version, amount: String(amount ?? ''), lostAmount: null });
      }
      // What the user asked for is saved, so a later change elsewhere may replace it on the screen.
      if (heard.amount === setupAmount) setupEdited = false;
      if (heard.amount === typed && kind.endsWith('profile')) typed = null;
      // What the answer says, which may be out of date by the time it arrives.
      const ids = kind === 'save tracked' ? (body as number[]).join() : kind === 'read tracked' ? (data as { id: number }[]).map((row) => row.id).join() : null;
      if (ids !== null) Object.assign(heard, arrived ? { chosen: ids, lostChosen: null } : kind === 'save tracked' ? { lostChosen: ids } : {});
    };
    /** The user's own choice, and not only what the screen took over: it differs from what the phone
     * knows, or from a save that nobody could confirm. */
    const isOwn = (mine: unknown, known: unknown, lost: unknown) => mine !== known || (lost !== null && mine !== lost);
    const has = (ids: string | null, id: number) => (ids === null ? null : ids.includes(String(id)));
    const storedIds = () => [...tracked.student].sort().join();
    const storedAmount = () => String(profileOf('student').monthly_allowance ?? '');
    const shownIds = () => NAMES.flatMap((name, index) => (button(name) && isChosen(name) ? [index + 2] : [])).join();
    const trouble = () => {
      rules = {};
      if (random() < 0.4) {
        // The hardest case: a save is stored, but its answer is lost and nothing can be read afterwards.
        plan('save profile', { fails: 'lost reply' });
        plan('read profile', { fails: 'offline' }, { fails: 'offline' });
        plan('save tracked', { fails: 'lost reply' });
        plan('read tracked', {}, { fails: 'offline' });
        return;
      }
      for (const kind of ['read profile', 'save profile', 'read tracked', 'save tracked'] as const) {
        plan(kind, ...Array.from({ length: 3 }, (): Rule => (random() < 0.35 ? { fails: pick(['lost reply', 'lost reply', 'offline', 'refused']) } : {})));
      }
    };
    const start = async () => {
      typed = null;
      lostHere = null;
      if (inSetup) profileOf('student').onboarding_completed = false;
      if (page) await openAgain(Page); else await open(Page);
      if (!inSetup) return;
      if (button('Retry') && !all('TextInput').length) await press('Retry');
      await press('Continue');
      setupAmount = pick(['800', '1200', '950']);
      setupEdited = setupAmount !== amountBox().props.value;
      await typeInto(amountBox, setupAmount);
      await press('Continue');
      await press('Continue');
      story.push(`setup with ${setupAmount}`);
    };
    const finished = () => fx.back.mock.calls.length + fx.push.mock.calls.length + fx.replace.mock.calls.length > 0;
    const tapDone = async (label: string, meanwhile = async () => {}) => {
      const chosen = shownIds();
      const hadList = Boolean(button('Food'));
      const known = { ...heard };
      const amountBefore = inSetup ? null : amountBox().props.value;
      const ownAmount = typed !== null && typed === amountBefore && isOwn(typed, known.amount, lostHere);
      await press(label);
      await meanwhile();
      if (inSetup && texts().includes('2/4')) {
        // Setup went back to the amount because it changed elsewhere: look, then go on.
        setupAmount = amountBox().props.value;
        await press('Continue');
        await press('Continue');
      }
      if (!finished()) {
        // Whatever went wrong or changed elsewhere, the user's own choices are still on the screen.
        const now = `${story.join('\n')}\n${label}: ${chosen} -> ${shownIds()}, knew ${JSON.stringify(known)}`;
        if (hadList && button('Food')) for (const [index, id] of [2, 3, 4].entries()) {
          const mine = chosen.includes(String(id));
          if (isOwn(mine, has(known.chosen, id), has(known.lostChosen, id))) expect(isChosen(NAMES[index]), now).toBe(mine);
        }
        if (ownAmount && typed !== null) expect(amountBox().props.value, now).toBe(typed);
        return false;
      }
      const amount = inSetup ? setupAmount : amountBox().props.value;
      story.push(`${label} done with ${amount} / ${chosen}, stored ${storedAmount()} / ${storedIds()}`);
      const text = story.join('\n');
      if (fx.push.mock.calls.length) expect(knownAtDraft, `${text}\nopened the draft for another amount`).toBe(amountBefore);
      expect(fx.back.mock.calls.length + fx.push.mock.calls.length + fx.replace.mock.calls.length, text).toBe(1);
      if (storedAmount() !== amount && (!inSetup || setupEdited)) {
        expect([heard.amount, heard.amountBefore], text).toContain(amount);
        expect(heard.lostAmount, text).toBe(null);
      }
      if (hadList && storedIds() !== chosen) expect({ heard: heard.chosen, lost: heard.lostChosen }, text).toEqual({ heard: chosen, lost: null });
      if (inSetup) expect(profileOf('student').onboarding_completed, text).toBe(true);
      fx.back.mockClear(); fx.push.mockClear(); fx.replace.mockClear();
      return true;
    };

    await start();
    for (let step = 0; step < 14; step += 1) {
      const move = pick(['type', 'choose', 'choose', 'done', 'done', 'slow', 'slow', 'record', 'other phone', 'renew', 'again']);
      if (move === 'type' && !inSetup) {
        const value = pick(['800', heard.amount, heard.amount, '950', '1,200', '']);
        story.push(`type ${value}`);
        typed = value.replace(',', '');
        await typeInto(amountBox, value);
        // The box keeps "1,200" as typed, so compare plain numbers.
        if (value === '1,200') await typeInto(amountBox, '1200');
      } else if (move === 'choose') {
        const name = pick(NAMES);
        if (button(name)) { story.push(`tap ${name}`); await press(name); } else if (button('Retry')) await press('Retry');
      } else if (move === 'done' || (move === 'record' && !inSetup)) {
        if (random() < 0.7) trouble();
        story.push(`${move}, troubles ${JSON.stringify(rules)}`);
        const done = await tapDone(inSetup ? 'Get Started' : move === 'done' ? 'Save Changes' : 'Record monthly income');
        rules = {};
        if (done) await start();
      } else if (move === 'slow') {
        // Requests that hang, with other things happening before they end. The user may leave meanwhile.
        const gates = Array.from({ length: 8 }, () => deferred());
        const held = [...gates];
        // The last save may have closed the page a moment ago.
        clock += 2000;
        const wait = (): Rule => (random() < 0.5 ? { answers: held.pop()!.promise } : {});
        plan('read profile', wait(), wait());
        plan('save profile', random() < 0.5 ? { arrives: held.pop()!.promise } : wait());
        plan('read tracked', wait(), wait());
        plan('save tracked', wait());
        const leaves = random() < 0.5;
        story.push(`slow${leaves ? ', and leaves' : ''}`);
        let sentBefore = 0;
        const saves = () => [...sent('save profile'), ...sent('save tracked')].length;
        const label = inSetup ? 'Get Started' : pick(['Save Changes', 'Save Changes', 'Record monthly income']);
        const done = await tapDone(label, async () => {
          for (const gate of gates) {
            if (random() < 0.3) otherPhone();
            if (random() < 0.3) await renewLogin();
            await gate.release();
            if (leaves && !sentBefore && !finished() && random() < 0.4) {
              if (inSetup || random() < 0.5) await leaveScreen();
              else {
                // Back is accepted after a while, but the page takes until the end to close.
                clock += 31_000;
                await pressBackArrow();
                expect(fx.back, story.join('\n')).toHaveBeenCalledTimes(1);
                fx.back.mockClear();
              }
              sentBefore = saves() + 1;
              rules = {};
            }
          }
        }).catch((problem: Error) => {
          // After leaving there is no screen to look at.
          if (!sentBefore) throw problem;
          return false;
        });
        rules = {};
        if (sentBefore) {
          expect(saves(), `${story.join('\n')}\nsent something after the user had left`).toBe(sentBefore - 1);
          expect(finished(), story.join('\n')).toBe(false);
        }
        if (done || sentBefore) await start();
      } else if (move === 'other phone') {
        otherPhone();
      } else if (move === 'renew') {
        await renewLogin();
      } else if (move === 'again' && random() < 0.4) {
        story.push('open again');
        await start();
      }
    }

    // With a working connection it always gets there: no loop of reviews, no locked screen.
    let tries = 0;
    if (!button('Food')) await press('Retry');
    while (!(await tapDone(inSetup ? 'Get Started' : 'Save Changes'))) {
      tries += 1;
      expect(tries, story.join('\n')).toBeLessThan(4);
    }
  });
});
