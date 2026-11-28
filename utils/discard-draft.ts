import { Alert } from 'react-native';
import { removeDraft, type ReceiptDraft } from '@/utils/receipt-inbox';
import { dismissScanNotifications } from '@/utils/scan-notifications';

// Asks before discarding a receipt, then removes its draft and its scan's delivered
// push. `onDiscarded` runs only once the draft is gone.
export function confirmDiscardDraft(draft: ReceiptDraft, onDiscarded: () => void) {
  Alert.alert(
    'Discard this receipt?',
    'This removes the draft and its inbox photo from this device.',
    [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Discard',
        style: 'destructive',
        onPress: () => {
          try {
            removeDraft(draft.id);
          } catch {
            Alert.alert('Couldn’t discard receipt', 'Please try again.');
            return;
          }
          if (draft.scan) void dismissScanNotifications([draft.scan.id]);
          onDiscarded();
        },
      },
    ],
  );
}
