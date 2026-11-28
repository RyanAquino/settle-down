// jest-expo runs every test as Expo Go, so importing expo-notifications registers
// its push token listener and warns that Expo Go on Android has no remote push.
// The app asks for a push token only on iOS (pushAvailable), so that warning says
// nothing about the code under test. Silence only its source, keeping every other warning.
jest.mock('expo-notifications/build/warnOfExpoGoPushUsage', () => ({
  warnOfExpoGoPushUsage: () => {},
}));
