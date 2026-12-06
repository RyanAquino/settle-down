# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Settle Down is an Expo SDK 58 / React Native app with Expo Router.
It photographs a receipt, uploads it to a separate backend that parses the line items, lets the user assign each item to members of a Settle Up group (or mark it "shared"), then posts the split as a Settle Up transaction.
The backend lives in another repo; this one is only the mobile client.

## Commands

```bash
npm start              # expo start (Expo Go)
npm run ios            # expo run:ios (native build; /ios is generated and gitignored)
npm run android
npm run lint           # expo lint (eslint-config-expo, flat config)
npm run type-check     # tsc --noEmit
npm run build:preview  # EAS internal-distribution build
npm run update:preview # EAS OTA update to the preview channel (also :production variants)
```

Run `npm run check` for formatting, typed lint, TypeScript, Jest/RNTL app tests, verification-tool tests, and Knip.
Install tooling dependencies with `npm ci --prefix tools/verify-ios --ignore-scripts --omit=dev`.
See `docs/ci.md` for native checks and CI activation.
Tests live in `tests/`, outside Expo Router's `app/` directory.
Receipt calculations, parsing, and API schemas live in `utils/receipt.ts`; retry logic is in `utils/retry.ts`; background scans are in `utils/scan-*.ts`.
The removed `reset-project` script referenced a nonexistent file.

## Architecture

The app is a single stack of routes in `app/`, with no tabs and no global screen state.
Screens hand work to each other with `router.push` or `router.replace`; a receipt moves between them as a draft ID, never as a serialized receipt.

- `index.tsx` mounts `camera.tsx` as a component (not a route) and only while the screen is focused, so the camera is released when you navigate away.
  Behind the first-launch permission prompts both show their controls idle, with no camera and nothing to press or focus, until the prompts are answered (`usePermissionRequestSettled`); answering them only brings the camera feed in.
  A capture or library pick calls `prepareScan` (`utils/scan-request.ts`), which keeps the photo in memory and pushes `/loading` with an opaque `request` ID.
- `loading.tsx` claims that request, copies the photo into a new Receipt Inbox draft with a fresh scan, and uploads it under the draft's scan ID.
  It treats only `isConnected === false` as offline; `null` counts as online on purpose.
  Offline, or when the upload fails, it returns to the inbox, where the photo uploads by itself later; if the draft could not be saved it shows an error on the camera screen instead.
  After the backend accepts the photo (`202`) it shows "Reading receipt" with **Scan another**, its only action; push needs no opt-in.
  It follows the draft as the sync loop saves answers into it, and `replace`s to `/receipt-details?draftId=` when the result arrives while it is focused.
  An `unreadable` scan offers a retake in place (the same draft, a new scan ID); a `failed` one offers **Try again** (the same photo, a new scan ID).
  A `rejected` photo, which the backend will never take, offers **Use another photo**: the same camera as a retake, with its Library button, and never **Try again**, since the same photo would only be refused again.
  Its copy says the photo is too large or the wrong format, and nothing about how the receipt was framed, because nothing was read.
  Each of the three takes its title, text and action from one table (`results`), and all have a Back button, which leaves the photo in the inbox, and **Discard receipt**, which confirms with the inbox's alert (`utils/discard-draft.ts`).
  The photo keeps one frame in every state, so only the text and actions below it change.
  The text under the title has room for two lines at the phone's text size (`Detail`), and the actions one room, the steps' own height at that size (`useFooterRoom`), so the photo sits at the same pixels in all five states at the default size and at large ones.
  A notification tap can put another screen on top of it, and `router` acts on the top screen, so it never navigates while covered.
  An upload that fails meanwhile is handled once it is back on top, unless the photo has gone up by then.
  A discard confirmed in its alert after a tap covered the screen takes only this screen out of the history (`useLeaveHistory`), where `router.back()` closed the receipt the tap had opened and left this screen waiting on a draft that was gone.
  A draft submitted or discarded on another screen takes this one out of the history (`useLeaveHistory`, a `POP` dispatched from its own navigation), or, while it is on top, replaces it with the inbox and its "already submitted or discarded" notice.
  It leaves the history the same way once its receipt's details open above it, from a tap or from the inbox a tap led to (`useLeaveWhenReopened`): back on top it would open that result a second time.
  Until those details open, a tap for the same receipt puts a second waiting screen above a covered one, and going back passes both: the route carries an opaque request, not its draft, so the hook cannot tell whose waiting screen is above.
