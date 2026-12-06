import { act, fireEvent, render, screen, userEvent, waitFor } from '@testing-library/react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import NetInfo from '@react-native-community/netinfo';
import {
  Alert,
  Dimensions,
  PixelRatio,
  StyleSheet,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import {
  createPhotoDraft,
  draftPhotoUri,
  listDrafts,
  newDraftScan,
  readDraft,
  removeDraft,
  saveDraft,
  type DraftScan,
} from '@/utils/receipt-inbox';
import { setActiveReceiptDraft } from '@/utils/receipt-reminder-lifecycle';
import { pendingScanDeletes } from '@/utils/scan-deletes';
import { dismissScanNotifications } from '@/utils/scan-notifications';
import { prepareScan } from '@/utils/scan-request';
import { syncScans, uploadScan, type UploadOutcome } from '@/utils/scan-sync';
import LoadingScreen from '../app/loading';
import { File, Paths, samplePhoto, setupInboxFiles } from './support/inbox-files';

const mockExpoExtra = { verifyOfflineImport: false };
jest.mock('expo-constants', () => ({
  get expoConfig() {
    return { extra: mockExpoExtra };
  },
}));
jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);
jest.mock('@/utils/receipt-reminder-lifecycle', () => ({
  setActiveReceiptDraft: jest.fn(),
}));
jest.mock('@/utils/scan-notifications', () => ({ dismissScanNotifications: jest.fn() }));
// The screen drives these; the sync loop's own tests cover the network.
jest.mock('@/utils/scan-sync', () => ({
  ...jest.requireActual<typeof import('@/utils/scan-sync')>('@/utils/scan-sync'),
  uploadScan: jest.fn(),
  syncScans: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void) => {
    const { useEffect } = jest.requireActual<typeof import('react')>('react');
    useEffect(effect, [effect]);
  },
  useLocalSearchParams: jest.fn(),
  useNavigation: () => mockNavigation,
  usePreventRemove: jest.fn(),
  useRoute: () => ({ key: 'loading' }),
  router: { back: jest.fn(), canGoBack: () => true, replace: jest.fn(), dismissTo: jest.fn() },
}));
const mockNavigation = {
  addListener: () => () => {},
  dispatch: jest.fn(),
  // The waiting screen alone in its stack.
  getState: () => ({ key: 'stack', index: 0, routes: [{ key: 'loading', name: 'loading' }] }),
};
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { fetch: jest.fn(), addEventListener: jest.fn() },
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
const mockRetake = { uri: '' };
jest.mock('../app/camera', () => {
  const { Pressable, Text } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    __esModule: true,
    default: ({
      onPhoto,
      onClose,
    }: {
      onPhoto: (uri: string, fromLibrary: boolean) => void;
      onClose: () => void;
    }) => (
      <>
        <Pressable accessibilityRole="button" onPress={() => onPhoto(mockRetake.uri, false)}>
          <Text>Take photo</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={onClose}>
          <Text>Close camera</Text>
        </Pressable>
      </>
    ),
  };
});

const receipt = {
  receipt_items: [
    {
      english_name: 'Tea',
      japanese_name: 'お茶',
      item_order: 1,
      cost: 100,
      quantity: 1,
      discount: 0,
    },
  ],
  en_shop_name: 'Shop',
  jp_shop_name: '店',
  tax_percentage: 0,
  total_amount: 100,
  receipt_date: new Date('2026-11-16T00:00:00Z'),
};
const offlineAlert = [
  'You’re offline',
  'Your receipt is saved and will be scanned once your phone is back online.',
];
const failedUploadAlert = [
  'Couldn’t upload receipt',
  'Your receipt is saved in your inbox and will be scanned automatically.',
];

