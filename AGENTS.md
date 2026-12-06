# Settle Down

This repository contains the Expo Router mobile client for iOS and Android. A separate backend reads receipt photos and handles Settle Up API requests. The client lets users correct the receipt, assign items to group members, and submit the split.

## Starting a feature or fix

Start every feature and bug fix by creating a dedicated Git worktree for it with `git worktree add`. Make changes, run checks, and commit from that worktree.

Assign pull requests to `RyanAquino` when opening them.

Include the fixtures, accessible controls, and assertions needed for CI `/verify` to exercise each simulator-observable change when the PR opens. The verifier runs trusted tooling from the default branch against the PR’s app build. Use capabilities already available there, or land a prerequisite tooling PR first. Document how to reach the changed behavior and what the verifier should observe.

## Local development

Use the Node version in `.nvmrc`. Install both npm packages from the repository root to run the full set of local checks.

```sh
nvm use
npm ci
npm ci --prefix tools/verify-ios --ignore-scripts --omit=dev
```

For a fresh checkout, copy `.env.sample` to `.env` and set `EXPO_PUBLIC_API_BASE_URL` to a backend reachable from the device. Expo embeds `EXPO_PUBLIC_*` values in the app bundle. Set `EXPO_PUBLIC_SHOW_DEBUG_SKIP_BUTTON=true` to open receipt details with sample items and skip the upload.

Run `npm start` for the Expo dev server, or `npm run ios` / `npm run android` for a native build. The native project directories are generated. Put persistent Expo configuration in `app.json` and keep EAS project selection in `app.config.ts`.

## Receipt flow

- `app/index.tsx` mounts the camera while the home screen is focused.
  Preserve camera release on navigation.
  Capture, library selection, and inbox retry use `prepareScan` to pass an opaque request ID to `app/loading.tsx`.
  The selected photo or draft stays in memory until the loading screen claims it.
- The upload screen treats only an explicit `isConnected === false` as offline.
  Save camera captures and library imports in the Receipt Inbox before upload.
  When offline or after upload retries are exhausted, return users to the inbox; the photo uploads by itself once the app is online.
  A notification tap can cover the upload screen, and `router` acts on the top screen, so a covered upload screen never uses `router`: it handles a failed upload once it is back on top, and when its draft disappears it removes only itself from the history.
  Whatever can run while its screen is covered (an answer that arrives, an alert's button) leaves with `useLeaveHistory`, which takes that screen out of the history wherever it is.
  The details screen's "Synced" alert does: a tap can open another receipt over the details while the transaction is being posted or the alert is up, and `router.back()` would close that receipt instead.
  The upload screen's Discard alert does too, when it is answered after a tap covered the screen.
  Details that left with the answer, from under the receipt's second details screen, are gone before the "Synced" alert's OK, which then does nothing: its `POP` is aimed at their own navigator, which takes no screen for a source it no longer has.
  A tap opens its receipt over whatever is on screen with `router.push`, so Back returns there, and uses `router.navigate` only when that receipt is already on screen.
  The screen underneath stays mounted, and React Native keeps a `Modal` up while its screen is only covered, so the details screen closes whatever sheet it has open when it loses focus; a modal added to any screen a tap can cover needs the same.
  A receipt's upload screen or details leave the history once the same receipt's details open above them (`useLeaveWhenReopened`), so going back never shows a receipt's details twice.
  Only details opening above does that.
  Details that are posting their transaction cannot leave until it is answered, so a receipt opened again meanwhile has two details screens; its submission is kept by draft (`utils/receipt-submissions.ts`), and the second screen can neither edit the receipt nor send it again.
  Only the screen that posts holds its place (`useLeaveWhenReopened` holds it with `usePreventRemove` while `posting`): the second holds no request, and Back leaves it.
  Once the answer arrives, whatever it is, the screen that posted looks at the history as it is then and leaves if the receipt's details are still above it; if the second screen was left meanwhile, the first stays as the receipt's only one.
  A tap for a receipt still being read, made while another screen covers its upload screen, puts a second upload screen in the history, and going back before the result is saved passes both.
- Scans run in the background: `utils/scan-api.ts` talks to the scan routes, and `utils/scan-sync.ts` uploads waiting photos, checks scans being read, saves results into their draft, and deletes the server copy.
  A retake or retry is always a new scan ID.
  A `413` to an upload is final: the draft's scan becomes `rejected`, the photo is never sent again, and its screens ask for another photo and say it is too large or the wrong format, never that the receipt could not be read.
  Never let a late server answer recreate a removed draft or overwrite a newer scan.
  Uploads have a lane of their own: a status check or a delete never waits for a photo to go up, and an upload told to wait (`Retry-After`) holds back only the uploads.
  Take a `404`, `409` or `410` as the backend's word about a scan only when it carries the backend's `detail` body; anything else that answers for its URL is an error to try again.
- Append an `expo-file-system` File to the multipart field `file` and let fetch set the boundary.
  When the result arrives while the loading screen is focused, it replaces itself with `/receipt-details?draftId=`.
  Screens pass draft IDs, never serialized receipts.
- Build request headers with `apiHeaders()` in `utils/api.ts`, which adds the bearer token, the ngrok header and `X-Installation-Id`.
  Send backend requests with `apiRequest()` from the same file: its time limit covers the answer's body too, so an answer that stalls after its headers cannot hold the sync loop or a screen.
  Remote push reaches only Expo Go on iOS (`pushAvailable()`).
  It needs no opt-in: the push token registers by itself whenever notifications are allowed, and a registration that fails is tried again by itself until the backend has the token, never before a `Retry-After` the backend asked for is over.
- The first launch asks for every permission at once, camera then notifications, back to back (`utils/permissions.ts`).
  Never add another permission prompt anywhere; without access, link to Settings.
  `tests/permissions.test.ts` fails on any other permission request in `app/`, `components/` or `utils/`.
  Until both prompts are answered, the home screen and the camera show their controls idle, with no camera feed and nothing that can be pressed or focused, so answering only brings the feed in and moves nothing.
  In Maestro flows, `launchApp` sets the camera before the launch and the iOS driver answers the notification prompt from `permissions.all`, so a flow's first step on the home screen waits for both answers.
- Keep API schemas, receipt parsing, totals, split payloads, and currency formatting in `utils/receipt.ts`.
  Each item's `cost` already covers its full quantity.
  Use `item_order` as the stable key for rendering, cost edits, and member selections.
  Format amounts using the selected group's currency and display plain numbers until a currency is available.

## UI and tests

Use `@/` for imports from the repository root. Reuse design tokens and member colors from `utils/theme.ts` and the React Native Animated primitives in `components/motion.tsx`. Keep Jest tests in `tests/` so Expo Router only discovers screens and layouts in `app/`.

Show an error that offers an action with `RetryBox` (`components/retry-box.tsx`): the message on the left and the action at the trailing edge, never appended to the message.

Device bundles are compiled by the React Compiler, and Jest compiles the app the same way (`tests/support/jest-transform.cjs`).
A compiled component renders again only what depends on a prop, state or context that changed.
A value from `useSyncExternalStore` counts only where it is used, and whatever a `FlatList` row reads outside `data` goes in `extraData`.

Run a focused suite while editing, for example `npm test -- --runInBand tests/receipt.test.ts` for receipt calculations. Run `npm run check` for formatting, lint, TypeScript, Jest with coverage, iOS verification-tool tests, and unused-code checks. The tooling tests start a local fixture server.

See [CI checks](docs/ci.md) for native smoke tests and production bundle checks, and the [iOS verification guide](tools/verify-ios/README.md) for PR-specific simulator testing.
