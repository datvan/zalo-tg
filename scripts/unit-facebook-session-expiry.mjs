import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';

const originalCwd = process.cwd();
const temp = mkdtempSync(path.join(os.tmpdir(), 'zalo-tg-fb-expiry-'));
const originalLaunch = puppeteer.launch;
const originalSetInterval = globalThis.setInterval;
const originalNow = Date.now;
try {
  process.env.DATA_DIR = temp;
  process.env.FB_COOKIES_PATH = path.join(temp, 'cookies.txt');
  process.chdir(temp); // Importing health must not modify the running bridge's health file.
  const session = await import('../dist/utils/facebookBrowserSession.js');
  const day = 24 * 60 * 60_000;
  const now = Date.now();
  Date.now = () => now;
  const cookie = (name, remaining, extra = {}) => ({
    name, domain: '.facebook.com', expires: (now + remaining) / 1000,
    session: false, value: 'test', path: '/', secure: true, httpOnly: true, ...extra,
  });
  assert.equal(session.facebookSessionExpiresAt([
    cookie('c_user', 3 * day), cookie('xs', day / 2), cookie('other', 1000),
    cookie('xs', 1000, { domain: '.example.com' }),
  ]), new Date(now + day / 2).toISOString());
  assert.equal(session.facebookSessionExpiresAt([
    cookie('xs', 1000, { session: true }), cookie('c_user', 1000, { expires: -1 }),
    cookie('xs', 1000, { expires: NaN }),
  ]), undefined);

  let cookies = [cookie('c_user', 3 * day), cookie('xs', day)];
  let loginForm = false;
  let unknown = false;
  const page = { url: () => 'https://facebook.com/', $: async () => unknown ? null : ({}), goto: async () => {}, evaluate: async () => ({ hasLoginForm: loginForm, title: 'Facebook' }), close: async () => {} };
  puppeteer.launch = async () => ({
    on() {}, newPage: async () => page, cookies: async () => cookies,
  });
  let tick;
  globalThis.setInterval = callback => { tick = callback; return { unref() {} }; };
  const warnings = [];
  const dead = [];
  session.startFacebookSessionWatchdog(reason => dead.push(reason), expiry => warnings.push(expiry));
  // Drain the immediate asynchronous check before driving the captured timer.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warnings.length, 0, 'exactly 24 hours must not warn');
  cookies = [cookie('c_user', 3 * day), cookie('xs', 3 * day)];
  await tick();
  assert.equal(warnings.length, 0, 'more than 24 hours must not warn');
  cookies = [cookie('c_user', 1000, { session: true, expires: -1 }), cookie('xs', 1000, { session: true, expires: -1 })];
  await tick();
  assert.equal(warnings.length, 0, 'unknown session expiry must not warn');
  cookies = [cookie('c_user', 3 * day), cookie('xs', day - 1000)];
  await tick();
  assert.deepEqual(warnings, [new Date(now + day - 1000).toISOString()]);
  await tick();
  assert.equal(warnings.length, 1, '30-minute checks must not repeat the warning during cooldown');
  Date.now = () => now + 13 * 60 * 60_000;
  await tick();
  assert.equal(warnings.length, 2, 'remind after the 12-hour cooldown');
  Date.now = () => now;
  cookies = [cookie('c_user', -1000), cookie('xs', -1000)];
  await tick();
  assert.equal(warnings.length, 2, 'expired cookies must not produce an advance warning');
  loginForm = true;
  await tick();
  assert.equal(dead.length, 1, 'existing dead-session alert must still work');
  assert.equal(warnings.length, 2);
  loginForm = false; unknown = true;
  await tick(); await tick();
  assert.equal(dead.length, 1);
  await tick(); await tick();
  assert.equal(dead.length, 2, 'unknown state alerts once after three checks');
  assert.match(dead[1], /health check failed/);
  console.log('Facebook cookie expiry and watchdog alert checks ok');
} finally {
  puppeteer.launch = originalLaunch;
  globalThis.setInterval = originalSetInterval;
  Date.now = originalNow;
  process.chdir(originalCwd);
  rmSync(temp, { recursive: true, force: true });
}
