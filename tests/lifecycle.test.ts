import test from 'node:test';
import assert from 'node:assert/strict';
import { launchWithRetry, registerShutdownHandler, requestShutdown } from '../src/lifecycle.js';

test('launch retries failures with backoff, runs boot callback once, then propagates fatal error', async () => {
  const failure = new Error('socket hang up');
  let attempts = 0;
  let boots = 0;
  const delays: number[] = [];
  await assert.rejects(launchWithRetry(async onLaunch => {
    attempts++;
    onLaunch();
    throw failure;
  }, () => { boots++; }, () => false, async ms => { delays.push(ms); }), error => error === failure);
  assert.equal(attempts, 3);
  assert.equal(boots, 1);
  assert.deepEqual(delays, [1000, 2000]);
});

test('launch recovers when getMe fails before the boot callback', async () => {
  let attempts = 0;
  let boots = 0;
  await launchWithRetry(async onLaunch => {
    if (++attempts === 1) throw new Error('getMe failed');
    onLaunch();
  }, () => { boots++; }, () => false, async () => {});
  assert.equal(attempts, 2);
  assert.equal(boots, 1);
});

test('launch supervises a later polling rejection', async () => {
  let rejectPolling!: (error: Error) => void;
  const polling = new Promise<void>((_, reject) => { rejectPolling = reject; });
  const failure = new Error('polling failed');
  let attempts = 0;
  const supervised = launchWithRetry(async onLaunch => {
    attempts++;
    onLaunch();
    await polling;
  }, () => {}, () => false, async () => {});
  assert.equal(attempts, 1);
  const fatal = assert.rejects(supervised, error => error === failure);
  rejectPolling(failure);
  await fatal;
  assert.equal(attempts, 3);
});

test('normal stop suppresses launch rejection and retries', async () => {
  let stopping = false;
  let attempts = 0;
  await launchWithRetry(async onLaunch => {
    attempts++;
    onLaunch();
    stopping = true;
    throw new Error('stopped');
  }, () => {}, () => stopping, async () => assert.fail('must not retry'));
  assert.equal(attempts, 1);
});

test('stop during backoff prevents another launch and boot callback', async () => {
  let stopping = false;
  let attempts = 0;
  await launchWithRetry(async () => {
    attempts++;
    throw new Error('socket hang up');
  }, () => assert.fail('must not boot'), () => stopping, async () => { stopping = true; });
  assert.equal(attempts, 1);
});

test('stop during getMe prevents late boot side effects', async () => {
  let stopping = false;
  await launchWithRetry(async onLaunch => {
    stopping = true;
    onLaunch();
  }, () => assert.fail('must not boot'), () => stopping);
});

test('requestShutdown is idempotent and preserves the first reason/code', async () => {
  let calls = 0;
  let received: [string, number] | undefined;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });

  registerShutdownHandler(async (reason, exitCode) => {
    calls++;
    received = [reason, exitCode];
    await gate;
  });

  const first = requestShutdown('first', 42);
  const second = requestShutdown('second', 99);
  assert.equal(first, second);
  assert.equal(calls, 1);
  assert.deepEqual(received, ['first', 42]);
  release();
  await first;
});
