import { useEffect } from 'react';
import { useNavigation, usePreventRemove, useRoute } from 'expo-router';
import { useLeaveHistory } from '@/utils/use-leave-history';

type StackRoute = { key: string; name: string; params?: object };
type StackState = { index: number; routes: StackRoute[] };

const showsDetailsOf = (draftId: string) => (route: StackRoute) =>
  route.name === 'receipt-details' &&
  (route.params as { draftId?: unknown } | undefined)?.draftId === draftId;

// For a receipt's waiting screen and its details. A notification tap opens a receipt
// over whatever is on screen, so the same receipt's details can open above this screen
// while another one covers it: from a tap, or from the inbox a tap led to. This screen
// then leaves the history, so going back never shows the receipt's details a second
// time. A waiting screen left there would open the details again by itself once back on
// top, and a second details screen would edit, and could submit, the receipt again.
// Only details above count. A waiting route carries an opaque request, not its draft,
// so a second waiting screen of the same receipt above this one goes unnoticed, and
// both stay in the history until the result opens the details.
// While `held` (details posting their transaction), nothing takes this screen out of the
// history, Back included. It looks at the history as soon as it is let go, as it is
// then: details of the receipt opened above it meanwhile, and still there, make it leave.
export function useLeaveWhenReopened(draftId: string | undefined, held = false) {
  const navigation = useNavigation();
  const leaveHistory = useLeaveHistory();
  const { key } = useRoute();
  usePreventRemove(held);
  useEffect(() => {
    if (!draftId || held) return;
    const leaveIfReopened = ({ index, routes }: StackState) => {
      const own = routes.findIndex((route) => route.key === key);
      // The history ends at `index`, and its first screen has nothing to go back to.
      const above = routes.slice(own + 1, index + 1);
      if (own >= 1 && above.some(showsDetailsOf(draftId))) leaveHistory();
    };
    const state = navigation.getState();
    if (state) leaveIfReopened(state);
    return navigation.addListener('state', ({ data }) => leaveIfReopened(data.state));
  }, [draftId, held, key, navigation, leaveHistory]);
}
