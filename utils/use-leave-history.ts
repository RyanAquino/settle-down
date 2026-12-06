import { useCallback } from 'react';
import { useNavigation } from 'expo-router';

// Returns what takes this screen out of the history, wherever it is in it. A notification
// tap can open a receipt over any screen at any moment, and `router` acts on the screen on
// top: `router.back()` from a covered screen closes the receipt that was just opened and
// leaves this one. So whatever can run while this screen is covered (an answer that
// arrives, an alert's button) leaves with this, never with `router`. On top it does what
// going back does.
export function useLeaveHistory() {
  const navigation = useNavigation();
  return useCallback(() => {
    // Aimed at the screen's own navigator, from the screen's own navigation, which adds
    // the screen as the source: the POP then takes this screen. Without a target it
    // would take the one on top. From a screen that has left already, as details that
    // left with their transaction's answer before its alert's OK, the POP finds no
    // source, and the navigator it is aimed at takes no screen for it and reports nothing.
    const target = navigation.getState()?.key;
    if (target) navigation.dispatch({ type: 'POP', payload: { count: 1 }, target });
  }, [navigation]);
}
