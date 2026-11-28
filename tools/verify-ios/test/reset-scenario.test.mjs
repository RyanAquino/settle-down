import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startFixtures } from '../fixtures.mjs';
import { fixtureControl } from '../fixture-control.mjs';
import { resetScenario } from '../process.mjs';
import { receiptPng } from '../receipt-image.mjs';

const token = 'test-control-token';

test('a reset stops the previous app before it clears the fixture, so none of its polls land in the next scenario', async (t) => {
  const server = await startFixtures({ port: 0, token });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const steps = [];
  const resetFixture = (route, options) => {
    steps.push(route);
    return fixtureControl(route, { ...options, port: server.address().port });
  };
  await fixtureControl('/__reset', {
    token,
    port: server.address().port,
    body: { preset: 'scan-slow', phase: 'scenario-a' },
  });

  // Scenario A ends with a scan still reading. Like utils/scan-sync.ts, the app
  // polls it, and uploads the photo again under a new scan ID when it is unknown.
  const previous = randomUUID();
  let scanId = randomUUID();
  let running = true;
  const scanUrl = () => `${base}/api/v1/receipts/scans/${scanId}`;
  const upload = () => {
    const body = new FormData();
    body.append('file', new Blob([receiptPng()], { type: 'image/png' }), 'receipt.png');
    body.append('captured_at', '2026-01-15T21:04:05+09:00');
    return fetch(scanUrl(), { method: 'PUT', headers: { 'x-installation-id': previous }, body });
  };
  const poll = async () => {
    const response = await fetch(scanUrl(), { headers: { 'x-installation-id': previous } });
    if (response.status !== 404) return;
    scanId = randomUUID();
    await upload();
  };
  assert.equal((await upload()).status, 202);

  await resetScenario({
    udid: 'synthetic-device',
    appPath: '/synthetic/Settle Down.app',
    appId: 'com.example.settledown',
    fixture: 'success',
    phase: 'scenario-b',
    token,
    resetFixture,
    runCommand: async (command, args) => {
      // A poll can land at any moment until simctl terminate has stopped the app.
      if (running) await poll();
      steps.push(`${command} ${args.slice(0, args[1] === 'privacy' ? 6 : 2).join(' ')}`);
      if (args[1] === 'terminate') running = false;
      return { code: 0 };
    },
  });

  const records = await fixtureControl('/__requests', { token, port: server.address().port });
  assert.deepEqual(
    records.filter((record) => record.installationId === previous),
    [],
    'requests from the previous installation must not be recorded under scenario-b',
  );
  assert.deepEqual(steps, [
    'xcrun simctl terminate',
    'xcrun simctl uninstall',
    '/__reset',
    'xcrun simctl install',
    // The app's first launch asks for the camera, then notifications, and an open prompt
    // outlives the app. Granted first, only the notification prompt opens, and the next
    // flow's launchApp answers it.
    'xcrun simctl privacy synthetic-device grant camera com.example.settledown',
    'xcrun simctl launch',
  ]);
});