// What the sync loop saves once the server answers.
function answer(status: DraftScan['status'] | 'ready', id = listDrafts()[0].id) {
  const draft = readDraft(id)!;
  if (status === 'ready') saveDraft({ ...draft, receipt });
  else saveDraft({ ...draft, scan: { ...draft.scan!, status } });
}
function uploadAnswers(status: DraftScan['status'] | 'ready', outcome: UploadOutcome = 'sent') {
  jest.mocked(uploadScan).mockImplementation((id) => {
    if (outcome === 'sent') answer(status, id);
    return Promise.resolve(outcome);
  });
}
const open = (input: Parameters<typeof prepareScan>[0]) =>
  jest.mocked(useLocalSearchParams).mockReturnValue(prepareScan(input).params);
const online = (isConnected: boolean) =>
  jest
    .mocked(NetInfo.fetch)
    .mockResolvedValue({ isConnected } as Awaited<ReturnType<typeof NetInfo.fetch>>);

let alert: jest.SpiedFunction<typeof Alert.alert>;
setupInboxFiles();
beforeEach(() => {
  mockExpoExtra.verifyOfflineImport = false;
  jest.spyOn(uuid, 'v4').mockImplementation(randomUUID);
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  online(true);
  uploadAnswers('queued');
  open({ photoUri: samplePhoto().uri });
});
afterEach(() => {
  jest.restoreAllMocks();
});

test('a new photo is saved, uploaded under its scan, and opens its result once it arrives', async () => {
  await render(<LoadingScreen />);
  expect(await screen.findByText('Reading receipt')).toBeOnTheScreen();
  expect(screen.getByText('You can lock your phone or scan another.')).toBeOnTheScreen();
  const [draft] = listDrafts();
  expect(uploadScan).toHaveBeenCalledWith(draft.id, 3);
  expect(setActiveReceiptDraft).toHaveBeenCalledWith(draft.id);
  expect(dismissScanNotifications).toHaveBeenCalledWith([draft.scan?.id]);
  expect(router.replace).not.toHaveBeenCalled();

  await act(() => answer('processing'));
  expect(screen.getByText('Reading receipt')).toBeOnTheScreen();
  await act(() => answer('ready'));
  expect(router.replace).toHaveBeenCalledWith({
    pathname: '/receipt-details',
    params: { draftId: draft.id },
  });
  expect(router.replace).toHaveBeenCalledTimes(1);
});

test.each(['unreadable', 'failed'] as const)(
  'a result push already delivered goes once the %s result shows on the open screen',
  async (status) => {
    await render(<LoadingScreen />);
    await screen.findByText('Reading receipt');
    const [draft] = listDrafts();
    expect(dismissScanNotifications).toHaveBeenCalledTimes(1);
    // The phone was locked, so the push went to Notification Center; unlocking saves the result.
    await act(() => answer(status));
    expect(dismissScanNotifications).toHaveBeenCalledTimes(2);
    expect(dismissScanNotifications).toHaveBeenLastCalledWith([draft.scan?.id]);
  },
);

test('the photo shows as uploading until the server accepts it', async () => {
  let accept!: (outcome: UploadOutcome) => void;
  jest.mocked(uploadScan).mockImplementation(() => new Promise((resolve) => (accept = resolve)));
  await render(<LoadingScreen />);
  // The upload starts once the photo is saved in the inbox, which takes as long as its copy.
  await waitFor(() => expect(uploadScan).toHaveBeenCalled());
  expect(screen.getByText('Uploading receipt')).toBeOnTheScreen();
  expect(screen.getByText('Sending your photo.')).toBeOnTheScreen();
  expect(screen.queryByRole('button', { name: 'Scan another' })).toBeNull();
  await act(() => {
    answer('queued');
    accept('sent');
  });
  expect(screen.getByText('Reading receipt')).toBeOnTheScreen();
});

test('Scan another, the only action while reading, leaves the receipt reading in the background', async () => {
  await render(<LoadingScreen />);
  const scanAnother = await screen.findByRole('button', { name: 'Scan another' });
  // Push needs no opt-in here: the first launch already asked for notifications.
  expect(screen.getAllByRole('button')).toEqual([scanAnother]);
  await userEvent.setup().press(scanAnother);
  expect(router.dismissTo).toHaveBeenCalledWith('/');
});

