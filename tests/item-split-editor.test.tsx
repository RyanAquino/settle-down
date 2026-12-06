import { render, screen, userEvent } from '@testing-library/react-native';
import { StyleSheet, type StyleProp, type ViewStyle } from 'react-native';
import ItemSplitEditor from '../components/item-split-editor';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

test('quantity splits can be saved after the last unit is assigned', async () => {
  const onSave = jest.fn();
  const user = userEvent.setup();
  await render(
    <ItemSplitEditor
      item={{
        english_name: 'Beer',
        japanese_name: 'ビール',
        item_order: 1,
        quantity: 3,
        cost: 900,
        discount: 0,
      }}
      users={[
        { id: 'aya', name: 'Aya' },
        { id: 'ren', name: 'Ren' },
      ]}
      currency="JPY"
      onCancel={jest.fn()}
      onSave={onSave}
    />,
  );

  await user.press(screen.getByRole('tab', { name: 'By quantity' }));
  await user.press(screen.getByRole('button', { name: 'Add one to Aya' }));
  await user.press(screen.getByRole('button', { name: 'Add one to Ren' }));
  expect(screen.getByText('1 of 3 left to assign')).toBeOnTheScreen();
  expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled();

  await user.press(screen.getByRole('button', { name: 'Add one to Ren' }));
  expect(screen.getByRole('button', { name: 'Add one to Aya' })).toBeDisabled();
  await user.press(screen.getByRole('button', { name: 'Done' }));
  expect(onSave).toHaveBeenCalledWith({
    mode: 'quantity',
    portions: [
      { memberId: 'aya', units: 1 },
      { memberId: 'ren', units: 2 },
    ],
  });
});

test('a checkbox row and a stepper row are one height, so the sheet keeps its place when the mode changes', async () => {
  const user = userEvent.setup();
  await render(
    <ItemSplitEditor
      item={{
        english_name: 'Onigiri',
        japanese_name: 'おにぎり',
        item_order: 1,
        quantity: 2,
        cost: 200,
        discount: 0,
      }}
      users={[{ id: 'aya', name: 'Aya' }]}
      currency="JPY"
      onCancel={jest.fn()}
      onSave={jest.fn()}
    />,
  );
  const style = (element: ReturnType<typeof screen.getByRole>): ViewStyle =>
    StyleSheet.flatten(element.props.style as StyleProp<ViewStyle>) ?? {};
  // The rows are laid out at their minimum height unless what they hold needs more.
  const checkboxRow = style(screen.getByRole('checkbox', { name: 'Aya' }));

  await user.press(screen.getByRole('tab', { name: 'By quantity' }));
  const add = screen.getByRole('button', { name: 'Add one to Aya' });
  const stepperRow = style(add.parent!.parent!);
  expect(stepperRow.minHeight).toBe(checkboxRow.minHeight);
  // The stepper's buttons fit inside that height with the row's padding and hairline, so they
  // never make a stepper row taller than a checkbox row.
  const padding = Number(stepperRow.paddingVertical ?? 0) * 2;
  const borders = (stepperRow.borderTopWidth ?? 0) + (stepperRow.borderBottomWidth ?? 0);
  expect(Number(style(add).height) + padding + borders).toBeLessThanOrEqual(
    Number(stepperRow.minHeight),
  );
});
