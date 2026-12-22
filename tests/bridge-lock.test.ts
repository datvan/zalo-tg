import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { bridgeLockName } from '../src/utils/bridgeLock.js';

const root = path.resolve('tests');
function child(file: string, dir: string): ChildProcess {
  return fork(file, file.includes('bridge-lock-child') ? [dir] : [], {
    execArgv: ['--import', 'tsx'], env: { ...process.env, DATA_DIR: dir },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}
async function message(child: ChildProcess, expected: string): Promise<void> {
  await Promise.race([
    new Promise<void>((resolve, reject) => {
      child.on('message', value => { if (value === expected) resolve(); });
      child.once('exit', code => reject(new Error(`child exited before ${expected}: ${code}`)));
    }),
    delay(10_000, undefined, { ref: false }).then(() => { throw new Error(`timed out waiting for ${expected}`); }),
  ]);
}
async function standby(child: ChildProcess): Promise<void> {
  await Promise.race([
    new Promise<void>((resolve, reject) => {
      child.stdout!.on('data', chunk => { if (String(chunk).includes('standby')) resolve(); });
      child.once('exit', code => reject(new Error(`entry exited before standby: ${code}`)));
    }),
    delay(10_000, undefined, { ref: false }).then(() => { throw new Error('timed out waiting for standby'); }),
  ]);
}

test('real processes serialize ownership, take over, and stop cleanly in standby', async () => {
  const dir = mkdtempSync(path.join(root, 'bridge-lock-test-'));
  const children: ChildProcess[] = [];
  const launch = (file: string) => { const p = child(file, dir); children.push(p); return p; };
  try {
    assert.equal(bridgeLockName(dir), bridgeLockName(path.join(dir, '.')));
    const holder = launch('tests/fixtures/bridge-lock-child.ts');
    await message(holder, 'acquired');
    const info = JSON.parse(readFileSync(path.join(dir, 'bridge-lock.json'), 'utf8'));
    assert.equal(info.pid, holder.pid);
    assert.ok(Number.isFinite(Date.parse(info.processStartedAt)));
    unlinkSync(path.join(dir, 'bridge-lock.json'));
    const entry = launch('src/index.ts');
    await standby(entry);
    const next = launch('tests/fixtures/bridge-lock-child.ts');
    await message(next, 'standby');
    await delay(2300);
    assert.equal(next.exitCode, null);
    assert.equal(entry.exitCode, null);
    assert.equal(existsSync(path.join(dir, 'health.json')), false);
    assert.equal(existsSync(path.join(dir, 'bridge-lock.json')), false);
    const entryExit = once(entry, 'exit');
    entry.send!('shutdown');
    assert.deepEqual(await entryExit, [0, null]);
    if (process.platform !== 'win32') {
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        const waiting = launch('src/index.ts');
        await standby(waiting);
        const exited = once(waiting, 'exit');
        waiting.kill(signal);
        assert.deepEqual(await exited, [0, null]);
      }
    }
    const acquired = message(next, 'acquired');
    const holderExit = once(holder, 'exit');
    holder.kill('SIGKILL');
    await holderExit;
    await acquired;
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'bridge-lock.json'), 'utf8')).pid, next.pid);
  } finally {
    await Promise.all(children.filter(p => p.exitCode === null && p.signalCode === null).map(async p => {
      const exited = once(p, 'exit'); p.kill('SIGKILL'); await exited;
    }));
    rmSync(dir, { recursive: true, force: true });
  }
});