test('an unreadable photo is retaken in the same draft, and closing the camera keeps the original', async () => {
  uploadAnswers('unreadable');
  const user = userEvent.setup();
  await render(<LoadingScreen />);
  expect(await screen.findByText('Couldn’t read the receipt')).toBeOnTheScreen();
  const [draft] = listDrafts();
  expect(screen.getByLabelText('Receipt photo')).toHaveProp('source', {
    uri: draftPhotoUri(draft),
  });

  await user.press(screen.getByRole('button', { name: 'Retake photo' }));
  await user.press(screen.getByRole('button', { name: 'Close camera' }));
  expect(screen.getByText('Couldn’t read the receipt')).toBeOnTheScreen();
  expect(readDraft(draft.id)).toEqual(draft);

  const retaken = new File(Paths.document, 'retake.jpg');
  retaken.writeSync('second photo');
  mockRetake.uri = retaken.uri;
  uploadAnswers('queued');
  await user.press(screen.getByRole('button', { name: 'Retake photo' }));
  await user.press(screen.getByRole('button', { name: 'Take photo' }));
  expect(await screen.findByText('Reading receipt')).toBeOnTheScreen();

  const [current] = listDrafts();
  expect(current.id).toBe(draft.id);
  expect(current.scan?.id).not.toBe(draft.scan?.id);
  expect(new File(draftPhotoUri(current)).textSync()).toBe('second photo');
  expect(pendingScanDeletes()).toEqual([draft.scan?.id]);
  expect(uploadScan).toHaveBeenLastCalledWith(draft.id, 3);
});

test('a failed scan is tried again under a new scan ID', async () => {
  uploadAnswers('failed');
  await render(<LoadingScreen />);
  expect(await screen.findByText('Couldn’t finish scanning')).toBeOnTheScreen();
  expect(screen.getByText('Your photo is still saved. Try scanning it again.')).toBeOnTheScreen();
  const [draft] = listDrafts();
  uploadAnswers('queued');
  await userEvent.setup().press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Reading receipt')).toBeOnTheScreen();
  const [current] = listDrafts();
  expect(current.scan).toMatchObject({ capturedAt: draft.scan?.capturedAt, status: 'queued' });
  expect(current.scan?.id).not.toBe(draft.scan?.id);
  expect(pendingScanDeletes()).toEqual([draft.scan?.id]);
  expect(uploadScan).toHaveBeenCalledTimes(2);
});

// The backend answered the upload with a 413: no upload of this photo gets through.
test('a photo the backend will not take says so, never that the receipt could not be read', async () => {
  uploadAnswers('rejected');
  const user = userEvent.setup();
  await render(<LoadingScreen />);
  expect(await screen.findByText('Couldn’t use this photo')).toBeOnTheScreen();
  expect(
    screen.getByText('It’s too large or the wrong format. Take a new photo or choose another.'),
  ).toBeOnTheScreen();
  // Nothing was read, so nothing here is about how the receipt was framed.
  expect(screen.queryByText('Couldn’t read the receipt')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retake photo' })).toBeNull();
  // The same photo would only be refused again, so there is no Try again either.
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  const [draft] = listDrafts();
  expect(uploadScan).toHaveBeenCalledTimes(1);

  // Another photo, taken or picked in the camera, takes its place in the same receipt.
  await user.press(screen.getByRole('button', { name: 'Use another photo' }));
  await user.press(screen.getByRole('button', { name: 'Close camera' }));
  expect(screen.getByText('Couldn’t use this photo')).toBeOnTheScreen();
  expect(readDraft(draft.id)).toEqual(draft);

  const smaller = new File(Paths.document, 'smaller.jpg');
  smaller.writeSync('a photo the backend takes');
  mockRetake.uri = smaller.uri;
  uploadAnswers('queued');
  await user.press(screen.getByRole('button', { name: 'Use another photo' }));
  await user.press(screen.getByRole('button', { name: 'Take photo' }));
  expect(await screen.findByText('Reading receipt')).toBeOnTheScreen();
  const [current] = listDrafts();
  expect(current.id).toBe(draft.id);
  expect(current.scan).toMatchObject({ capturedAt: draft.scan?.capturedAt, status: 'queued' });
  expect(current.scan?.id).not.toBe(draft.scan?.id);
  expect(new File(draftPhotoUri(current)).textSync()).toBe('a photo the backend takes');
  expect(uploadScan).toHaveBeenCalledTimes(2);
});

test('a rejected photo opened again, from the inbox or a reminder, is not sent a second time', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const rejected = { ...draft, scan: { ...draft.scan!, status: 'rejected' as const } };
  saveDraft(rejected);
  open({ draftId: draft.id });
  await render(<LoadingScreen />);
  expect(screen.getByText('Couldn’t use this photo')).toBeOnTheScreen();
  expect(screen.getByRole('button', { name: 'Use another photo' })).toBeOnTheScreen();
  await act(async () => {});
  expect(uploadScan).not.toHaveBeenCalled();
  expect(syncScans).not.toHaveBeenCalled();
  expect(readDraft(draft.id)).toEqual(rejected);
});

