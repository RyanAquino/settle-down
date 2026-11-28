import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startFixtures, receipt, SCAN_TIMINGS } from '../fixtures.mjs';
import { receiptPng } from '../receipt-image.mjs';

const token = 'test-control-token';
const installation = '6f1c1c5e-2d1e-4b7a-9a43-0d1f5e9b8c21';
const otherInstallation = '0b6a3f0e-6c5d-4f0a-8e77-3c2a1b9d4e10';
const capturedAt = '2026-01-15T21:04:05.123+09:00';
const { queuedMs, processingMs, slowProcessingMs } = SCAN_TIMINGS;

async function scanFixtures(t, options = {}) {
  let time = 0;
  const server = await startFixtures({ port: 0, token, now: () => time, ...options });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const control = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const scanUrl = (id) => `${base}/api/v1/receipts/scans/${id}`;
  // null leaves out the header or form field.
  const owned = (owner) => (owner === null ? {} : { 'x-installation-id': owner });
  return {
    base,
    at: (ms) => {
      time = ms;
    },
    reset: async (preset) => {
      const response = await fetch(`${base}/__reset`, {
        method: 'POST',
        headers: control,
        body: JSON.stringify({ preset, phase: 'scan-test' }),
      });
      assert.equal(response.status, 200);
    },
    requests: async () => (await fetch(`${base}/__requests`, { headers: control })).json(),
    put: (id, { photo = receiptPng(), at = capturedAt, owner = installation } = {}) => {
      const body = new FormData();
      if (photo) body.append('file', new Blob([photo], { type: 'image/png' }), 'receipt.png');
      if (at !== null) body.append('captured_at', at);
      return fetch(scanUrl(id), { method: 'PUT', headers: owned(owner), body });
    },
    get: (id, owner = installation) => fetch(scanUrl(id), { headers: owned(owner) }),
    remove: (id, owner = installation) =>
      fetch(scanUrl(id), { method: 'DELETE', headers: owned(owner) }),
    pushToken: (method, body, owner = installation) =>
      fetch(`${base}/api/v1/receipts/push-token`, {
        method,
        headers: { ...owned(owner), 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
  };
}

async function answer(response, status) {
  assert.equal(response.status, status);
  return response.json();
}

async function empty(response) {
  assert.equal(response.status, 204);
  assert.equal(await response.text(), '');
}

// The state an app polling GET would see once processing has ended.
async function finished(fixtures, id, { owner = installation, after = queuedMs + processingMs }) {
  fixtures.at(after);
  return answer(await fixtures.get(id, owner), 200);
}

test('a scan is queued, then processing, then ready, and replays and deletes like the backend', async (t) => {
  const fixtures = await scanFixtures(t);
  const id = randomUUID();
  const queued = { scan_id: id, status: 'queued', captured_at: capturedAt, receipt: null };
  // The ID is canonicalized, and captured_at comes back exactly as sent.
  assert.deepEqual(await answer(await fixtures.put(id.toUpperCase()), 202), queued);
  assert.deepEqual(await answer(await fixtures.get(id), 200), queued);
  fixtures.at(queuedMs - 1);
  assert.equal((await answer(await fixtures.get(id), 200)).status, 'queued');
  fixtures.at(queuedMs);
  const processing = { ...queued, status: 'processing' };
  assert.deepEqual(await answer(await fixtures.get(id), 200), processing);
  // A replay with the same photo answers the current state and starts nothing new.
  assert.deepEqual(await answer(await fixtures.put(id), 200), processing);
  fixtures.at(queuedMs + processingMs - 1);
  assert.deepEqual(await answer(await fixtures.get(id), 200), processing);
  fixtures.at(queuedMs + processingMs);
  const ready = { ...queued, status: 'ready', receipt };
  assert.deepEqual(await answer(await fixtures.get(id), 200), ready);
  assert.deepEqual(
    await answer(await fixtures.put(id, { at: '2026-01-16T08:00:00Z' }), 200),
    ready,
  );
  await answer(await fixtures.put(id, { photo: Buffer.from('another photo') }), 409);

  await empty(await fixtures.remove(id));
  await answer(await fixtures.get(id), 410);
  await answer(await fixtures.put(id), 410);
  await empty(await fixtures.remove(id));
  // Deleting an ID the server never saw still leaves a tombstone.
  const unknown = randomUUID();
  await empty(await fixtures.remove(unknown));
  await answer(await fixtures.put(unknown), 410);

  const [uploaded] = await fixtures.requests();
  assert.equal(uploaded.path, `/api/v1/receipts/scans/${id.toUpperCase()}`);
  assert.equal(uploaded.installationId, installation);
  assert.equal(uploaded.capturedAt, capturedAt);
  assert.ok(uploaded.bytes > receiptPng().length);
});

test('scan routes validate the installation, scan ID, photo and capture time', async (t) => {
  const fixtures = await scanFixtures(t);
  const id = randomUUID();
  for (const owner of [null, 'not-a-uuid', `${installation}, ${otherInstallation}`]) {
    await answer(await fixtures.put(id, { owner }), 422);
    await answer(await fixtures.get(id, owner), 422);
    await answer(await fixtures.remove(id, owner), 422);
  }
  await answer(await fixtures.put('not-a-uuid'), 422);
  await answer(await fixtures.get('not-a-uuid'), 422);
  await answer(await fixtures.remove('not-a-uuid'), 422);
  await answer(await fixtures.put(id, { photo: null }), 422);
  for (const at of [null, '', 'yesterday', '2026-01-15T21:04:05', '2026-01-15 21:04+09:00'])
    await answer(await fixtures.put(id, { at }), 422);
  await answer(await fixtures.put(id, { at: '2026-13-45T21:04:05+09:00' }), 422);
  const json = await fetch(`${fixtures.base}/api/v1/receipts/scans/${id}`, {
    method: 'PUT',
    headers: { 'x-installation-id': installation, 'content-type': 'application/json' },
    body: JSON.stringify({ captured_at: capturedAt }),
  });
  await answer(json, 422);
  // None of those were accepted, and the routes have no trailing slash.
  await answer(await fixtures.get(id), 404);
  await answer(await fetch(`${fixtures.base}/api/v1/receipts/scans/${id}/`), 404);
  await answer(
    await fetch(`${fixtures.base}/api/v1/receipts/scans/${id}`, { method: 'POST' }),
    404,
  );
  for (const at of ['2026-01-15T12:04:05Z', '2026-01-15T07:04-05:00'])
    assert.equal((await answer(await fixtures.put(randomUUID(), { at }), 202)).captured_at, at);
});

test('scans belong to the installation that uploaded them and reset forgets them', async (t) => {
  const fixtures = await scanFixtures(t);
  const id = randomUUID();
  await answer(await fixtures.put(id), 202);
  await answer(await fixtures.get(id, otherInstallation), 404);
  await empty(await fixtures.remove(id, otherInstallation));
  assert.equal((await answer(await fixtures.get(id), 200)).status, 'queued');
  // The other installation's tombstone is its own.
  await answer(await fixtures.put(id, { owner: otherInstallation }), 410);
  const kept = randomUUID();
  await answer(await fixtures.put(kept), 202);
  await answer(
    await fixtures.put(kept, { owner: otherInstallation, photo: Buffer.from('another photo') }),
    202,
  );

  await fixtures.reset('success');
  await answer(await fixtures.get(id), 404);
  await answer(await fixtures.put(id, { owner: otherInstallation }), 202);
  const [checked, uploaded] = await fixtures.requests();
  const path = `/api/v1/receipts/scans/${id}`;
  const recorded = { phase: 'scan-test', preset: 'success', path, query: '' };
  assert.deepEqual(checked, { ...recorded, method: 'GET', bytes: 0, installationId: installation });
  assert.deepEqual(uploaded, {
    ...recorded,
    method: 'PUT',
    bytes: uploaded.bytes,
    installationId: otherInstallation,
    capturedAt,
  });
});

test('each preset ends the scan the way its receipt-items fixture reads the photo', async (t) => {
  const fixtures = await scanFixtures(t);
  const outcome = async (preset, scans = 1) => {
    await fixtures.reset(preset);
    fixtures.at(0);
    const results = [];
    for (let index = 0; index < scans; index++) {
      const id = randomUUID();
      await answer(await fixtures.put(id), 202);
      results.push(await finished(fixtures, id, {}));
      fixtures.at(0);
    }
    return results.map(({ status, receipt: scanned }) => ({ status, receipt: scanned }));
  };

  assert.deepEqual(await outcome('success', 2), [
    { status: 'ready', receipt },
    { status: 'ready', receipt },
  ]);
  const [missing] = await outcome('missing-discount');
  assert.equal(missing.status, 'ready');
  assert.equal(Object.hasOwn(missing.receipt.receipt_items[0], 'discount'), false);
  assert.deepEqual(missing.receipt.receipt_items[1], receipt.receipt_items[1]);

  const [sugi] = await outcome('receipt-adjustments');
  assert.equal(sugi.status, 'ready');
  assert.equal(sugi.receipt.reconciliation.status, 'reconciled');
  assert.equal(sugi.receipt.total_amount, 5809);
  assert.equal(sugi.receipt.receipt_image_url, receipt.receipt_image_url);
  const [review] = await outcome('receipt-review');
  assert.equal(review.status, 'needs_review');
  assert.equal(review.receipt.reconciliation.status, 'needs_review');
  assert.equal(review.receipt.adjustments[1].status, 'unresolved');
  assert.deepEqual(new Set(review.receipt.receipt_items.map(({ cost }) => cost)), new Set([0]));

  const mismatches = await outcome('scan-mismatch', 2);
  assert.deepEqual(mismatches[0], mismatches[1]);
  const [mismatch] = mismatches;
  assert.equal(mismatch.status, 'needs_review');
  assert.deepEqual(mismatch.receipt.reconciliation, { status: 'mismatch', difference: 110 });
  assert.equal(mismatch.receipt.total_amount, 410);
  assert.deepEqual(
    mismatch.receipt.receipt_items.map(({ cost, discount, list_price }) => [
      cost,
      discount,
      list_price,
    ]),
    [
      [0, 0, 100],
      [0, 0, 230],
    ],
  );
  assert.deepEqual(
    mismatch.receipt.adjustments.map(({ amount, item_orders, status, allocations }) => [
      amount,
      item_orders,
      status,
      allocations,
    ]),
    [[30, [2], 'assumed', []]],
  );
  assert.deepEqual(await outcome('scan-mismatch-once', 3), [
    mismatch,
    { status: 'ready', receipt },
    { status: 'ready', receipt },
  ]);

  for (const status of ['unreadable', 'failed']) {
    assert.deepEqual(await outcome(`scan-${status}`, 2), [
      { status, receipt: null },
      { status, receipt: null },
    ]);
    assert.deepEqual(await outcome(`scan-${status}-once`, 3), [
      { status, receipt: null },
      { status: 'ready', receipt },
      { status: 'ready', receipt },
    ]);
  }
});

test('once presets count the accepted scans of each installation', async (t) => {
  const fixtures = await scanFixtures(t);
  await fixtures.reset('scan-unreadable-once');
  const first = randomUUID();
  await answer(await fixtures.put(first), 202);
  // Replays, refusals and other installations do not use up the first scan.
  await answer(await fixtures.put(first), 200);
  await answer(await fixtures.put(randomUUID(), { at: 'yesterday' }), 422);
  const other = randomUUID();
  await answer(await fixtures.put(other, { owner: otherInstallation }), 202);
  const retake = randomUUID();
  await answer(await fixtures.put(retake), 202);
  assert.equal((await finished(fixtures, first, {})).status, 'unreadable');
  assert.equal(
    (await finished(fixtures, other, { owner: otherInstallation })).status,
    'unreadable',
  );
  assert.equal((await finished(fixtures, retake, {})).status, 'ready');
});

test('an expired scan answers 404 and a later upload is a new scan', async (t) => {
  const fixtures = await scanFixtures(t);
  await fixtures.reset('scan-expired-once');
  const id = randomUUID();
  await answer(await fixtures.put(id), 202);
  fixtures.at(queuedMs);
  assert.equal((await answer(await fixtures.get(id), 200)).status, 'processing');
  fixtures.at(queuedMs + processingMs);
  await answer(await fixtures.get(id), 404);
  await answer(await fixtures.get(id), 404);
  // Unlike a deleted scan, an expired one leaves no tombstone.
  const replay = await answer(await fixtures.put(id), 202);
  assert.equal(replay.status, 'queued');
  assert.deepEqual(await finished(fixtures, id, { after: 2 * (queuedMs + processingMs) }), {
    scan_id: id,
    status: 'ready',
    captured_at: capturedAt,
    receipt,
  });
});

test('scan-slow keeps reading long enough to leave the waiting screen', async (t) => {
  const fixtures = await scanFixtures(t);
  await fixtures.reset('scan-slow');
  const id = randomUUID();
  await answer(await fixtures.put(id), 202);
  fixtures.at(queuedMs + processingMs);
  assert.equal((await answer(await fixtures.get(id), 200)).status, 'processing');
  fixtures.at(queuedMs + slowProcessingMs - 1);
  assert.equal((await answer(await fixtures.get(id), 200)).status, 'processing');
  assert.equal(
    (await finished(fixtures, id, { after: queuedMs + slowProcessingMs })).status,
    'ready',
  );
});

// When the app polls a scan, in ms after its 202: utils/scan-sync.ts waits 2 s,
// then 1.5 times longer each time, up to 10 s.
function* appPolls() {
  let at = 0;
  for (let wait = 2000; ; wait = Math.min(wait * 1.5, 10_000)) yield (at += wait);
}

// When the app's poll first sees the scan's outcome, which is when the waiting
// screen gives way to the result.
async function outcomeSeenAt(fixtures, preset) {
  await fixtures.reset(preset);
  fixtures.at(0);
  const id = randomUUID();
  await answer(await fixtures.put(id), 202);
  for (const at of appPolls()) {
    fixtures.at(at);
    const { status } = await answer(await fixtures.get(id), 200);
    if (!['queued', 'processing'].includes(status)) return at;
  }
}

test('the waiting screen lasts about 5 s, and about 16 s under scan-slow', async (t) => {
  // The README and get_context state both windows. A Maestro tap into the waiting
  // screen can take about 7 s while it waits for the animation, so flows that check
  // that screen need scan-slow, and its result still fits a 30 s extendedWaitUntil.
  const fixtures = await scanFixtures(t);
  assert.equal(await outcomeSeenAt(fixtures, 'success'), 5000);
  assert.equal(await outcomeSeenAt(fixtures, 'scan-slow'), 16_250);
});

test('upload-error refuses new scans with Retry-After and accepts nothing', async (t) => {
  const fixtures = await scanFixtures(t);
  await fixtures.reset('upload-error');
  const id = randomUUID();
  const refused = await fixtures.put(id);
  assert.equal(refused.headers.get('retry-after'), '30');
  await answer(refused, 503);
  await answer(await fixtures.get(id), 404);
});

test('receipt-items answers the new presets the way an older bundle reads them', async (t) => {
  const fixtures = await scanFixtures(t);
  const upload = () => {
    const body = new FormData();
    body.append('file', new Blob([receiptPng()], { type: 'image/png' }), 'receipt.png');
    return fetch(`${fixtures.base}/api/v1/receipts/receipt-items/`, { method: 'POST', body });
  };
  for (const [preset, statuses] of [
    ['scan-unreadable', [500, 500]],
    ['scan-failed', [500, 500]],
    ['scan-unreadable-once', [500, 200]],
    ['scan-failed-once', [500, 200]],
    ['scan-expired-once', [200, 200]],
    ['scan-slow', [200, 200]],
  ]) {
    await fixtures.reset(preset);
    for (const status of statuses) {
      const response = await upload();
      assert.equal(response.status, status, preset);
      const body = await response.json();
      if (status === 200) assert.deepEqual(body, receipt);
    }
  }
});

test('push tokens are validated against the backend pattern per installation', async (t) => {
  const fixtures = await scanFixtures(t);
  for (const expo_push_token of [
    'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
    'ExpoPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
    `ExponentPushToken[${'x'.repeat(255 - 'ExponentPushToken[]'.length)}]`,
  ])
    await empty(await fixtures.pushToken('PUT', { expo_push_token }));
  for (const body of [
    {},
    { expo_push_token: null },
    { expo_push_token: 'ExponentPushToken[]' },
    { expo_push_token: 'ExponentPushToken[a b]' },
    { expo_push_token: 'ExponentPushToken[a]b]' },
    { expo_push_token: 'fcm-token' },
    { expo_push_token: ' ExponentPushToken[abc]' },
    { expo_push_token: `ExponentPushToken[${'x'.repeat(256 - 'ExponentPushToken[]'.length)}]` },
  ])
    await answer(await fixtures.pushToken('PUT', body), 422);
  await answer(await fixtures.pushToken('PUT', { expo_push_token: 'ExpoPushToken[a]' }, 'x'), 422);
  const invalidJson = await fetch(`${fixtures.base}/api/v1/receipts/push-token`, {
    method: 'PUT',
    headers: { 'x-installation-id': installation },
    body: 'not json',
  });
  await answer(invalidJson, 400);
  await empty(await fixtures.pushToken('DELETE'));
  await empty(await fixtures.pushToken('DELETE'));
  await answer(await fixtures.pushToken('DELETE', undefined, null), 422);
  const [registered] = await fixtures.requests();
  assert.deepEqual(registered.body, {
    expo_push_token: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
  });
  assert.equal(registered.installationId, installation);
});

test('scan timings default to the wall clock', async (t) => {
  const fixtures = await scanFixtures(t, {
    now: undefined,
    scanTimings: { queuedMs: 5, processingMs: 5, slowProcessingMs: 5 },
  });
  const id = randomUUID();
  assert.equal((await answer(await fixtures.put(id), 202)).status, 'queued');
  await delay(50);
  assert.equal((await answer(await fixtures.get(id), 200)).status, 'ready');
});
