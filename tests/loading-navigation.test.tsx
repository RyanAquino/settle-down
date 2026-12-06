import {
  act,
  renderRouter,
  screen,
  waitFor,
  type RenderRouterResult,
} from 'expo-router/testing-library';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { userEvent } from '@testing-library/react-native';
import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import NetInfo from '@react-native-community/netinfo';
import { Alert, Text } from 'react-native';
import {
  createPhotoDraft,
  listDrafts,
  readDraft,
  removeDraft,
  saveDraft,
} from '@/utils/receipt-inbox';
import { receiptSchema } from '@/utils/receipt';
import { setActiveReceiptDraft } from '@/utils/receipt-reminder-lifecycle';
import { prepareScan } from '@/utils/scan-request';
import { uploadScan, type UploadOutcome } from '@/utils/scan-sync';
import LoadingScreen from '../app/loading';
import { samplePhoto, setupInboxFiles } from './support/inbox-files';

// The waiting screen under the real router: what it does to the history when
// something happens while another screen is on top of it.

jest.mock('expo-constants', () => ({
  get expoConfig() {
    return { extra: {} };
  },
}));
jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);
jest.mock('@/utils/receipt-reminder-lifecycle', () => ({
  setActiveReceiptDraft: jest.fn(() => jest.fn()),
}));
jest.mock('@/utils/scan-notifications', () => ({ dismissScanNotifications: jest.fn() }));
jest.mock('@/utils/scan-sync', () => ({
  ...jest.requireActual<typeof import('@/utils/scan-sync')>('@/utils/scan-sync'),
  uploadScan: jest.fn(),
  syncScans: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { fetch: jest.fn(), addEventListener: jest.fn() },
}));
jest.mock('../app/camera', () => {
  const { Text } = jest.requireActual<typeof import('react-native')>('react-native');
  return { __esModule: true, default: () => <Text>Camera</Text> };
});

const receipt = {
  receipt_items: [
    { english_name: 'Tea', japanese_name: 'お茶', item_order: 1, cost: 100, quantity: 1 },
  ],
  en_shop_name: 'Shop',
  jp_shop_name: '店',
  tax_percentage: 0,
  total_amount: 100,
  receipt_date: '2026-11-16T00:00:00Z',
};

function Details() {
  const { draftId } = useLocalSearchParams();
  return <Text>Details {String(draftId)}</Text>;
}
function Inbox() {
  const { staleScan } = useLocalSearchParams();
  return <Text>Inbox{staleScan ? ` ${String(staleScan)}` : ''}</Text>;
}
const routes = {
  _layout: () => <Stack screenOptions={{ headerShown: false }} />,
  index: () => <Text>Home</Text>,
  loading: LoadingScreen,
  inbox: Inbox,
  'receipt-details': Details,
};

let view: RenderRouterResult;
const start = async () => {
  view = await renderRouter(routes, { initialUrl: '/' });
};

// The root stack's screens, bottom first.
function history() {
  type State = { routes: { name: string; state?: State }[] };
  let state = view.getRouterState() as State;
  while (state.routes.length === 1 && state.routes[0].state) state = state.routes[0].state;
  return state.routes.map((route) => route.name);
}

let alert: jest.SpiedFunction<typeof Alert.alert>;
setupInboxFiles();
beforeEach(() => {
  jest.spyOn(uuid, 'v4').mockImplementation(randomUUID);
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  jest
    .mocked(NetInfo.fetch)
    .mockResolvedValue({ isConnected: true } as Awaited<ReturnType<typeof NetInfo.fetch>>);
  jest.mocked(uploadScan).mockResolvedValue('sent');
});
afterEach(() => {
  jest.restoreAllMocks();
});

// A notification tap opens another receipt over the waiting screen.
const openOtherReceipt = () =>
  act(() => router.navigate({ pathname: '/receipt-details', params: { draftId: 'other' } }));

async function waitOnNewPhoto() {
  await start();
  await act(() => router.push(prepareScan({ photoUri: samplePhoto().uri })));
  await waitFor(() => expect(uploadScan).toHaveBeenCalled());
  return listDrafts()[0];
}

test('a receipt discarded while another screen covers its waiting screen takes that screen out of the history', async () => {
  const draft = await waitOnNewPhoto();
  expect(screen.getByText('Uploading receipt')).toBeOnTheScreen();
  // A reminder tap opens the inbox over the waiting screen, and the receipt is discarded there.
  await act(() => router.navigate('/inbox'));
  await act(() => removeDraft(draft.id));
  expect(history()).toEqual(['index', 'inbox']);
  await act(() => router.back());
  expect(screen.getByText('Home')).toBeOnTheScreen();
  expect(alert).not.toHaveBeenCalled();
});

test('a receipt discarded from its waiting screen’s alert, after a tap opened another receipt over it, leaves that receipt on screen', async () => {
  const draft = await waitOnNewPhoto();
  await act(() => saveDraft({ ...draft, scan: { ...draft.scan!, status: 'failed' } }));
  await userEvent.setup().press(screen.getByRole('button', { name: 'Discard receipt' }));
  const [, , buttons] = alert.mock.calls[0];
  // The alert is still up when a notification tap opens another receipt.
  await openOtherReceipt();
  expect(history()).toEqual(['index', 'loading', 'receipt-details']);
  await act(() => {
    buttons?.find((button) => button.style === 'destructive')?.onPress?.();
  });
  expect(readDraft(draft.id)).toBeNull();
  // Only the discarded receipt's waiting screen leaves the history.
  expect(history()).toEqual(['index', 'receipt-details']);
  expect(screen.getByText('Details other')).toBeOnTheScreen();
  expect(alert).toHaveBeenCalledTimes(1);
});

