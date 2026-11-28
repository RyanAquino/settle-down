import { CI_RUNTIME, prepareRuntime } from './runtime-preparation.mjs';
import { provisionSimulator } from './simulator-setup.mjs';
import { cameraRegressionsApply, runCameraRegressions } from './camera-regressions.mjs';
import { requireScenarioEvidence } from './exploration.mjs';
import { runExploration } from './agent-run.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, open, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import {
  APP_ID,
  PRESETS,
  flowFilePattern,
  validatePlan,
  validateFlow,
  verdict,
} from './policy.mjs';
import { startFixtures, receipt, groups, members, SCAN_TIMINGS } from './fixtures.mjs';
import { receiptPng } from './receipt-image.mjs';
import { cleanEnv, run as runCommand, resetScenario, stopProcess } from './process.mjs';

const toolRoot = path.dirname(fileURLToPath(import.meta.url));

// Escapes workflow command data so untrusted text cannot end or start a command.
export const escapeCommandData = (value) =>
  value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

export function checkJUnit(xml) {
  if (XMLValidator.validate(xml) !== true || /<!DOCTYPE|<!ENTITY/i.test(xml)) return false;
  const tree = new XMLParser({ ignoreAttributes: false }).parse(xml);
  const cases = [];
  let failedTotals = false;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (['@_failures', '@_errors', '@_skipped'].includes(key) && Number(value) !== 0)
        failedTotals = true;
      if (key === 'testcase') cases.push(...(Array.isArray(value) ? value : [value]));
      else if (typeof value === 'object') (Array.isArray(value) ? value : [value]).forEach(walk);
    }
  };
  walk(tree);
  return (
    !failedTotals &&
    cases.length > 0 &&
    cases.every(
      (c) =>
        c &&
        typeof c === 'object' &&
        !Object.hasOwn(c, 'failure') &&
        !Object.hasOwn(c, 'error') &&
        !Object.hasOwn(c, 'skipped'),
    )
  );
}

export async function cleanupRuntime({
  udid,
  video,
  simulatorLog,
  fixtureServer,
  evidence,
  cancelledAt = () => undefined,
}) {
  const deadline = Date.now() + 15000;
  const remaining = () =>
    Math.max(0, Math.min(deadline, (cancelledAt() ?? Infinity) + 5000) - Date.now());
  const cleanupCommand = async (args) => {
    const budget = Math.min(3000, remaining());
    if (budget <= 100) return;
    await runCommand('xcrun', args, {
      timeout: budget - 100,
      killGraceMs: 100,
      allowFailure: true,
    });
  };
  const recordingStopped = stopProcess(video, {
    signal: 'SIGINT',
    timeout: Math.min(4000, remaining()),
  });
  await Promise.allSettled([
    recordingStopped,
    stopProcess(simulatorLog, { timeout: Math.min(500, remaining()) }),
    (async () => {
      if (!udid) return;
      await cleanupCommand(['simctl', 'io', udid, 'screenshot', `${evidence}/final.png`]).catch(
        () => {},
      );
      await recordingStopped; // Keep the simulator alive while its video flushes.
      await cleanupCommand(['simctl', 'shutdown', udid]).catch(() => {});
      await cleanupCommand(['simctl', 'delete', udid]).catch(() => {});
    })(),
    fixtureServer &&
      new Promise((resolve) => {
        fixtureServer.close(resolve);
        fixtureServer.closeAllConnections();
      }),
  ]);
}

