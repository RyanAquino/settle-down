import {
  act,
  renderRouter,
  screen,
  waitFor,
  type RenderRouterResult,
} from 'expo-router/testing-library';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import NetInfo from '@react-native-community/netinfo';
import { Alert, Text } from 'react-native';
import { createPhotoDraft, listDrafts, removeDraft } from '@/utils/receipt-inbox';
import { getReminderPermissionSnapshot } from '@/utils/receipt-reminder-lifecycle';
import { pushAvailable } from '@/utils/scan-notifications';
import { prepareScan } from '@/utils/scan-request';
import { uploadScan } from '@/utils/scan-sync';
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
  setScanWaitingScreen: jest.fn(() => jest.fn()),
  receiptLeftForLater: jest.fn().mockResolvedValue(undefined),
  subscribeReminderPermission: jest.fn(() => jest.fn()),
  getReminderPermissionSnapshot: jest.fn(),
}));
jest.mock('@/utils/scan-notifications', () => ({
  dismissScanNotifications: jest.fn(),
  pushAvailable: jest.fn(),
}));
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
  jest.mocked(pushAvailable).mockReturnValue(false);
  jest.mocked(getReminderPermissionSnapshot).mockReturnValue('undetermined');
  jest
    .mocked(NetInfo.fetch)
    .mockResolvedValue({ isConnected: true } as Awaited<ReturnType<typeof NetInfo.fetch>>);
  jest.mocked(uploadScan).mockResolvedValue('sent');
});
afterEach(() => {
  jest.restoreAllMocks();
});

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
