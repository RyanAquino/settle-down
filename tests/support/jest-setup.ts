// jest-expo runs every test as Expo Go, so importing expo-notifications registers
// its push token listener and warns that Expo Go on Android has no remote push.
// The app asks for a push token only on iOS (pushAvailable), so that warning says
// nothing about the code under test. Silence only its source, keeping every other warning.
jest.mock('expo-notifications/build/warnOfExpoGoPushUsage', () => ({
  warnOfExpoGoPushUsage: () => {},
}));

// On a device React Native names itself in `navigator.product` before any app code runs
// (Libraries/Core/setUpNavigator.js), and Jest's environment does not. expo-router reads
// it to choose its effects: with it, the ones that bind the imperative `router`, report
// the navigation state and prevent removal are layout and insertion effects, and without
// it passive ones, which run later. The root layout's own effects then came first, so a
// notification tap that starts the app threw where it navigates on a phone.
Object.defineProperty(globalThis.navigator, 'product', {
  value: 'ReactNative',
  configurable: true,
});
