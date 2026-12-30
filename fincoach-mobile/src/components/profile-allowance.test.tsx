import type { ComponentType } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// This test is kept outside src/app, where every file becomes a screen.
import EditProfileScreen from '@/app/profile/edit';
import ProfileSetupScreen from '@/app/profile/setup';

const fx = vi.hoisted(() => ({
  confirmProfile: async () => ({ ok: true }), updateProfile: vi.fn(), session: { user: { id: 'student' } }, profile: { id: 'student', full_name: 'Alex', monthly_allowance: 1200 },
}));

vi.mock('@expo/vector-icons', () => ({ MaterialIcons: 'Icon' }));
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { router: { back: vi.fn(), push: vi.fn(), replace: vi.fn() }, useFocusEffect: (effect: () => () => void) => useEffect(effect, [effect]) };
});
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', BackHandler: { addEventListener: () => ({ remove: () => {} }) }, Platform: { OS: 'android' }, Pressable: 'Pressable',
  ScrollView: 'ScrollView', StatusBar: { currentHeight: 24 }, View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/components/categories/category-icon', () => ({ CategoryIcon: 'CategoryIcon' }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text', AppTextInput: 'TextInput' }));
vi.mock('@/components/ui/app-dialog', () => ({ appDialog: { open: vi.fn() } }));
vi.mock('@/components/ui/chip-group', () => ({ ChipGroup: 'ChipGroup' }));
vi.mock('@/lib/auth-session', () => ({ within: (work: Promise<unknown>) => work }));
vi.mock('@/lib/export-files', () => ({ currentSignIn: () => 1 }));
vi.mock('@/lib/profile', () => ({ uploadAvatar: vi.fn() }));
vi.mock('@/lib/finance', () => ({
  fetchCategories: async () => [], fetchTrackedCategoryIds: async () => [], setTrackedCategories: async () => {},
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => fx,
}));

let page: ReactTestRenderer;
const texts = () => page.root.findAllByType('Text' as never).map((item) => item.children.join(''));
const press = (label: string) => act(async () => {
  page.root.findAllByType('Pressable' as never)
    .find((item) => item.findAllByType('Text' as never).some((text) => text.children.join('') === label))!
    .props.onPress();
});
const type = (value: string) => act(async () => {
  page.root.findAllByType('TextInput' as never).find((item) => item.props.keyboardType === 'decimal-pad')!.props.onChangeText(value);
});
const open = (Page: ComponentType) => act(async () => { page = create(<Page />); });
const refused = 'Enter an amount up to RM 9,999,999,999.99 with at most 2 decimals, or leave it empty.';

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fx.updateProfile.mockResolvedValue({ ok: true });
});
afterEach(async () => { await act(async () => { page.unmount(); }); });

describe('monthly allowance on Edit Profile', () => {
  it('saves 1,500 as 1500 and lets it be recorded as income', async () => {
    await open(EditProfileScreen);
    await type('1,500');
    expect(texts()).not.toContain('Enter a monthly amount greater than RM 0 to record income.');
    await press('Save Changes');
    expect(fx.updateProfile.mock.calls[0][0].monthly_allowance).toBe(1500);
  });

  it('refuses a negative amount in the red line and keeps the saved one', async () => {
    await open(EditProfileScreen);
    await type('-200');
    await press('Save Changes');
    expect(fx.updateProfile).not.toHaveBeenCalled();
    expect(texts()).toContain(refused);
    await type('200');
    await press('Save Changes');
    expect(texts()).not.toContain(refused);
    expect(fx.updateProfile.mock.calls[0][0].monthly_allowance).toBe(200);
  });

  it('still allows an empty amount', async () => {
    await open(EditProfileScreen);
    await type('');
    await press('Save Changes');
    expect(fx.updateProfile.mock.calls[0][0].monthly_allowance).toBeNull();
  });
});

describe('monthly allowance during setup', () => {
  it('stops on the amount step until the amount can be read', async () => {
    await open(ProfileSetupScreen);
    await press('Continue');
    await type('-200');
    await press('Continue');
    expect(texts()).toContain(refused);
    expect(texts()).toContain('Your money');

    await type('1,500');
    await press('Continue');
    expect(texts()).not.toContain(refused);
    expect(texts()).toContain('Your situation');
    await press('Continue');
    await press('Get Started');
    expect(fx.updateProfile.mock.calls[0][0]).toMatchObject({ monthly_allowance: 1500, onboarding_completed: true });
  });
});
