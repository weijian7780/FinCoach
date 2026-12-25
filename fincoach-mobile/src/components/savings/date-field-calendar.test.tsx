import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DateField } from '@/components/savings/date-field';

vi.mock('@expo/vector-icons', () => ({ MaterialIcons: 'Icon' }));
vi.mock('react-native', () => ({ Modal: 'Modal', Platform: { OS: 'android' }, Pressable: 'Pressable', View: 'View' }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text', AppTextInput: 'TextInput' }));

let calendar: ReactTestRenderer;
const chosen = vi.fn();
const press = (label: string) => act(async () => { calendar.root.findByProps({ accessibilityLabel: label }).props.onPress(); });
const blocked = (label: string) => calendar.root.findByProps({ accessibilityLabel: label }).props.disabled;

async function open(limits: { minimumDate?: string; maximumDate?: string }, value = '') {
  await act(async () => { calendar = create(<DateField label="Date" onChange={chosen} value={value} {...limits} />); });
  await press('Date');
}

beforeEach(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => { await act(async () => { calendar.unmount(); }); });

describe('calendar limits', () => {
  it('lets a reminder or goal use today, but not yesterday', async () => {
    await open({ minimumDate: '2026-12-25' });
    expect(blocked('24 Dec 2026')).toBe(true);
    expect(blocked('25 Dec 2026')).toBe(false);
    await press('25 Dec 2026');
    expect(chosen).toHaveBeenCalledWith('2026-12-25');
  });

  it('lets a contribution use today, but not tomorrow', async () => {
    await open({ maximumDate: '2026-12-25' }, '2026-12-20');
    expect(blocked('25 Dec 2026')).toBe(false);
    expect(blocked('26 Dec 2026')).toBe(true);
    await press('26 Dec 2026');
    expect(chosen).not.toHaveBeenCalled();
  });

  it('can go back to this month on its last day', async () => {
    await open({ minimumDate: '2026-12-31' });
    await press('Next month');
    expect(blocked('Previous month')).toBe(false);
    await press('Previous month');
    expect(blocked('31 Dec 2026')).toBe(false);
    expect(blocked('Previous month')).toBe(true);
  });
});
