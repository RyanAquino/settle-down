import { act, render, screen, userEvent, waitFor } from '@testing-library/react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import NetInfo from '@react-native-community/netinfo';
import { Alert } from 'react-native';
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
import {
  getReminderPermissionSnapshot,
  receiptLeftForLater,
  setActiveReceiptDraft,
  setScanWaitingScreen,
  subscribeReminderPermission,
} from '@/utils/receipt-reminder-lifecycle';
import { pendingScanDeletes } from '@/utils/scan-deletes';
import { dismissScanNotifications, pushAvailable } from '@/utils/scan-notifications';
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
  setScanWaitingScreen: jest.fn(() => jest.fn()),
  receiptLeftForLater: jest.fn().mockResolvedValue(undefined),
  subscribeReminderPermission: jest.fn(() => jest.fn()),
  getReminderPermissionSnapshot: jest.fn(),
}));
jest.mock('@/utils/scan-notifications', () => ({
  dismissScanNotifications: jest.fn(),
  pushAvailable: jest.fn(),
}));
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
  router: { back: jest.fn(), canGoBack: () => true, replace: jest.fn(), dismissTo: jest.fn() },
}));
const mockNavigation = { dispatch: jest.fn(), getState: () => ({ key: 'stack' }) };
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { fetch: jest.fn(), addEventListener: jest.fn() },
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
  jest.mocked(pushAvailable).mockReturnValue(false);
  jest.mocked(getReminderPermissionSnapshot).mockReturnValue('undetermined');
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
  expect(screen.getByText('You can lock your phone or scan another')).toBeOnTheScreen();
  const [draft] = listDrafts();
  expect(uploadScan).toHaveBeenCalledWith(draft.id, 3);
  expect(setActiveReceiptDraft).toHaveBeenCalledWith(draft.id);
  expect(setScanWaitingScreen).toHaveBeenCalledWith(draft.id);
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
  expect(await screen.findByText('Uploading receipt')).toBeOnTheScreen();
  expect(screen.getByText('Sending your photo')).toBeOnTheScreen();
  expect(screen.queryByRole('button', { name: 'Scan another' })).toBeNull();
  await act(() => {
    answer('queued');
    accept('sent');
  });
  expect(screen.getByText('Reading receipt')).toBeOnTheScreen();
});

test('Scan another leaves the receipt reading in the background', async () => {
  await render(<LoadingScreen />);
  await userEvent.setup().press(await screen.findByRole('button', { name: 'Scan another' }));
  expect(router.dismissTo).toHaveBeenCalledWith('/');
});

test.each([
  [true, 'undetermined', true],
  [true, 'enabled', false],
  [true, 'denied', false],
  [false, 'undetermined', false],
] as const)(
  'Notify me shows where push can arrive (%s) while permission is %s: %s',
  async (available, permission, shown) => {
    jest.mocked(pushAvailable).mockReturnValue(available);
    jest.mocked(getReminderPermissionSnapshot).mockReturnValue(permission);
    await render(<LoadingScreen />);
    await screen.findByRole('button', { name: 'Scan another' });
    const notify = screen.queryByRole('button', { name: 'Notify me when it’s ready' });
    expect(notify !== null).toBe(shown);
  },
);

test('Notify me asks for permission and confirms once it is granted', async () => {
  jest.mocked(pushAvailable).mockReturnValue(true);
  await render(<LoadingScreen />);
  const notify = await screen.findByRole('button', { name: 'Notify me when it’s ready' });
  await userEvent.setup().press(notify);
  expect(receiptLeftForLater).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Notify me when it’s ready' })).toBeNull();
  jest.mocked(getReminderPermissionSnapshot).mockReturnValue('enabled');
  await act(() => jest.mocked(subscribeReminderPermission).mock.lastCall?.[0]());
  expect(screen.getByText('We’ll notify you when it’s ready.')).toBeOnTheScreen();
});

test('an unreadable photo is retaken in the same draft, and closing the camera keeps the original', async () => {
  uploadAnswers('unreadable');
  const user = userEvent.setup();
  await render(<LoadingScreen />);
  expect(await screen.findByText('Couldn’t read the receipt')).toBeOnTheScreen();
  const [draft] = listDrafts();
  expect(screen.getByLabelText('Original receipt photo')).toHaveProp('source', {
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

test.each([false, true])(
  'an offline photo waits in the inbox to upload once back online (fromLibrary=%s)',
  async (fromLibrary) => {
    open({ photoUri: samplePhoto().uri, fromLibrary });
    online(false);
    await render(<LoadingScreen />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/inbox'));
    expect(listDrafts()[0].scan?.status).toBe('uploading');
    expect(receiptLeftForLater).toHaveBeenCalledTimes(1);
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
  const [id] = jest.mocked(uploadScan).mock.lastCall!;
  await waitFor(() =>
    expect(router.replace).toHaveBeenCalledWith({ pathname: '/inbox', params: { staleScan: id } }),
  );
  expect(router.replace).toHaveBeenCalledTimes(1);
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
    expect(receiptLeftForLater).not.toHaveBeenCalled();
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