test.each(['unreadable', 'failed', 'rejected'] as const)(
  'a %s scan can be left with Back, keeping the photo in the inbox',
  async (status) => {
    uploadAnswers(status);
    await render(<LoadingScreen />);
    await screen.findByRole('button', { name: 'Discard receipt' });
    const [draft] = listDrafts();
    await userEvent.setup().press(screen.getByRole('button', { name: 'Back' }));
    expect(router.back).toHaveBeenCalledTimes(1);
    expect(readDraft(draft.id)).toEqual(draft);
    expect(alert).not.toHaveBeenCalled();
  },
);

test('Back from a scan result opened with no history goes to the inbox', async () => {
  const canGoBack = jest.spyOn(router, 'canGoBack').mockReturnValue(false);
  uploadAnswers('failed');
  await render(<LoadingScreen />);
  await userEvent.setup().press(await screen.findByRole('button', { name: 'Back' }));
  expect(router.replace).toHaveBeenCalledWith('/inbox');
  canGoBack.mockRestore();
});

test.each(['unreadable', 'failed', 'rejected'] as const)(
  'a %s scan can be discarded after confirming, and the screen leaves without a notice',
  async (status) => {
    uploadAnswers(status);
    const user = userEvent.setup();
    await render(<LoadingScreen />);
    await user.press(await screen.findByRole('button', { name: 'Discard receipt' }));
    const [draft] = listDrafts();
    expect(alert).toHaveBeenCalledWith(
      'Discard this receipt?',
      'This removes the draft and its inbox photo from this device.',
      expect.any(Array),
    );
    expect(listDrafts()).toHaveLength(1);
    // Cancelling keeps everything.
    await act(() => {
      alert.mock.lastCall?.[2]?.find((b) => b.style === 'cancel')?.onPress?.();
    });
    expect(listDrafts()).toHaveLength(1);
    expect(router.back).not.toHaveBeenCalled();

    await user.press(screen.getByRole('button', { name: 'Discard receipt' }));
    await act(() => {
      alert.mock.lastCall?.[2]?.find((b) => b.style === 'destructive')?.onPress?.();
    });
    expect(listDrafts()).toEqual([]);
    expect(pendingScanDeletes()).toEqual([draft.scan?.id]);
    expect(dismissScanNotifications).toHaveBeenLastCalledWith([draft.scan?.id]);
    expect(router.back).toHaveBeenCalledTimes(1);
    // Discarded here, so the inbox is not told it went somewhere else.
    expect(router.replace).not.toHaveBeenCalled();
  },
);

test('the waiting screen offers no Back or Discard while the photo is being read', async () => {
  await render(<LoadingScreen />);
  await screen.findByText('Reading receipt');
  expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Discard receipt' })).toBeNull();
});

// The phone lays out the text under the title in some number of lines. iOS measures a wrapped
// text a pixel taller than its line heights, so two lines come to a fraction over two.
async function measureLines(text: ReturnType<typeof screen.getByText>, count: number) {
  const lines = Array.from({ length: count }, () => ({ height: 20.17, width: 300 }));
  await fireEvent(text, 'textLayout', { nativeEvent: { lines } });
}
// The height the text under the title is given, which the photo above it is centred with.
const roomFor = (text: ReturnType<typeof screen.getByText>) =>
  StyleSheet.flatten(text.parent?.props.style as StyleProp<ViewStyle>)?.height;

