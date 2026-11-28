import { fixtureControl } from './fixture-control.mjs';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';

export const cleanEnv = (env = process.env) =>
  Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        !/TOKEN|SECRET|PASSWORD|ACTIONS_|GITHUB_|GH_|COPILOT_|OPENROUTER_|NODE_OPTIONS|BASH_ENV/.test(
          key,
        ),
    ),
  );

// No shell interpolation. Kill the entire process group on timeout, so Maestro,
// Java, and Copilot child processes cannot outlive their allotted time.
export function run(
  command,
  args,
  {
    timeout = 120000,
    log,
    env = cleanEnv(),
    cwd,
    allowFailure = false,
    captureStdoutTail = false,
    signal,
    killGraceMs = 1000,
  } = {},
) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const stream = log ? createWriteStream(log, { flags: 'a' }) : null;
    let output = '',
      timedOut = false,
      cancelled = false,
      termination;
    const consume = (data) => {
      stream?.write(data);
      if (output.length < 2_000_000) output += data.toString();
    };
    // Keep terminal CLI events even after long image/tool transcripts exceed the output cap.
    let stdoutTail = '';
    child.stdout.on('data', (data) => {
      if (captureStdoutTail) stdoutTail = (stdoutTail + data.toString()).slice(-256_000);
      consume(data);
    });
    child.stderr.on('data', consume);
    const groupSignal = (signal) => {
      if (!child.pid) return false;
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch {
        return false;
      }
    };
    const stop = () => {
      if (termination) return termination;
      if (!groupSignal('SIGTERM')) return Promise.resolve();
      // Parent exit does not imply its descendants exited. Wait for the entire
      // group and escalate even when a stubborn grandchild closed its stdio.
      termination = new Promise((resolve) => {
        const finished = () => {
          clearTimeout(force);
          clearInterval(poll);
          resolve();
        };
        const force = setTimeout(() => {
          groupSignal('SIGKILL');
          finished();
        }, killGraceMs);
        const poll = setInterval(() => {
          if (!groupSignal(0)) finished();
        }, 20);
      });
      return termination;
    };
    const cancel = () => {
      cancelled = true;
      void stop();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void stop();
    }, timeout);
    for (const name of ['SIGINT', 'SIGTERM']) process.on(name, cancel);
    signal?.addEventListener('abort', cancel, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      for (const name of ['SIGINT', 'SIGTERM']) process.off(name, cancel);
      signal?.removeEventListener('abort', cancel);
      stream?.end();
    };
    child.once('error', (error) => {
      cleanup();
      reject(error);
    });
    child.once('close', async (code) => {
      clearTimeout(timer);
      await stop();
      cleanup();
      const result = { code, output, timedOut, cancelled };
      if (captureStdoutTail) result.stdoutTail = stdoutTail;
      if (!allowFailure && (code !== 0 || timedOut || cancelled))
        reject(
          new Error(
            `${command} ${args[0] || ''} ${cancelled ? 'cancelled' : timedOut ? 'timed out' : `exited ${code}`}: ${output.slice(-2000)}`,
          ),
        );
      else resolve(result);
    });
  });
}

export function stopProcess(child, { signal = 'SIGTERM', timeout = 1000 } = {}) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      child.off('close', done);
      child.off('error', done);
      resolve();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done();
    }, timeout);
    child.once('close', done);
    child.once('error', done);
    if (!child.kill(signal)) done();
  });
}

export async function resetScenario({
  udid,
  appPath,
  appId,
  fixture,
  phase,
  token,
  signal,
  resetFixture = fixtureControl,
  runCommand = run,
}) {
  // Stop the previous app before clearing the fixture: its background scan sync
  // polls every few seconds, and a poll landing after the reset would be recorded
  // (and answered) as the next scenario's.
  await runCommand('xcrun', ['simctl', 'terminate', udid, appId], { allowFailure: true, signal });
  await runCommand('xcrun', ['simctl', 'uninstall', udid, appId], { allowFailure: true, signal });
  await resetFixture('/__reset', { token, body: { preset: fixture, phase }, signal });
  await runCommand('xcrun', ['simctl', 'install', udid, appPath], { signal });
  await grantCameraBeforeLaunch(udid, appId, (args) => runCommand('xcrun', args, { signal }));
  await runCommand('xcrun', ['simctl', 'launch', udid, appId], { signal });
}

// The app asks for the camera and then notifications the first time it opens. On
// iOS a permission prompt left open outlives the app, so the next launchApp would
// find it still covering the screen. Granting the camera first leaves only the
// notification prompt, which Maestro answers from launchApp's permissions.all, and
// launchApp still sets the camera as each flow asks.
export function grantCameraBeforeLaunch(udid, appId, xcrun) {
  return xcrun(['simctl', 'privacy', udid, 'grant', 'camera', appId]);
}