- `inbox.tsx` lists drafts with their scan status (`draftStatus`) and refreshes on every inbox change.
  A photo not uploaded yet reads Uploading or Waiting to upload, which no draft records: the sync loop's `uploadWaiting` says which, and the screen subscribes to `subscribeToUploadWaits` and hands the value to its list as `extraData`.
  `tests/inbox-upload-waits.test.tsx` runs the real screen over the real loop through a failed upload, its retry and a `Retry-After` that ends, so a change to either side that leaves the label stale fails there.
- `receipt-details.tsx` is the large screen (~1700 lines).
  It opens a saved draft (`draftId`), or inline mock data when `useMockData=true`.
  It uses `useLeaveWhenReopened` too, so a receipt does not keep two details screens in the history, each editing and able to submit it.
  Details that are posting their transaction are the exception: they cannot leave until it is answered (the hook holds them with `usePreventRemove` while `posting`), and once a tap has covered them the receipt can open again, from the inbox or its reminder.
  Only the screen that posts holds its place: a second details screen holds no request, so Back leaves it while the first still waits for its answer.
  Once the answer arrives, whatever it is, the screen that posted looks at the history as it is then and leaves if the receipt's details are still above it, so going back never shows them twice; if the second screen was left meanwhile, the first stays as the receipt's only one.
  So what is known of a receipt's submission is kept by draft in `utils/receipt-submissions.ts`, not in the screen: every details screen of the receipt shows it being sent, then sent, and none edits it or posts it a second time.
  Its sheets (the group and date pickers, an item's split, a discount or points line, the share preview and the photo) are one `sheet` state, which closes when the screen loses focus.
  A tap can push another receipt over the details at any moment, and React Native keeps a `Modal` up while its screen is only covered, so a sheet left open would show over that other receipt.
  The share preview shows a complete receipt only, so it also closes when an answer leaves the receipt incomplete under it (a refreshed roster that drops a member unassigns their items): a sheet that is open always shows, and never comes back by itself.
  It fetches groups, then the selected group's users, lets the user edit costs, tax and date, and POSTs `/api/v1/settle-up/transactions/`.
  All three go through `apiRequest`, so none waits without end: a list is given up on after 15 seconds and asked for again, and the transaction after 130, which reports it as unconfirmed like a lost answer (the backend may make four calls of up to 30 seconds to Settle Up before it answers).
  The lists are asked for again by `retryApiCall` (`utils/retry.ts`); the transaction is sent once, since nothing stops a second one from being created.
  The OK of its "Synced" alert takes the details out of the history with `useLeaveHistory`, never `router.back()`: a tap can open another receipt over them while the transaction is being posted or the alert is up, and `router` would close that receipt instead.
  For the same reason each alert that answers the transaction names its receipt, by its shop or else its date: it can come up over another one.
  Details that left with the answer, from under the receipt's second details screen, are gone before the "Synced" alert's OK, which then does nothing: its `POP` is aimed at their own navigator, which takes no screen for a source it no longer has.

### Background scans

- `utils/receipt-inbox.ts` stores each draft's `scan` (`{id, capturedAt, status}`, status `uploading`, `queued`, `processing`, `unreadable`, `failed` or `rejected`).
  `uploading` and `rejected` are the phone's own: the backend has no scan under the ID yet, or answered the upload with a `413`, so it never will.
  Every place that words a status (the waiting screen, the inbox label, the reminder) covers all of them in a `switch` or a `Record`, so a new status fails the type check and the lint (`switch-exhaustiveness-check`) until each has its own copy.
  A `ready` or `needs_review` result is saved as the draft's `receipt` and never appears as a status; the finished scan keeps its ID so its notification can still be dismissed.
  Drafts saved before background scans have no `scan` and get one on their first sync.
- `utils/scan-api.ts` is the client for `PUT`/`GET`/`DELETE /api/v1/receipts/scans/{scan_id}` and `PUT /api/v1/receipts/push-token`.
  It never throws; each answer comes back as a kind (`scan`, `missing`, `deleted`, `conflict`, `rejected`, `busy` with its `Retry-After`, `error`), a delete's as `done`, `busy` or `error`, and a push-token registration's as `registered`, `busy` or `error`.
  `rejected` is a `413`, final whoever sends it: the photo is over the backend's `RECEIPT_IMAGE_MAX_BYTES`, or its photo host refused it (over the Cloudinary plan's limit, or not an image it reads), or something on the way would not carry it.
  The backend's `detail` is a sentence for people and says nothing the app may branch on, so the app cannot tell a photo that is too large from one the host cannot read, and words both as one state.
  A `404`, `409` or `410` says something about a scan only when it is the backend's own, which its `detail` body shows: every backend refusal carries one.
  A host with no app behind the URL, an offline tunnel and a backend from before the scan routes answer `404` too, and those are an `error` to try again, never a reason to give a photo a new scan ID or to drop a pending delete.
  Every scan request goes through `apiRequest` (`utils/api.ts`), whose time limit covers the whole exchange, the answer's body included, and cancels the request when it is up.
  `fetch` resolves at the response headers and Android's HTTP client has no timeout of its own, so a limit that ends at the headers lets a stalled body hold its lane of the sync loop until the app is restarted.
  An upload cannot resume, so its time limit grows with the photo's size instead of cutting a large photo off at the same point on every try: the time to send it at about 0.5 Mbps, plus a minute for the backend's answer (`uploadAnswerTime`).
  That minute comes from the backend, which has the photo only once all of it is sent and answers after hosting it: 50 seconds for Cloudinary at its slowest (four connection tries of 5 seconds, its `CLOUDINARY_CONNECT_TIMEOUT`, then one read of up to 30, its `UPSTREAM_HTTP_TIMEOUT`), 5 for a Redis or broker call that times out, and 5 for the answer to travel.
  If the backend raises either timeout, raise `uploadAnswerTime` with it: a phone that gives up sooner never sees the `503` and its `Retry-After`, and sends the whole photo again after a backoff of seconds.
  Each upload also sends `captured_label`, the capture time as this phone's clock shows it ("12:13 AM" or "00:13"), which the backend uses in the push; it is kept to the one short line the backend accepts, since a refused upload would only be retried.
  Hermes reads the clock from the locale alone, so `phoneClock()` (`utils/clock.ts`) adds the iPhone's 24-Hour Time switch, which iOS keeps in the global user defaults (`AppleICUForce24HourTime`, `AppleICUForce12HourTime`) and React Native's `Settings` reads.