test('the photo keeps the same frame while reading and once the scan fails', async () => {
  await render(<LoadingScreen />);
  await screen.findByText('Reading receipt');
  const reading = screen.getByTestId('receipt-photo');
  const frame = (photo: typeof reading) =>
    StyleSheet.flatten(photo.parent?.props.style as StyleProp<ViewStyle>);
  expect(frame(reading)).toMatchObject({ width: 195, height: 260 });
  const readingText = screen.getByText('You can lock your phone or scan another.');
  await measureLines(readingText, 1);
  const readingRoom = roomFor(readingText);
  const lineHeight = StyleSheet.flatten(
    readingText.props.style as StyleProp<TextStyle>,
  )?.lineHeight;
  expect(readingRoom).toBe(2 * Number(lineHeight) * PixelRatio.getFontScale());
  await act(() => answer('failed'));
  expect(await screen.findByText('Couldn’t finish scanning')).toBeOnTheScreen();
  // The same photo element in the same frame, not a new one in another.
  const failed = screen.getByTestId('receipt-photo');
  expect(failed).toBe(reading);
  expect(frame(failed)).toMatchObject({ width: 195, height: 260 });
  // Two lines of text below it now, in the same room as the one line before.
  const failedText = screen.getByText('Your photo is still saved. Try scanning it again.');
  await measureLines(failedText, 2);
  expect(roomFor(failedText)).toBe(readingRoom);
});

// The phone's text size, as iOS reports a change of it in Settings.
function setFontScale(fontScale: number) {
  Dimensions.set({
    window: { ...Dimensions.get('window'), fontScale },
    screen: { ...Dimensions.get('screen'), fontScale },
  });
}
// The room under the text: the steps and Scan another while reading, or a result's two actions.
const footerRoom = (footer: ReturnType<typeof screen.getByTestId> | null | undefined) =>
  StyleSheet.flatten(footer?.props.style as StyleProp<ViewStyle>)?.minHeight;

test('the actions under the photo keep one room in every state, which grows with the text', async () => {
  const fontScale = PixelRatio.getFontScale();
  try {
    await render(<LoadingScreen />);
    await screen.findByText('Reading receipt');
    // Scan another, in the room kept for it under the steps.
    const reading = () =>
      footerRoom(screen.getByTestId('scan-another-receipt').parent?.parent?.parent);
    const large = reading();
    await act(() => setFontScale(1));
    const regular = reading();
    // The step labels grow with the text, so the room grows with them, or the photo would rise.
    expect(large).toBeGreaterThan(Number(regular));
    await act(() => answer('failed'));
    expect(await screen.findByText('Couldn’t finish scanning')).toBeOnTheScreen();
    const failed = () => footerRoom(screen.getByTestId('retry-receipt-scan').parent);
    expect(failed()).toBe(regular);
    await act(() => setFontScale(fontScale));
    expect(failed()).toBe(large);
  } finally {
    setFontScale(fontScale);
  }
});

