import { useNavigation, type NativeStackNavigationProp } from 'expo-router';
import type { ParamListBase } from 'expo-router/react-navigation';
import { useLayoutEffect } from 'react';

// Every screen is drawn on a light background, so the root layout gives each a dark status bar.
export const screenStatusBar = 'dark';

// Gives the screen this component is on a status bar of this style while the component is
// mounted, and the screen's dark one back when it unmounts. The camera, drawn over black, asks
// for a light one, on the home screen and in the waiting screen alike.
//
// It is a screen option because react-native-screens decides the status bar. On iOS the top
// screen of the native stack answers for it, with the system appearance's style when it sets
// none, and expo-status-bar's `StatusBar` has no effect. On Android react-native-screens applies
// the same option, so a `StatusBar` there would only take turns with it.
export function useScreenStatusBar(style: 'light' | 'dark') {
  const navigation = useNavigation<NativeStackNavigationProp<ParamListBase>>();
  useLayoutEffect(() => {
    navigation.setOptions({ statusBarStyle: style });
    return () => navigation.setOptions({ statusBarStyle: screenStatusBar });
  }, [navigation, style]);
}