- `utils/scan-sync.ts` is the sync loop started by the root layout, in two lanes that never wait on each other; each lane runs one pass at a time.
  The store lane asks about scans the backend already has: it sends the deletes queued in `utils/scan-deletes.ts`, checks queued and processing scans, and saves their results.
  The upload lane sends drafts still `uploading`, newest first and one photo at a time.
  A photo can take minutes to go up and a status check a moment, so a receipt that is ready is picked up while another photo is going up or keeps being refused; never make a status check or a delete wait for an upload.
  Both lanes run on launch, on return to the foreground, on a NetInfo reconnect and on the timer, which polls from 2 to 10 seconds while a scan is queued or processing.
  The timer is set the moment an upload is accepted, so a scan's first check never waits for the photos the upload lane has yet to send.
  An inbox change (every edit on the details screen saves the draft) runs, debounced, the upload lane and a store pass that only deletes, and it never puts off the timer of the next check.
  An upload a screen starts with `uploadScan` hands back to the loop's timer whatever it ends with, so a failed or refused upload is tried again after its backoff or `Retry-After`.
  The backend's `404`, or its `410` for the draft's current scan, moves the photo to a new scan ID with the same `capturedAt`.
  A `413` to an upload marks the draft's scan `rejected`, which takes the photo out of the upload lane for good: nothing sends it again, and only another photo (`retakeScan`, a new scan ID) moves the receipt on.
  Never store such a photo as `unreadable`: that tells the user to frame the receipt better, and the same photo picked again is refused again.
  A `503` or `429` to an upload holds back only the uploads until its `Retry-After`: the backend refuses every new photo while its photo host is down, and still answers for the scans it has.
  One to a status check or a delete means the scan store itself is down, and pauses every request.
  `uploadWaiting` is the inbox's word for a photo that waits rather than goes up: nothing is sending it, and a failed upload not yet tried again, a `Retry-After` or a missing connection holds it back.
  `subscribeToUploadWaits` is told every time that answer changes, including when an upload starts or ends and at the moment a `Retry-After` is over, which no request may mark.
  A delete leaves the list on the backend's `204` (it answers that even for a scan it never had), or on its own word that the scan is unknown or deleted; any other answer keeps it for the next sync.
