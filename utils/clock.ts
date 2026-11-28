import { Platform, Settings } from 'react-native';

// The phone's clock, as an `Intl` option: `{ hour12 }` when the phone sets it apart
// from its locale, otherwise nothing, which leaves it to the locale.
// Hermes reads the clock from the locale alone, but an iPhone's 24-Hour Time switch
// overrides it, so en-US with the switch on shows 01:44 everywhere but in Hermes.
// iOS keeps that choice in the global user defaults, which `Settings` reads.
export function phoneClock(): { hour12?: boolean } {
  if (Platform.OS !== 'ios') return {};
  try {
    if (Settings.get('AppleICUForce24HourTime')) return { hour12: false };
    if (Settings.get('AppleICUForce12HourTime')) return { hour12: true };
  } catch {
    // A binary without the settings module follows the locale.
  }
  return {};
}