async function main() {
  const [sourceArg, requestArg, archiveArg, evidenceArg] = process.argv.slice(2);
  const source = path.resolve(sourceArg),
    evidence = path.resolve(evidenceArg);
  await mkdir(`${evidence}/exploration`, { recursive: true });
  const result = {
    version: 1,
    agentCompleted: false,
    agentAttempts: [],
    disposition: 'blocked',
    limitations: [],
    deviceOnly: [],
    manualChecks: [],
    scenarios: [],
  };
  const work = await mkdtemp(path.join(os.tmpdir(), 'verify-ios-'));
  let udid, fixtureServer, video, simulatorLog, cancelledAt;
  let cancelled = false;
  const cancellation = new AbortController();
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    cancelledAt = Date.now();
    cancellation.abort(new Error('Verification cancelled'));
  };
  for (const name of ['SIGINT', 'SIGTERM']) process.on(name, cancel);
  const run = (command, args, options = {}) =>
    runCommand(command, args, { ...options, signal: cancellation.signal });
  try {
    const request = JSON.parse(await readFile(path.join(requestArg, 'request.json'), 'utf8'));
    result.headSha = request.headSha;
    if (![request.headSha, request.baseSha].every((s) => /^[a-f0-9]{40}$/.test(s)))
      throw new Error('Invalid captured SHA');
    const actualHead = (await run('git', ['rev-parse', 'HEAD'], { cwd: source })).output.trim();
    if (actualHead !== request.headSha) throw new Error('PR checkout SHA mismatch');
    const git = (args) => run('git', args, { cwd: source });
    const mergeBase = (await git(['merge-base', request.baseSha, request.headSha])).output.trim();
    const diff = (
      await git([
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        mergeBase,
        request.headSha,
      ])
    ).output;
    const changedFiles = (
      await git(['diff', '--name-only', '--no-renames', '-z', mergeBase, request.headSha])
    ).output
      .split('\0')
      .filter(Boolean);
    // Per-file diffs let the agent page through one file at a time; a single
    // blob over Copilot's tool-output limit would be hidden from the model.
    const diffs = [];
    let diffBudget = 150000;
    for (const file of changedFiles) {
      const text = (
        await git([
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          mergeBase,
          request.headSha,
          '--',
          `:(literal)${file}`,
        ])
      ).output;
      const lines = text.split('\n');
      diffs.push({
        file,
        additions: lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length,
        deletions: lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length,
        truncated: text.length > diffBudget,
        text: text.slice(0, Math.max(0, diffBudget)),
      });
      diffBudget -= text.length;
    }
    const trackedFiles = (await git(['ls-files', '-z'])).output.split('\0');
    const flowFiles = changedFiles.filter(
      (file) => flowFilePattern.test(file) && trackedFiles.includes(file),
    );
    const sourceFiles = trackedFiles.filter(
      (f) => /\.(tsx?|jsx?|json|md)$/.test(f) && !/(^|\/)\.|(^|\/)node_modules\//.test(f),
    );
    await writeFile(
      `${evidence}/context.json`,
      JSON.stringify(
        {
          request,
          pr: JSON.parse(await readFile(path.join(requestArg, 'pr.json'), 'utf8')),
          mergeBase,
          changedFiles,
          sourceFiles,
          flowFiles,
          diffs,
          diffTruncated: diffs.some((d) => d.truncated),
          fixtures: {
            presets: PRESETS,
            receipt,
            groups,
            members,
            notes: [
              'The app calls 127.0.0.1:8765. Reset selects one preset. No real OCR or transactions. One receipt photo is preseeded.',
              'receipt-review returns the same Sugi receipt with its second 15% line unplaced: item costs are 0 until it is placed on Neck warmer (item 4), which the allocations endpoint then recalculates.',
              "receipt-adjustments returns the six-line Sugi Pharmacy receipt with each line's cost after two item discounts, an 8% discount on four items and 494 of points: 837, 744, 1809, 1533, 650 and 236, for a paid total of 5809. Use the regular photo picker and CI Japan.",
              'missing-discount omits the discount field on the full-price Cranberry juice. Onigiri still has a paid line total of 200 and a discount of 30. Groups and members are available as in success.',
              'out-of-order-members starts CI Japan with Alex, Sam and Lee for three-way splits. To verify clearing assignments and ignoring stale members in one flow, assign an item and payer in Japan. Select CI Taiwan (its users request waits), then CI Hong Kong. Hong Kong returns only Alex, then Taiwan returns only Sam. Assert Alex remains selectable and Sam absent after the switch. Hong Kong requires an overlapping Taiwan request.',
              'scan-mismatch-once returns HTTP 200 with the wrong total (410) on the first valid upload after a reset. Subsequent uploads return the reconciled receipt (330).',
              'scan-mismatch returns the same HTTP 200 receipt with the wrong total (410) on every valid upload.',
              `Builds with background scans upload with PUT /api/v1/receipts/scans/{id} (multipart file and captured_at, X-Installation-Id header) and poll GET on that path. An accepted scan answers 202, stays queued for ${SCAN_TIMINGS.queuedMs / 1000} s, is processing until ${(SCAN_TIMINGS.queuedMs + SCAN_TIMINGS.processingMs) / 1000} s after the upload, then ends with its preset's outcome. The app polls 2 s after the upload, then 1.5 times longer each time up to 10 s, so under every preset except scan-slow it picks up the outcome about 5 s after the 202 and the waiting screen usually lasts only that long. A tap that opens the waiting screen can take about 7 s while Maestro waits for its looping animation, so the screen is often gone before the next step or inspect_screen: any assertion, screenshot or inspection of Reading receipt or Scan another needs scan-slow. scan-slow stays processing until ${(SCAN_TIMINGS.queuedMs + SCAN_TIMINGS.slowProcessingMs) / 1000} s and the app picks up its result about 16 s after the upload, long enough to leave the waiting screen and find the scan still reading. Wait for a result with extendedWaitUntil and a timeout of up to 30000 ms.`,
              'Scan outcomes: receipt-review ends needs_review with the Sugi review receipt. scan-mismatch ends needs_review with the CI receipt read as 410: every cost is 0 and the Discounts & points card reports 110 unaccounted for. scan-unreadable ends unreadable and scan-failed ends failed, with no receipt. scan-expired-once answers 404 for the first scan once processing ends, as an expired scan does. A -once preset applies to the first scan each installation uploads after a reset; later scans end ready with the CI receipt. upload-error answers every new upload with 503 and Retry-After: 30. Every other preset, including success, missing-discount and receipt-adjustments, ends ready with the receipt that POST /receipt-items/ returns.',
              'A scan replay with the same photo answers 200 with its current state. DELETE answers 204 and later requests for that scan answer 410. PUT and DELETE /api/v1/receipts/push-token answer 204 and send no push. POST /receipt-items/ still serves older bundles, answering 500 for unreadable and failed scans.',
            ].join(' '),
          },
        },
        null,
        2,
      ),
    );
    await writeFile(`${evidence}/pr.diff`, diff);

    const versions = {};
    for (const [name, command, args] of [
      ['xcode', 'xcodebuild', ['-version']],
      ['node', 'node', ['--version']],
      ['maestro', 'maestro', ['--version']],
      ['java', 'java', ['-version']],
    ])
      versions[name] = (await run(command, args)).output.trim();
    versions.copilot = JSON.parse(
      await readFile(`${toolRoot}/node_modules/@github/copilot/package.json`, 'utf8'),
    ).version;
    await writeFile(`${evidence}/versions.json`, JSON.stringify(versions, null, 2));
    if (process.env.GITHUB_ACTIONS === 'true' && process.env.VERIFY_LOCAL_IOS_RUNTIME)
      throw new Error('Simulator runtime overrides are local-only');
    const runtime = process.env.VERIFY_LOCAL_IOS_RUNTIME || CI_RUNTIME.identifier;
    const runtimeDetails = await prepareRuntime({ run, evidence, runtime });
    versions.coreSimulator = runtimeDetails.coreSimulator;
    await writeFile(`${evidence}/versions.json`, JSON.stringify(versions, null, 2));
    const entries = (await run('tar', ['-tzf', path.resolve(archiveArg)])).output
      .trim()
      .split('\n');
    const appName = entries[0]?.split('/')[0];
    if (
      !/^[a-zA-Z0-9_-]+\.app$/.test(appName) ||
      entries.some(
        (e) => e.startsWith('/') || e.split('/').includes('..') || e.split('/')[0] !== appName,
      )
    ) {
      throw new Error('Invalid app archive paths');
    }
    await mkdir(`${work}/app`);
    await run('tar', ['-xzf', path.resolve(archiveArg), '-C', `${work}/app`]);
    const appPath = `${work}/app/${appName}`;
    const fixtureToken = randomBytes(24).toString('hex');
    await writeFile(`${evidence}/receipt.png`, receiptPng());
    fixtureServer = await startFixtures({
      token: fixtureToken,
      logPath: `${evidence}/backend.jsonl`,
      imagePath: `${evidence}/receipt.png`,
    });
    udid = await provisionSimulator({
      run,
      cleanupRun: runCommand,
      evidence,
      runtime,
      runId: request.runId,
      appPath,
      imagePath: `${evidence}/receipt.png`,
      token: fixtureToken,
      signal: cancellation.signal,
      collectDiagnostics: process.env.GITHUB_ACTIONS === 'true',
    });
    video = spawn(
      'xcrun',
      ['simctl', 'io', udid, 'recordVideo', '--codec=h264', `${evidence}/session.mp4`],
      { env: cleanEnv(), stdio: 'ignore' },
    );
    video.once('error', (error) => console.error(`Recording failed: ${error.message}`));
    // Both pipes can close independently during simctl shutdown. Give the child
    // the same file descriptor for both so late stderr reaches the log safely.
    const logFile = await open(`${evidence}/simulator.log`, 'w');
    try {
      simulatorLog = spawn(
        'xcrun',
        ['simctl', 'spawn', udid, 'log', 'stream', '--level', 'error', '--style', 'compact'],
        { env: cleanEnv(), stdio: ['ignore', logFile.fd, logFile.fd] },
      );
      simulatorLog.once('error', (error) =>
        console.error(`Simulator logging failed: ${error.message}`),
      );
    } finally {
      await logFile.close();
    }

    const regressions = cameraRegressionsApply(changedFiles)
      ? await runCameraRegressions({
          udid,
          appPath,
          evidence,
          token: fixtureToken,
          run,
          resetScenario,
          checkJUnit,
          signal: cancellation.signal,
          initialResetReady: true,
        })
      : [];
    const capturedContext = JSON.parse(await readFile(`${evidence}/context.json`, 'utf8'));
    capturedContext.regressions = regressions.map((record) => ({
      id: record.scenario.id,
      name: record.scenario.name,
      coverage: record.scenario.coverage,
      status: record.status,
      evidencePath: record.evidencePath,
      error: record.error,
    }));
    await writeFile(`${evidence}/context.json`, JSON.stringify(capturedContext, null, 2));
    const journal = await runExploration({
      toolRoot,
      work,
      source,
      evidence,
      udid,
      appPath,
      fixtureToken,
      initialResetReady: regressions.length === 0,
      attempts: result.agentAttempts,
      signal: cancellation.signal,
      run,
      resetForFallback: (signal) =>
        resetScenario({
          udid,
          appPath,
          appId: APP_ID,
          fixture: 'success',
          phase: 'provider-fallback',
          token: fixtureToken,
          signal,
        }),
    });
    const plan = validatePlan(JSON.parse(await readFile(`${evidence}/plan.json`, 'utf8')));
    // Independently verify the saved plan against the trusted journal before replay.
    requireScenarioEvidence(plan, journal, regressions);
    result.agentCompleted = true;
    result.disposition = plan.disposition;
    result.rationale = plan.rationale;
    result.limitations = plan.limitations;
    result.deviceOnly = plan.deviceOnly;
    result.manualChecks = plan.manualChecks;
    for (const scenario of plan.scenarios) {
      const replayBudget = 10 * 60_000;
      const replayDeadline = Date.now() + replayBudget;
      const record = {
        id: scenario.id,
        name: scenario.name,
        coverage: scenario.coverage,
        fixture: scenario.fixture,
        status: 'BLOCKED',
      };
      result.scenarios.push(record);
      try {
        cancellation.signal.throwIfAborted();
        validateFlow(scenario.yaml, { replay: true });
        const directory = `${evidence}/replay/${scenario.id}`;
        await mkdir(directory, { recursive: true });
        await resetScenario({
          udid,
          appPath,
          appId: APP_ID,
          fixture: scenario.fixture,
          phase: scenario.id,
          token: fixtureToken,
          signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(replayBudget)]),
        });
        const execution = await run(
          'maestro',
          [
            '--device',
            udid,
            'test',
            '--format',
            'junit',
            '--output',
            `${directory}/junit.xml`,
            '--debug-output',
            directory,
            '--test-output-dir',
            directory,
            '-e',
            `APP_ID=${APP_ID}`,
            `${evidence}/generated/${scenario.id}.yaml`,
          ],
          {
            timeout: Math.max(1, replayDeadline - Date.now()),
            log: `${directory}/maestro.log`,
            allowFailure: true,
          },
        );
        record.exitCode = execution.code;
        let junit;
        try {
          junit = await readFile(`${directory}/junit.xml`, 'utf8');
        } catch {
          /* absent report is blocked */
        }
        record.junitVerified = !!junit && checkJUnit(junit);
        if (execution.timedOut) throw new Error('Scenario exceeded its ten-minute replay budget');
        if (!junit) throw new Error('Maestro finished without a JUnit report');
        record.status = execution.code === 0 && record.junitVerified ? 'PASS' : 'FAIL';
      } catch (error) {
        record.error = error.message;
        result.limitations.push(`${scenario.name}: ${error.message}`);
      }
    }
  } catch (error) {
    result.setupError = error.message;
    console.error(error.message);
  } finally {
    const persist = async () => {
      result.verdict = verdict(result, cancelled ? 'cancelled' : 'success');
      await writeFile(`${evidence}/result.json`, JSON.stringify(result, null, 2));
      const report = [
        '# iOS PR Verification',
        '',
        `Verdict: **${result.verdict}**`,
        `Commit: ${result.headSha || 'unknown'}`,
        '',
        result.rationale || result.setupError || 'No scenarios completed.',
        '',
        ...result.scenarios.map(
          (s) => `- ${s.status}: ${s.name} - ${s.coverage}${s.error ? ` (${s.error})` : ''}`,
        ),
        '',
        ...result.limitations.map((s) => `- Limitation: ${s}`),
        ...result.manualChecks.map((s) => `- Manual check (not verified in CI): ${s}`),
        ...result.deviceOnly.map((s) => `- Requires a physical device (not verified in CI): ${s}`),
      ].join('\n');
      await writeFile(`${evidence}/report.md`, report);
      // The job log is otherwise silent; surface the verdict where a failed step is read.
      // Agent text derives from PR content, so workflow commands are fenced off.
      const fence = randomBytes(16).toString('hex');
      console.log(`::stop-commands::${fence}\n${report}\n::${fence}::`);
      if (process.env.GITHUB_STEP_SUMMARY)
        await appendFile(process.env.GITHUB_STEP_SUMMARY, `${report}\n`).catch(() => {});
      if (!['PASS', 'SKIPPED'].includes(result.verdict)) {
        const detail =
          result.setupError ||
          result.limitations[0] ||
          result.rationale ||
          'See report.md in the ios-evidence artifact.';
        console.log(
          `::error title=iOS verification ${result.verdict}::${escapeCommandData(detail.slice(0, 1000))}`,
        );
        process.exitCode = 1;
      }
    };
    try {
      // Persist before touching potentially unresponsive simulator services. On
      // cancellation, finish cleanup within the initial Actions signal grace.
      await persist();
      await cleanupRuntime({
        udid,
        video,
        simulatorLog,
        fixtureServer,
        evidence,
        cancelledAt: () => cancelledAt,
      });
      await persist(); // A signal may also arrive during normal teardown.
    } finally {
      for (const name of ['SIGINT', 'SIGTERM']) process.off(name, cancel);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();