- `utils/scan-notifications.ts` parses `scan-result` pushes, registers the Expo push token and dismisses one receipt's delivered notifications.
  Push is available only on iOS in Expo Go (`pushAvailable`); native builds set `enableRemoteNotifications: false` and have no FCM config.
- `utils/receipt-reminder-lifecycle.ts` owns the notification handler for both reminders and scan results.
  It hides a scan-result push, banner, sound and Notification Center entry, while its receipt is on screen: on the loading screen, and on the details, which a poll can open a moment before the push arrives.
  On return to the app it dismisses the push the phone showed meanwhile for the receipt still on screen.
  It routes taps from a cold start and a running app through one lookup.
  A tap pushes its receipt over whatever is on screen, so Back returns there, and navigates only when that receipt is already the one on screen: `router.navigate` reuses any top screen of the same route, which would turn another receipt's screen into this one's.
  It registers the push token whenever notifications are allowed, however they were allowed: after the first-launch request answers, or on return to the app from Settings.
  That happens once per launch, and again after notifications are turned off and on.
  A registration that fails (no network, a timeout, a `503`) is tried again by itself, since the server sends no push while it has no token: after 5 seconds, then twice as long each time up to 5 minutes, and at once when the phone is back online or the app comes forward.
  Offline or in the background it waits for that return, and it never asks for the permission.
  A `503` or `429` comes back from `putPushToken` as `busy` with its `Retry-After`, and nothing sends the token before that wait is over, not even a return to the app or a reconnect: the token goes out when it ends.

Every request builds its headers with `apiHeaders()` in `utils/api.ts`: the optional `EXPO_PUBLIC_AUTH_TOKEN` as a Bearer token, `ngrok-skip-browser-warning`, and `X-Installation-Id`.
The installation ID (`utils/installation.ts`) is a UUID stored once in the document directory, and the backend files this phone's scans and push token under it.

### Non-obvious invariants

- **Permissions are asked once, on the first launch.**
  `requestPermissionsOnce` (`utils/permissions.ts`), started by the root layout once navigation is ready, asks for the camera and then notifications, back to back, and only for what was never answered.
  The notification half is `requestNotificationPermission` in `utils/receipt-reminders.ts`, which creates the Android channel first (Android 13+ needs it before its prompt) and writes the old `receipt-reminder-permission-requested` marker.
  A `permissions-requested` file in the document directory records that both were answered, so it never runs again; an install from before it gets it once, and a launch killed with a prompt open asks again.
  Nothing else may ask for a permission, and `tests/permissions.test.ts` fails on any other request call: the camera screen links to Settings, and **Pick from library** needs no permission.
  In Maestro flows, `launchApp` sets the camera before the launch and the iOS driver answers the notification prompt from `permissions.all`; the home screen's controls can be found and pressed only once both are answered.

- **Item cost is the line total.**
  `cost` from the API already includes quantity, so never multiply it by `quantity` when computing subtotals or splits.
