import { randomUUID } from 'node:crypto';
import { uuid } from 'expo';
import { receiptSchema } from '@/utils/receipt';
import { recalculateReceipt } from '@/utils/receipt-recalculation';
import { setupInboxFiles } from './support/inbox-files';
import { reconciledAllocation, reviewScan } from './support/sugi-receipt';

jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);

const receipt = receiptSchema.parse(reviewScan);
const recalculate = () =>
  recalculateReceipt('https://test.invalid', receipt, receipt.adjustments ?? []);

setupInboxFiles();
beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(uuid, 'v4').mockImplementation(randomUUID);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('the backend’s recalculation comes back as the allocation to apply', async () => {
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(JSON.stringify(reconciledAllocation)));
  const result = await recalculate();
  expect(result).toMatchObject({ allocation: { reconciliation: { status: 'reconciled' } } });
  expect(fetch.mock.calls[0][0]).toBe('https://test.invalid/api/v1/receipts/allocations/');
  expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST' });
});

test.each([
  ['its own reason', { detail: '’1品割引’ is larger than what its items still cost.' }],
  ['no reason it can show', { detail: [{ msg: 'Field required' }] }],
])('a correction the backend refuses with %s says why it cannot be applied', async (_, body) => {
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 422 }));
  expect(await recalculate()).toEqual({
    error:
      typeof body.detail === 'string'
        ? body.detail
        : 'These discounts can’t be applied to the items chosen.',
  });
});

test('an answer that is not a recalculation asks to try again', async () => {
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('<h1>Server Error (500)</h1>', { status: 500 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ items: [] })));
  const again = { error: 'Couldn’t recalculate the receipt. Please try again.' };
  expect(await recalculate()).toEqual(again);
  expect(await recalculate()).toEqual(again);
});

// fetch resolves when the headers arrive, so each of these would otherwise be waited on for good.
test.each([
  ['never answers', () => new Promise<Response>(() => {})],
  [
    'stalls after its headers',
    () =>
      Promise.resolve({
        status: 200,
        ok: true,
        headers: new Headers(),
        json: () => new Promise(() => {}),
      } as Response),
  ],
])('a recalculation that %s is given up on after 15 seconds', async (_, answer) => {
  jest.spyOn(globalThis, 'fetch').mockImplementation(answer);
  let result: unknown = 'waiting';
  void recalculate().then((value) => (result = value));
  await jest.advanceTimersByTimeAsync(14_999);
  expect(result).toBe('waiting');
  await jest.advanceTimersByTimeAsync(1);
  expect(result).toEqual({
    error: 'Couldn’t reach the server. Check your connection and try again.',
  });
});