// Every way a scan ends without a receipt is laid out alike: a Back button, a title, two
// lines of text, one action and Discard receipt, so only the words change under the photo.
test('a rejected photo’s screen is laid out like an unreadable and a failed one', async () => {
  uploadAnswers('unreadable');
  await render(<LoadingScreen />);
  await screen.findByText('Couldn’t read the receipt');
  const style = (element: ReturnType<typeof screen.getByText>) =>
    StyleSheet.flatten(element.props.style as StyleProp<TextStyle>);
  const detail = () =>
    screen.getByText(/^(Retake the photo|Your photo is still saved|It’s too large)/);
  const layout = () => ({
    buttons: screen.getAllByRole('button').length,
    title: style(screen.getByText(/^Couldn’t (read the receipt|finish scanning|use this photo)$/)),
    detail: style(detail()),
    detailRoom: roomFor(detail()),
    action: style(
      screen.getByRole('button', { name: /^(Retake photo|Try again|Use another photo)$/ }),
    ),
    discard: style(screen.getByRole('button', { name: 'Discard receipt' })),
  });
  // The unreadable and rejected texts take two lines, the failed one takes one.
  await measureLines(detail(), 2);
  const unreadable = layout();
  expect(unreadable.buttons).toBe(3);
  // Room for two lines at the phone's text size whatever the text, so the photo never moves.
  const lineHeight = Number(unreadable.detail?.lineHeight);
  expect(unreadable.detailRoom).toBe(2 * lineHeight * PixelRatio.getFontScale());
  await act(() => answer('failed'));
  expect(screen.getByText('Couldn’t finish scanning')).toBeOnTheScreen();
  await measureLines(detail(), 1);
  expect(layout()).toEqual(unreadable);
  await act(() => answer('rejected'));
  expect(screen.getByText('Couldn’t use this photo')).toBeOnTheScreen();
  await measureLines(detail(), 2);
  expect(layout()).toEqual(unreadable);
  // At a large text size a third line is not cut off: the photo moves up to make room.
  await measureLines(detail(), 3);
  expect(roomFor(detail())).toBe(3 * lineHeight * PixelRatio.getFontScale());
});

test.each([false, true])(
  'an offline photo waits in the inbox to upload once back online (fromLibrary=%s)',
  async (fromLibrary) => {
    open({ photoUri: samplePhoto().uri, fromLibrary });
    online(false);
    await render(<LoadingScreen />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/inbox'));
    expect(listDrafts()[0].scan?.status).toBe('uploading');
    expect(alert).toHaveBeenCalledWith(...offlineAlert);
    expect(uploadScan).not.toHaveBeenCalled();
  },
);

test.each(['error', 'busy'] as const)(
  'an upload answered %s leaves the photo in the inbox',
  async (outcome) => {
    uploadAnswers('queued', outcome);
    await render(<LoadingScreen />);
    await waitFor(() => expect(alert).toHaveBeenCalledWith(...failedUploadAlert));
    expect(router.replace).toHaveBeenCalledWith('/inbox');
    expect(listDrafts()).toHaveLength(1);
  },
);

test('a photo discarded during its upload returns to the inbox', async () => {
  jest.mocked(uploadScan).mockImplementation((id) => {
    removeDraft(id);
    return Promise.resolve('gone');
  });
  await render(<LoadingScreen />);
  await waitFor(() => expect(router.replace).toHaveBeenCalledTimes(1));
  const [id] = jest.mocked(uploadScan).mock.lastCall!;
  expect(router.replace).toHaveBeenCalledWith({ pathname: '/inbox', params: { staleScan: id } });
  expect(alert).not.toHaveBeenCalled();
});

test('a photo given a new scan by another screen during its upload is followed', async () => {
  jest.mocked(uploadScan).mockImplementation((id) => {
    const draft = readDraft(id)!;
    saveDraft({ ...draft, scan: { ...newDraftScan(draft.scan!.capturedAt), status: 'queued' } });
    return Promise.resolve('gone');
  });
  await render(<LoadingScreen />);
  expect(await screen.findByText('Reading receipt')).toBeOnTheScreen();
  expect(router.replace).not.toHaveBeenCalled();
});

test.each([
  [false, 'Couldn’t save the receipt to your inbox. Please retake the photo.'],
  [true, 'The photo is in your photo library. Select it again to scan.'],
])(
  'a photo that cannot be saved explains how to recover (fromLibrary=%s)',
  async (fromLibrary, error) => {
    open({ photoUri: new File(Paths.document, 'missing.jpg').uri, fromLibrary });
    await render(<LoadingScreen />);
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith({ pathname: '/', params: { error } }),
    );
    expect(listDrafts()).toEqual([]);
    expect(uploadScan).not.toHaveBeenCalled();
  },
);