- **Discounts are allocated on the server.**
  From a backend that reports `reconciliation`, `cost` is each line's share after every discount, coupon, points and surcharge, and `list_price` is the printed price.
  While `reconciliation.status` is not `reconciled`, every `cost` is 0 so nothing can be split, and the details screen shows printed prices and the **Discounts & points** review.
  Corrections go to `POST /api/v1/receipts/allocations/` (`utils/receipt-recalculation.ts`) and the result is stored in the draft as `edits.allocation`, with `edits.adjustments` the corrected lines; sync stays blocked while they are out of step.
  The request goes through `apiRequest` with a 15 second limit, so a recalculation that gets no answer ends as an error that can be retried instead of leaving the review waiting.
  Never compute deduction shares in the app: the rules live in the backend.
- **A scan answer never outlives its draft.**
  Every saved server answer re-reads the draft in the same synchronous step and applies only while the draft still waits on that scan ID, so a late answer cannot bring back a discarded or submitted draft or overwrite a retake.
  `saveDraft` throws for a removed draft for the same reason.
- **Small JSON files are replaced through `utils/snapshot.ts`.**
  Writing over a file can leave it truncated, and a move with `overwrite` deletes the old file before it moves the new one in (expo-file-system, on iOS and Android), so an app killed in between finds nothing under the name.
  `writeSnapshot` moves the last complete version aside as `previous` first, and `readSnapshot` falls back to it, so a kill at any point leaves the version from before the write or the one after it.
  A draft's `draft.json`, the pending scan deletes (`scan-deletes.json`) and the reminders' record of which mornings are over (`receipt-reminder-mornings.json`) are saved this way.
- **A retake or a retry is a new scan ID.**
  Scans are immutable on the server; reusing an ID for different bytes is a `409`.
  `removeDraft`, retakes and retries queue a delete for the scan they leave behind, and retakes and retries also dismiss its delivered push, which a tap would otherwise report as submitted or discarded.
  Every scan of a draft carries the `capturedAt` of its first photo, a retake's too.
  The inbox lists the receipt at that time, so a push that names it ("Your receipt from 12:10 PM") matches an entry there, and the backend dates a receipt with no printed date by it.
- **Per-item state is keyed by `item_order`, not array index.**
  This covers `userSelections`, `costInputs` and React keys.
  Items are sorted by `item_order` once on init.
- **Amounts display in the selected group's currency.**
  `GET /groups/` returns each group's ISO `currency`, and `formatMoney` in `receipt-details.tsx` formats with `Intl` `symbol` style (`¥`, `NT$`, `HK$`).
  Whole amounts drop `.00`.
  Until a group is selected, amounts are plain numbers with no symbol.
  Don't hardcode a currency symbol.
  A scan from a backend that reads it carries the receipt's own ISO `currency`: a new receipt starts in the first group with that currency, and the details screen warns under GROUP when the chosen group's differs, because Settle Up records the group's currency and nothing converts.
- **Multipart upload:** SDK 56+ replaced the global `fetch` with `expo/fetch`.
  Its FormData doesn't accept React Native's `{ uri, type, name }` objects, so append `new File(uri)` from `expo-file-system`.
  Never set `Content-Type` manually on multipart requests, because fetch has to add the boundary itself.
- **`EXPO_PUBLIC_*` variables are inlined at bundle time.**
  `.env` is gitignored, so EAS cloud builds get these values from EAS environment variables.
  A build without a base URL keeps photos in the inbox and the details screen local.
- **Verification builds hold offline photos.**
  With `extra.verifyOfflineImport`, simulated offline imports are saved without a scan and the sync loop leaves them alone until they are opened, so Maestro flows see them stay in the inbox.
- **Debug mock data:** setting `EXPO_PUBLIC_SHOW_DEBUG_SKIP_BUTTON=true` adds a "Skip to Receipt" button that opens the details screen with mock data, so you can work on that screen without a backend.

### UI conventions