test('a receipt that disappears while its waiting screen is open returns to the inbox and says why', async () => {
  const draft = await waitOnNewPhoto();
  await act(() => removeDraft(draft.id));
  expect(history()).toEqual(['index', 'inbox']);
  expect(screen.getByText(`Inbox ${draft.id}`)).toBeOnTheScreen();
});

test('a saved receipt discarded during its upload leaves the waiting screen', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  let finish!: () => void;
  jest.mocked(uploadScan).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => {
          removeDraft(draft.id);
          resolve('gone');
        };
      }),
  );
  await start();
  await act(() => router.push('/inbox'));
  await act(() => router.push(prepareScan({ draftId: draft.id })));
  await waitFor(() => expect(uploadScan).toHaveBeenCalled());
  await act(() => router.navigate({ pathname: '/receipt-details', params: { draftId: 'other' } }));
  await act(() => finish());
  expect(history()).toEqual(['index', 'inbox', 'receipt-details']);
  expect(screen.getByText('Details other')).toBeOnTheScreen();
});

// Uploads take up to three attempts, so a notification tap can open another receipt meanwhile.
function holdUpload() {
  let finish!: (outcome: UploadOutcome) => void;
  jest
    .mocked(uploadScan)
    .mockImplementation(() => new Promise<UploadOutcome>((resolve) => (finish = resolve)));
  return (outcome: UploadOutcome) => act(() => finish(outcome));
}

test.each(['error', 'busy'] as const)(
  'a new photo whose upload ends %s under another receipt leaves for the inbox once its screen is back',
  async (outcome) => {
    const finish = holdUpload();
    await waitOnNewPhoto();
    await openOtherReceipt();
    await finish(outcome);
    expect(history()).toEqual(['index', 'loading', 'receipt-details']);
    expect(screen.getByText('Details other')).toBeOnTheScreen();
    expect(alert).not.toHaveBeenCalled();

    await act(() => router.back());
    await waitFor(() => expect(history()).toEqual(['index', 'inbox']));
    expect(alert).toHaveBeenCalledWith(
      'Couldn’t upload receipt',
      'Your receipt is saved in your inbox and will be scanned automatically.',
    );
  },
);

test('a saved photo whose upload fails under another receipt goes back to the inbox once its screen is back', async () => {
  const finish = holdUpload();
  const draft = await createPhotoDraft(samplePhoto().uri);
  await start();
  await act(() => router.push('/inbox'));
  await act(() => router.push(prepareScan({ draftId: draft.id })));
  await waitFor(() => expect(uploadScan).toHaveBeenCalled());
  await openOtherReceipt();
  await finish('error');
  expect(history()).toEqual(['index', 'inbox', 'loading', 'receipt-details']);

  await act(() => router.back());
  await waitFor(() => expect(history()).toEqual(['index', 'inbox']));
  expect(alert).toHaveBeenCalledWith(
    'Couldn’t upload receipt',
    'Your receipt is saved in your inbox and will be scanned automatically.',
  );
});

test('a result that arrives under another receipt opens once its waiting screen is back', async () => {
  const offScreen = jest.fn();
  jest.mocked(setActiveReceiptDraft).mockReturnValueOnce(offScreen);
  const draft = await waitOnNewPhoto();
  await act(() => saveDraft({ ...draft, scan: { ...draft.scan!, status: 'queued' } }));
  expect(screen.getByText('Reading receipt')).toBeOnTheScreen();
  expect(setActiveReceiptDraft).toHaveBeenCalledWith(draft.id);
  // A tap on another receipt's push opens it, and this receipt's push may show again.
  await openOtherReceipt();
  expect(offScreen).toHaveBeenCalledTimes(1);

  await act(() => saveDraft({ ...readDraft(draft.id)!, receipt: receiptSchema.parse(receipt) }));
  expect(history()).toEqual(['index', 'loading', 'receipt-details']);
  expect(screen.getByText('Details other')).toBeOnTheScreen();

  await act(() => router.back());
  await waitFor(() => expect(screen.getByText(`Details ${draft.id}`)).toBeOnTheScreen());
  expect(history()).toEqual(['index', 'receipt-details']);
});

test('a result opened from another screen while its waiting screen was covered takes that screen out of the history', async () => {
  const draft = await waitOnNewPhoto();
  await act(() => saveDraft({ ...draft, scan: { ...draft.scan!, status: 'queued' } }));
  await openOtherReceipt();
  await act(() => saveDraft({ ...readDraft(draft.id)!, receipt: receiptSchema.parse(receipt) }));
  expect(history()).toEqual(['index', 'loading', 'receipt-details']);
  // A tap on its own push, or the inbox, opens the result over the other receipt.
  await act(() => router.push({ pathname: '/receipt-details', params: { draftId: draft.id } }));
  expect(history()).toEqual(['index', 'receipt-details', 'receipt-details']);
  expect(screen.getByText(`Details ${draft.id}`)).toBeOnTheScreen();

  // Back never shows that result a second time.
  await act(() => router.back());
  expect(screen.getByText('Details other')).toBeOnTheScreen();
  await act(() => router.back());
  expect(screen.getByText('Home')).toBeOnTheScreen();
});

test('a photo that went up while another screen covered its failed upload stays to be read', async () => {
  const finish = holdUpload();
  const draft = await waitOnNewPhoto();
  await openOtherReceipt();
  await finish('error');
  // The sync loop tries again by itself and the server accepts the photo.
  await act(() => saveDraft({ ...draft, scan: { ...draft.scan!, status: 'queued' } }));
  await act(() => router.back());
  expect(screen.getByText('Reading receipt')).toBeOnTheScreen();
  expect(history()).toEqual(['index', 'loading']);
  expect(alert).not.toHaveBeenCalled();
});
