import { useEffect } from 'react';
import { useNavigation, useRoute } from 'expo-router';

type StackRoute = { key: string; name: string; params?: object };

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
export function useLeaveWhenReopened(draftId: string | undefined) {
  const navigation = useNavigation();
  const { key } = useRoute();
  useEffect(() => {
    if (!draftId) return;
    return navigation.addListener('state', ({ data: { state } }) => {
      const routes: StackRoute[] = state.routes;
      const own = routes.findIndex((route) => route.key === key);
      // The history ends at `index`, and its first screen has nothing to go back to.
      const above = routes.slice(own + 1, state.index + 1);
      if (own < 1 || !above.some(showsDetailsOf(draftId))) return;
      // The screen's own navigation adds it as the source, so this pops it, not the top screen.
      navigation.dispatch({ type: 'POP', payload: { count: 1 }, target: state.key });
    });
  }, [draftId, key, navigation]);
}
