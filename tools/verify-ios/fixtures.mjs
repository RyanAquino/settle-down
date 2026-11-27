import { FIXTURE_ORIGIN } from './fixture-control.mjs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { appendFile, readFile } from 'node:fs/promises';
import { PRESETS } from './policy.mjs';

export const receipt = {
  receipt_items: [
    {
      english_name: 'Cranberry juice',
      japanese_name: 'クランベリー',
      item_order: 1,
      cost: 100,
      quantity: 1,
      discount: 0,
    },
    {
      english_name: 'Onigiri',
      japanese_name: 'おにぎり',
      item_order: 2,
      cost: 200,
      quantity: 2,
      discount: 30,
    },
  ],
  en_shop_name: 'CI Receipt Shop',
  jp_shop_name: 'テスト店',
  tax_percentage: 10,
  total_amount: 330,
  receipt_date: '2026-01-15T12:00:00.000Z',
  receipt_image_url: `${FIXTURE_ORIGIN}/receipt.png`,
};
// The Sugi Pharmacy receipt as the backend returns it once reconciled.
const sugiReceipt = JSON.parse(
  await readFile(new URL('./fixtures/sugi-receipt.json', import.meta.url), 'utf8'),
);
// The same scan with both 15% lines read under item 3: the second needs a person.
const sugiReview = {
  ...sugiReceipt,
  receipt_items: sugiReceipt.receipt_items.map((item) => ({ ...item, cost: 0, discount: 0 })),
  adjustments: sugiReceipt.adjustments.map((adjustment, index) => ({
    ...adjustment,
    ...(index === 1 ? { item_orders: [3], status: 'unresolved' } : {}),
    allocations: [],
  })),
  reconciliation: { status: 'needs_review', difference: 0 },
};
// The recalculation once the second line is placed on item 4.
const sugiAllocation = {
  receipt_items: sugiReceipt.receipt_items.map(({ item_order, list_price, cost, discount }) => ({
    item_order,
    list_price,
    cost,
    discount,
  })),
  adjustments: sugiReceipt.adjustments.map((adjustment) => ({ ...adjustment, status: 'verified' })),
  reconciliation: sugiReceipt.reconciliation,
  tax_percentage: sugiReceipt.tax_percentage,
  total_amount: sugiReceipt.total_amount,
};
const withFixtureImage = (scan) => ({ ...scan, receipt_image_url: receipt.receipt_image_url });
const reconciledSugi = withFixtureImage(sugiReceipt);
const reviewSugi = withFixtureImage(sugiReview);
const mismatchedReceipt = { ...receipt, total_amount: 410 };
// The same misread total from a backend that reconciles receipts itself: nothing
// is allocated, and the items leave 410 - 300 = 110 unaccounted for.
const mismatchScan = {
  ...mismatchedReceipt,
  receipt_items: receipt.receipt_items.map((item) => ({
    ...item,
    cost: 0,
    discount: 0,
    list_price: item.cost + item.discount,
  })),
  decimal_places: 0,
  adjustments: [
    {
      printed_label: '値引',
      kind: 'discount',
      amount: 30,
      percentage: null,
      eligible_subtotal: null,
      item_orders: [2],
      status: 'assumed',
      allocations: [],
    },
  ],
  tax_lines: [{ rate: 10, taxable_amount: 300, tax_amount: 30 }],
  reconciliation: { status: 'mismatch', difference: 110 },
};
const receiptWithMissingDiscount = {
  ...receipt,
  receipt_items: receipt.receipt_items.map((item) =>
    item.discount === 0 ? { ...item, discount: undefined } : item,
  ),
};