- Design tokens (`theme`, `shadow`, `type`, `motion`) and the per-user color helpers are in `utils/theme.ts`.
  Use `buildUserColorMap` (colors assigned by index, so they're always distinct) for a known member list.
  `theme.success` and `theme.warn` are for dots, fills and borders; small text uses `theme.successText` and `theme.warnText`, which keep the 4.5:1 WCAG AA contrast on every surface (`tests/theme.test.ts`).
- An error that offers its action is a `RetryBox` (`components/retry-box.tsx`): what failed on the left and the action, **Retry** or **Try again**, at the trailing edge, in a box as wide as its card.
  The whole box is the button, and the action is a word of its own, never appended to the message, so a message that wraps leaves no empty end beside it.
  Its message says what failed and leaves the action to the label ("Couldn’t recalculate the receipt.", never "Please try again."); an alert, which has no action of its own, keeps the full sentence.
  The details screen uses it for the group list, for a change it could not save and for the discounts' recalculation.
  Its group errors sit under the GROUP row, never in it, so the group's name keeps its room and the row stays where it is; a name longer than the row ends in an ellipsis.
- A control that is disabled looks it, at `opacity: 0.4`, as the sheets' editors and **Show me my share** do: **Save for later** while the receipt is being sent, and the discount lines with their **Add a discount or points** while they are recalculated.
- The status bar is a screen option (`statusBarStyle`), never expo-status-bar's `StatusBar`.
  On iOS the top screen of react-native-screens' stack decides the status bar, with the system appearance's style when it sets none, and a `StatusBar` component has no effect; on Android react-native-screens sets it from the same option, and a `StatusBar` would take turns with it.
  The root layout gives every screen a dark one, and a component drawn over black calls `useScreenStatusBar('light')` (`utils/screen-status-bar.ts`) for as long as it is mounted, as the camera does on the home screen and in the waiting screen.
  `tests/screen-status-bar.test.tsx` reads what each screen hands react-native-screens.
- Use the built-in RN `Animated` API with `useNativeDriver`.
  Reanimated is installed but no Babel plugin or worklets are configured, so don't write Reanimated code.
  Reuse `Entrance` (staggered fade-and-lift) and `PressableScale` (press spring plus haptics) from `components/motion.tsx`.
- Animated values are created with `useState(() => new Animated.Value(...))` rather than `useRef`, because the React Compiler is enabled (`experiments.reactCompiler`) and the lint rules for it apply.
  Existing `eslint-disable` comments for `react-hooks/*` each have a justification comment next to them; follow that pattern.
- The compiler memoizes the components and hooks of a device bundle, and Jest compiles them the same way (`tests/support/jest-transform.cjs`), so the suite runs what ships.
  `tests/support/jest-setup.ts` also names React Native in `navigator.product`, as a device does before any app code runs: expo-router reads it to run the effects that bind the imperative `router` as layout effects, ahead of the root layout's own.
  Without it they are passive effects, and a notification tap that starts the app throws in Jest where it navigates on a phone.
  A compiled component renders again only what depends on a prop, state or context that changed.
  Anything else it shows must reach it through one of those: subscribe with `useSyncExternalStore` and use the value it returns, never only the re-render.
  A `FlatList` is handed the same `renderItem` on every render, so whatever its rows read outside `data` goes in `extraData`, as the inbox does for upload waits.
- Imports use the `@/` alias for the repo root.

## Distribution notes

- `runtimeVersion` uses the `appVersion` policy, so OTA updates only reach builds with the same `expo.version` in `app.json`.
- Builds, updates and restores use `@org-ryan/settle-down`.
  Keep the owner, EAS project ID and update URL in `app.config.ts`.
  Configure EAS environment variables in the org project.
- Run **Publish Expo Go previews** on `main` to publish or restore the org preview.
  Each GitHub prerelease records its org update group in `expo-groups.json`.
- Restoring a preview from before background scans keeps working with the synchronous `/receipt-items/` route, but it hides drafts whose photo was retaken: a retake is saved as `photo-<scanId>.<ext>`, and older bundles accept only `photo.<ext>`.
  Both snapshots name the retaken photo, so the draft stays on the device and comes back when a newer preview is published.
  Those bundles read no `scan` at all, so a draft opens there whatever its scan status, a `rejected` one included, as a photo to scan their own way.
- Expo Go QR links from `eas update` return a 403 for people who aren't members of the Expo project.
  To share, invite testers to the `org-ryan` org and use the org project's update, or share internal-distribution EAS builds.
  iOS builds need a paid Apple Developer account.
