import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, test, vi } from 'vitest';
import { ExportSheet } from '@/components/export-backup/export-sheet';
import type { ExportSelection } from '@/lib/types';

vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View', Modal: 'Modal', ScrollView: 'ScrollView', Switch: 'Switch',
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 } }));
vi.mock('@expo/vector-icons', () => ({ MaterialIcons: 'Icon' }));
vi.mock('@/components/ui/app-text', () => ({ AppText: 'Text', AppTextInput: 'Input' }));

// C02 in the review of 2026-12-28.
test('the options stay as submitted while the file is generated, and can be changed again after a failure', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const initial: ExportSelection = { format: 'csv', contents: ['transaction', 'budget'], startDate: '2026-10-01', endDate: '2026-10-31' };
  const onGenerate = vi.fn();
  let renderer!: ReactTestRenderer;
  const sheet = (generating: boolean) => <ExportSheet visible initialSelection={initial} generating={generating} onClose={vi.fn()} onGenerate={onGenerate} />;
  const all = (type: string) => renderer.root.findAllByType(type as never);
  const changeEverything = () => act(async () => {
    all('Pressable')[3].props.onPress();
    all('Input')[0].props.onChangeText('2026-10-10');
    all('Input')[1].props.onChangeText('2026-10-20');
    all('Switch')[0].props.onValueChange(false);
  });
  await act(async () => { renderer = create(sheet(false)); });
  await act(async () => all('Pressable').at(-1)!.props.onPress());
  await act(async () => renderer.update(sheet(true)));
  await changeEverything();
  await act(async () => all('Pressable').at(-1)!.props.onPress());
  expect(all('Input').map((input) => [input.props.value, input.props.editable])).toEqual([['2026-10-01', false], ['2026-10-31', false]]);
  expect(all('Switch').map((item) => item.props.value)).toEqual([true, true, false]);
  expect(onGenerate.mock.calls).toEqual([[initial]]);

  await act(async () => renderer.update(sheet(false)));
  expect(JSON.stringify(renderer.toJSON())).toContain('Generate CSV');
  await changeEverything();
  await act(async () => all('Pressable').at(-1)!.props.onPress());
  expect(onGenerate).toHaveBeenLastCalledWith({ format: 'pdf', contents: ['budget'], startDate: '2026-10-10', endDate: '2026-10-20' });
  await act(async () => renderer.unmount());
});