// How long an accepted scan stays queued, then processing, before its outcome.
// scan-slow processes long enough to leave the waiting screen while it reads.
export const SCAN_TIMINGS = { queuedMs: 1000, processingMs: 3000, slowProcessingMs: 14000 };
const READY = { status: 'ready', receipt };
const MISMATCH = { status: 'needs_review', receipt: mismatchScan };
const UNREADABLE = { status: 'unreadable', receipt: null };
const FAILED = { status: 'failed', receipt: null };
// Dropped once processing ends, as an unclaimed result is after 7 days.
const EXPIRED = { status: null, receipt: null };
// Outcomes of an installation's 1st, 2nd, ... accepted scan; the last one repeats.
const SCAN_OUTCOMES = {
  'missing-discount': [{ status: 'ready', receipt: receiptWithMissingDiscount }],
  'receipt-adjustments': [{ status: 'ready', receipt: reconciledSugi }],
  'receipt-review': [{ status: 'needs_review', receipt: reviewSugi }],
  'scan-mismatch-once': [MISMATCH, READY],
  'scan-mismatch': [MISMATCH],
  'scan-unreadable-once': [UNREADABLE, READY],
  'scan-unreadable': [UNREADABLE],
  'scan-failed-once': [FAILED, READY],
  'scan-failed': [FAILED],
  'scan-expired-once': [EXPIRED, READY],
};
const scanOutcome = (preset, order) => {
  const outcomes = SCAN_OUTCOMES[preset] ?? [READY];
  return outcomes[Math.min(order, outcomes.length) - 1];
};
const SCAN_PATH = /^\/api\/v1\/receipts\/scans\/([^/]+)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOf = (value) =>
  typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
// ISO 8601 with the phone's UTC offset, such as 2026-01-15T21:04:05.123+09:00.
const CAPTURED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const PUSH_TOKEN = /^Expo(nent)?PushToken\[[^\]\s]+\]$/;

async function readScanForm(contentType, body) {
  if (!contentType?.startsWith('multipart/form-data')) return {};
  try {
    const form = await new Response(body, { headers: { 'content-type': contentType } }).formData();
    const file = form.get('file');
    const capturedAt = form.get('captured_at');
    return {
      file: file instanceof Blob ? Buffer.from(await file.arrayBuffer()) : undefined,
      capturedAt: typeof capturedAt === 'string' ? capturedAt : undefined,
    };
  } catch {
    return {};
  }
}

export const groups = [
  { id: 'ci-jpy', name: 'CI Japan', currency: 'JPY' },
  { id: 'ci-twd', name: 'CI Taiwan', currency: 'TWD' },
  { id: 'ci-hkd', name: 'CI Hong Kong', currency: 'HKD' },
];
export const members = [
  { id: 'ci-alex', name: 'Alex Test' },
  { id: 'ci-sam', name: 'Sam Test' },
];

const raceMembers = {
  'ci-jpy': [...members, { id: 'ci-lee', name: 'Lee Test' }],
  'ci-twd': [members[1]],
  'ci-hkd': [members[0]],
};

