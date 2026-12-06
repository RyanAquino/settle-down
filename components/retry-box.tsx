import { StyleSheet, Text, type StyleProp, type ViewStyle } from 'react-native';
import { PressableScale } from '@/components/motion';
import { theme } from '@/utils/theme';

// An error that can be acted on: what went wrong on the left and its action at the
// trailing edge, in a box as wide as its card. The action is a word of its own, never
// appended to the message, so a message that wraps leaves no empty end beside it and
// never parts the action from its box. The whole box is the button.
export function RetryBox({
  message,
  action,
  onPress,
  testID,
  style,
}: {
  message: string;
  action: string;
  onPress: () => void;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <PressableScale style={[styles.box, style]} haptic="light" onPress={onPress} testID={testID}>
      <Text style={styles.message}>{message}</Text>
      <Text style={styles.action}>{action}</Text>
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  // Small corners suit a message of one line or two, which a pill's round ends would squeeze.
  box: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: theme.radiusSm,
    borderWidth: 1,
    borderColor: theme.danger,
  },
  message: { flex: 1, fontSize: 12, color: theme.danger, fontWeight: '600' },
  action: { fontSize: 12, color: theme.danger, fontWeight: '600' },
});