test.each([true, false])(
  'verification builds keep a simulated offline photo off the network (enabled=%s)',
  async (enabled) => {
    mockExpoExtra.verifyOfflineImport = enabled;
    open({ photoUri: samplePhoto().uri, fromLibrary: true, verifyOfflineImport: true });
    await render(<LoadingScreen />);
    if (enabled) {
      await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/inbox'));
      expect(alert).toHaveBeenCalledWith(...offlineAlert);
      expect(listDrafts()[0].scan).toBeUndefined();
      expect(NetInfo.fetch).not.toHaveBeenCalled();
      expect(uploadScan).not.toHaveBeenCalled();
    } else {
      expect(await screen.findByText('Reading receipt')).toBeOnTheScreen();
      expect(NetInfo.fetch).toHaveBeenCalled();
    }
  },
);

test('a reminder for a saved photo uploads it and opens the same draft with the reminder', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri, { scan: false });
  open({ draftId: draft.id, reminder: 'tap-a' });
  uploadAnswers('ready');
  await render(<LoadingScreen />);
  await waitFor(() =>
    expect(router.replace).toHaveBeenCalledWith({
      pathname: '/receipt-details',
      params: { draftId: draft.id, reminder: 'tap-a' },
    }),
  );
  expect(uploadScan).toHaveBeenCalledWith(draft.id, 3);
  expect(setActiveReceiptDraft).toHaveBeenCalledWith(draft.id);
  expect(listDrafts()).toHaveLength(1);
});

test('a photo the server is reading is checked at once, without another upload', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  saveDraft({ ...draft, scan: { ...draft.scan!, status: 'processing' } });
  open({ draftId: draft.id });
  await render(<LoadingScreen />);
  expect(screen.getByText('Reading receipt')).toBeOnTheScreen();
  await waitFor(() => expect(syncScans).toHaveBeenCalledTimes(1));
  expect(uploadScan).not.toHaveBeenCalled();
});

test('opening a saved draft from the inbox while offline goes back to the inbox', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  open({ draftId: draft.id });
  online(false);
  await render(<LoadingScreen />);
  await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
  expect(router.replace).not.toHaveBeenCalled();
});

test('a tapped failed-scan push starts that scan again; an older one does not', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const failed = draft.scan!;
  saveDraft({ ...draft, scan: { ...failed, status: 'failed' } });
  open({ draftId: draft.id, retry: randomUUID() });
  const stale = await render(<LoadingScreen />);
  expect(await screen.findByText('Couldn’t finish scanning')).toBeOnTheScreen();
  expect(uploadScan).not.toHaveBeenCalled();
  await stale.unmount();

  open({ draftId: draft.id, retry: failed.id });
  await render(<LoadingScreen />);
  expect(await screen.findByText('Reading receipt')).toBeOnTheScreen();
  expect(readDraft(draft.id)?.scan?.id).not.toBe(failed.id);
  expect(pendingScanDeletes()).toEqual([failed.id]);
});

test('a tapped unreadable-scan push opens the camera for that draft', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  saveDraft({ ...draft, scan: { ...draft.scan!, status: 'unreadable' } });
  open({ draftId: draft.id, retake: true });
  await render(<LoadingScreen />);
  expect(screen.getByRole('button', { name: 'Take photo' })).toBeOnTheScreen();
  await userEvent.setup().press(screen.getByRole('button', { name: 'Close camera' }));
  expect(screen.getByText('Couldn’t read the receipt')).toBeOnTheScreen();
  expect(uploadScan).not.toHaveBeenCalled();
});

test('a saved receipt opens directly, and a missing one returns to the inbox', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  saveDraft({ ...draft, receipt });
  open({ draftId: draft.id });
  const first = await render(<LoadingScreen />);
  await waitFor(() =>
    expect(router.replace).toHaveBeenCalledWith({
      pathname: '/receipt-details',
      params: { draftId: draft.id },
    }),
  );
  await first.unmount();

  open({ draftId: randomUUID(), reminder: 'tap-b' });
  const second = await render(<LoadingScreen />);
  await waitFor(() =>
    expect(router.replace).toHaveBeenLastCalledWith({
      pathname: '/inbox',
      params: { missingReceipt: 'tap-b' },
    }),
  );
  await second.unmount();
  open({ draftId: randomUUID() });
  await render(<LoadingScreen />);
  await waitFor(() => expect(router.replace).toHaveBeenLastCalledWith('/inbox'));
  expect(uploadScan).not.toHaveBeenCalled();
});