export async function startFixtures({
  port = 8765,
  token,
  logPath,
  imagePath,
  scanTimings = SCAN_TIMINGS,
  now = Date.now,
}) {
  if (!token) throw new Error('Fixture control token is required');
  let preset = 'success';
  let phase = 'exploration';
  let validUploads = 0;
  const records = [];
  // Scans are keyed by owner (the X-Installation-Id), so another installation's
  // scan is answered as if it did not exist.
  const scans = new Map();
  const tombstones = new Set();
  const acceptedScans = new Map();
  const scanOut = (scan, status, scanned = null) => ({
    scan_id: scan.id,
    status,
    captured_at: scan.capturedAt,
    receipt: scanned,
  });
  // The scan's state now, or null once it is unknown or has expired.
  const currentScan = (key) => {
    const scan = scans.get(key);
    if (!scan) return null;
    const elapsed = now() - scan.acceptedAt;
    if (elapsed < scanTimings.queuedMs) return scanOut(scan, 'queued');
    if (elapsed < scanTimings.queuedMs + scan.processingMs) return scanOut(scan, 'processing');
    if (scan.outcome === EXPIRED) {
      scans.delete(key);
      return null;
    }
    return scanOut(scan, scan.outcome.status, scan.outcome.receipt);
  };
  const pendingTaiwan = new Set();
  const releaseTaiwan = (status) => {
    for (const respond of pendingTaiwan) respond(status);
  };
  const server = http.createServer(async (req, res) => {
    const send = (status, data, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(data));
    };
    const sendEmpty = (status) => {
      res.writeHead(status);
      res.end();
    };
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 15 * 1024 * 1024) return send(413, { error: 'Body too large' });
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/__')) {
        if (req.headers.authorization !== `Bearer ${token}`)
          return send(403, { error: 'Forbidden' });
        if (url.pathname === '/__reset' && req.method === 'POST') {
          const input = JSON.parse(body);
          if (!PRESETS.includes(input.preset) || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.phase))
            return send(400, { error: 'Invalid preset/phase' });
          releaseTaiwan(409);
          preset = input.preset;
          phase = input.phase;
          validUploads = 0;
          records.length = 0;
          scans.clear();
          tombstones.clear();
          acceptedScans.clear();
          return send(200, { preset, phase });
        }
        if (url.pathname === '/__requests' && req.method === 'GET') return send(200, records);
        return send(404, { error: 'Unknown control route' });
      }
      const record = {
        phase,
        preset,
        method: req.method,
        path: url.pathname,
        query: url.search,
        bytes,
      };
      const installationId = req.headers['x-installation-id'];
      if (installationId !== undefined) record.installationId = installationId;
      if (req.headers['content-type']?.includes('application/json') && body.length)
        record.body = JSON.parse(body);
      const scanPath = SCAN_PATH.exec(url.pathname);
      const scanForm =
        scanPath && req.method === 'PUT'
          ? await readScanForm(req.headers['content-type'], body)
          : {};
      if (scanForm.capturedAt !== undefined) record.capturedAt = scanForm.capturedAt;
      records.push(record);
      if (logPath) await appendFile(logPath, `${JSON.stringify(record)}\n`);
      if (url.pathname === '/health' && req.method === 'GET') return send(200, { ok: true });
      if (url.pathname === '/receipt.png' && req.method === 'GET' && imagePath) {
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(await readFile(imagePath));
      }
      if (url.pathname === '/api/v1/receipts/receipt-items/' && req.method === 'POST') {
        if (
          !req.headers['content-type']?.includes('multipart/form-data') ||
          !body.includes(Buffer.from('name="file"'))
        ) {
          return send(400, { error: 'Expected multipart file' });
        }
        if (preset === 'upload-error') return send(503, { error: 'Synthetic upload failure' });
        validUploads++;
        // Older bundles read synchronously: the scan's outcome, as this route answers
        // it. A failed read is an error, a misread total keeps its legacy shape, and
        // nothing expires.
        const outcome = scanOutcome(preset, validUploads);
        if (outcome === UNREADABLE || outcome === FAILED)
          return send(500, { error: 'Synthetic scan failure' });
        if (outcome === MISMATCH) return send(200, mismatchedReceipt);
        return send(200, outcome === EXPIRED ? receipt : outcome.receipt);
      }
      if (scanPath && ['PUT', 'GET', 'DELETE'].includes(req.method)) {
        const owner = uuidOf(installationId);
        const scanId = uuidOf(scanPath[1]);
        if (!owner) return send(422, { detail: 'X-Installation-Id must be a UUID.' });
        if (!scanId) return send(422, { detail: 'The scan ID must be a UUID.' });
        const key = `${owner}/${scanId}`;
        if (req.method === 'DELETE') {
          scans.delete(key);
          tombstones.add(key);
          return sendEmpty(204);
        }
        if (req.method === 'PUT') {
          const { file, capturedAt } = scanForm;
          if (!file) return send(422, { detail: 'Expected a multipart file.' });
          if (!CAPTURED_AT.test(capturedAt ?? '') || Number.isNaN(Date.parse(capturedAt)))
            return send(422, { detail: 'captured_at must be ISO 8601 with a UTC offset.' });
        }
        if (tombstones.has(key)) return send(410, { detail: 'This scan was deleted.' });
        const current = currentScan(key);
        if (req.method === 'GET')
          return current ? send(200, current) : send(404, { detail: 'Unknown or expired scan.' });
        const digest = createHash('sha256').update(scanForm.file).digest('hex');
        if (current)
          return scans.get(key).digest === digest
            ? send(200, current)
            : send(409, { detail: 'This scan already has a different photo.' });
        if (preset === 'upload-error')
          return send(503, { detail: 'Synthetic pending scan limit.' }, { 'retry-after': '30' });
        const order = (acceptedScans.get(owner) ?? 0) + 1;
        acceptedScans.set(owner, order);
        const scan = {
          id: scanId,
          capturedAt: scanForm.capturedAt,
          digest,
          acceptedAt: now(),
          processingMs:
            preset === 'scan-slow' ? scanTimings.slowProcessingMs : scanTimings.processingMs,
          outcome: scanOutcome(preset, order),
        };
        scans.set(key, scan);
        return send(202, scanOut(scan, 'queued'));
      }
      if (
        url.pathname === '/api/v1/receipts/push-token' &&
        ['PUT', 'DELETE'].includes(req.method)
      ) {
        if (!uuidOf(installationId))
          return send(422, { detail: 'X-Installation-Id must be a UUID.' });
        if (req.method === 'DELETE') return sendEmpty(204);
        let pushToken;
        try {
          pushToken = JSON.parse(body)?.expo_push_token;
        } catch {
          return send(400, { detail: 'Cannot parse request body.' });
        }
        if (typeof pushToken !== 'string' || pushToken.length > 255 || !PUSH_TOKEN.test(pushToken))
          return send(422, { detail: 'expo_push_token must be an Expo push token.' });
        return sendEmpty(204);
      }
      if (url.pathname === '/api/v1/receipts/allocations/' && req.method === 'POST') {
        // Only the Sugi receipt is recalculated, and only with the second 15%
        // line on item 4, where the printed percentage puts it.
        const lines = record.body?.adjustments;
        if (!Array.isArray(lines) || lines.some((line) => !line.item_orders?.length))
          return send(422, { detail: 'Every line must apply to items on the receipt.' });
        const placed = lines.map(({ item_orders }) => item_orders.join(','));
        const expected = sugiReceipt.adjustments.map(({ item_orders }) => item_orders.join(','));
        if (placed.join('|') !== expected.join('|'))
          return send(422, { detail: "'1品割引' is larger than what its items still cost." });
        return send(200, sugiAllocation);
      }
      if (url.pathname === '/api/v1/settle-up/groups/' && req.method === 'GET') {
        if (preset === 'groups-error') return send(503, { error: 'Synthetic groups failure' });
        const items = preset === 'no-groups' ? [] : groups;
        return send(200, { items, count: items.length });
      }
      if (url.pathname === '/api/v1/settle-up/users/' && req.method === 'GET') {
        const groupId = url.searchParams.get('group_id');
        if (!groups.some((g) => g.id === groupId)) return send(400, { error: 'Unknown group' });
        if (preset === 'users-error') return send(503, { error: 'Synthetic members failure' });
        const items = preset === 'out-of-order-members' ? raceMembers[groupId] : members;
        if (preset === 'out-of-order-members') {
          // Hold Taiwan until Hong Kong's newer response has been flushed.
          // Each group has a different payer so a stale overwrite is visible.
          if (groupId === 'ci-twd') {
            const respond = (status) => {
              cleanup();
              send(
                status,
                status === 200
                  ? { items, count: items.length }
                  : { error: 'No overlapping Hong Kong request' },
              );
            };
            const timer = setTimeout(() => respond(408), 90_000);
            const cleanup = () => {
              clearTimeout(timer);
              pendingTaiwan.delete(respond);
            };
            res.once('close', cleanup);
            pendingTaiwan.add(respond);
            return;
          }
          if (groupId === 'ci-hkd') {
            if (!pendingTaiwan.size) return send(409, { error: 'Select Taiwan before Hong Kong' });
            res.once('finish', () => releaseTaiwan(200));
          }
        }
        return send(200, { items, count: items.length });
      }
      if (url.pathname === '/api/v1/settle-up/transactions/' && req.method === 'POST') {
        const p = record.body;
        if (
          !p ||
          !groups.some((g) => g.id === p.group_id) ||
          !(preset === 'out-of-order-members' ? raceMembers[p.group_id] : members).some(
            (m) => m.id === p.paying_member_id,
          ) ||
          !Number.isFinite(p.total_amount) ||
          !Array.isArray(p.user_receipt_items) ||
          !Array.isArray(p.split_receipt_items)
        ) {
          return send(400, { error: 'Invalid transaction' });
        }
        return send(
          preset === 'sync-error' ? 503 : 201,
          preset === 'sync-error' ? { error: 'Synthetic sync failure' } : { id: 'ci-transaction' },
        );
      }
      send(404, { error: 'Unsupported fixture endpoint' });
    } catch (error) {
      send(400, { error: error.message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}