test('opening the loading screen without a pending request never saves or uploads', async () => {
  jest.mocked(useLocalSearchParams).mockReturnValue({ photoUri: 'unused', draftId: 'x' });
  await render(<LoadingScreen />);
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/inbox'));
  expect(listDrafts()).toEqual([]);
  expect(uploadScan).not.toHaveBeenCalled();
});

test('a consumed request cannot be started again after remount', async () => {
  const first = await render(<LoadingScreen />);
  await screen.findByText('Reading receipt');
  await first.unmount();
  await render(<LoadingScreen />);
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/inbox'));
  expect(uploadScan).toHaveBeenCalledTimes(1);
  expect(listDrafts()).toHaveLength(1);
});

test('a retaken photo shows while it is copied into the draft, never the unreadable one', async () => {
  uploadAnswers('unreadable');
  const user = userEvent.setup();
  await render(<LoadingScreen />);
  await user.press(await screen.findByRole('button', { name: 'Retake photo' }));
  const [draft] = listDrafts();
  const retaken = new File(Paths.document, 'retake.jpg');
  retaken.writeSync('second photo');
  mockRetake.uri = retaken.uri;
  const copy = jest.spyOn(File.prototype, 'copy');
  let copied!: () => void;
  copy.mockImplementationOnce(function (this: File, destination: File) {
    return new Promise<void>((resolve) => {
      copied = () => {
        copy.mockRestore();
        void this.copy(destination).then(resolve);
      };
    });
  });
  uploadAnswers('queued');
  await user.press(screen.getByRole('button', { name: 'Take photo' }));
  expect(screen.getByText('Uploading receipt')).toBeOnTheScreen();
  expect(screen.getByTestId('receipt-photo')).toHaveProp('source', { uri: retaken.uri });

  await act(() => copied());
  expect(await screen.findByText('Reading receipt')).toBeOnTheScreen();
  const current = readDraft(draft.id)!;
  expect(current.photoName).not.toBe(draft.photoName);
  expect(screen.getByTestId('receipt-photo')).toHaveProp('source', {
    uri: draftPhotoUri(current),
  });
});

test('a receipt discarded while its retaken photo is copying returns to the inbox', async () => {
  uploadAnswers('unreadable');
  const user = userEvent.setup();
  await render(<LoadingScreen />);
  await user.press(await screen.findByRole('button', { name: 'Retake photo' }));
  const [draft] = listDrafts();
  const retaken = new File(Paths.document, 'retake.jpg');
  retaken.writeSync('second photo');
  mockRetake.uri = retaken.uri;
  jest.spyOn(File.prototype, 'copy').mockImplementationOnce(() => {
    removeDraft(draft.id);
    return Promise.resolve();
  });
  await user.press(screen.getByRole('button', { name: 'Take photo' }));
  await waitFor(() =>
    expect(router.replace).toHaveBeenCalledWith({
      pathname: '/inbox',
      params: { staleScan: draft.id },
    }),
  );
  expect(listDrafts()).toEqual([]);
  expect(uploadScan).toHaveBeenCalledTimes(1);
});

test('a retaken photo that cannot be saved keeps the original and says so', async () => {
  uploadAnswers('unreadable');
  const user = userEvent.setup();
  await render(<LoadingScreen />);
  await user.press(await screen.findByRole('button', { name: 'Retake photo' }));
  mockRetake.uri = new File(Paths.document, 'vanished.jpg').uri;
  const [draft] = listDrafts();
  await user.press(screen.getByRole('button', { name: 'Take photo' }));
  await waitFor(() =>
    expect(alert).toHaveBeenCalledWith('Couldn’t save the new photo', 'Please try again.'),
  );
  expect(screen.getByText('Couldn’t read the receipt')).toBeOnTheScreen();
  expect(listDrafts()).toEqual([draft]);
  expect(uploadScan).toHaveBeenCalledTimes(1);
});
