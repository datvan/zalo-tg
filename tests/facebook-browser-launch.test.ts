import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FB_PROFILE_DIR, facebookLaunchOptions, launchFacebookWithFallback } from '../src/utils/facebookBrowserSession.js';

const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const chromeX86 = 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe';

test('Facebook selects the first existing Chrome candidate', () => {
  const previous = process.env.FB_CHROME_PATH;
  try {
    process.env.FB_CHROME_PATH = '  custom-chrome  ';
    assert.equal(facebookLaunchOptions(() => true).executablePath, 'custom-chrome');
    assert.equal(facebookLaunchOptions(p => p === chrome || p === chromeX86).executablePath, chrome);
    assert.equal(facebookLaunchOptions(p => p === chromeX86).executablePath, chromeX86);
    const options = facebookLaunchOptions(() => false);
    assert.equal('executablePath' in options, false);
    assert.equal(options.headless, true);
    assert.equal(options.userDataDir, FB_PROFILE_DIR);
    assert.deepEqual(options.args, ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required', '--disable-dev-shm-usage', '--restore-last-session']);
  } finally {
    if (previous === undefined) delete process.env.FB_CHROME_PATH;
    else process.env.FB_CHROME_PATH = previous;
  }
});

test('failed installed Chrome launch retries once with Puppeteer default', async () => {
  const options = { ...facebookLaunchOptions(() => false), executablePath: chrome };
  const calls: typeof options[] = [];
  const result = await launchFacebookWithFallback(options, async received => {
    calls.push(received as typeof options);
    if (calls.length === 1) throw new Error('installed launch failed');
    return 'browser';
  });
  assert.equal(result, 'browser');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].executablePath, chrome);
  assert.equal('executablePath' in calls[1], false);
  assert.deepEqual(calls[1], facebookLaunchOptions(() => false));
});

test('fallback propagates the final error and does not retry a default-only launch', async () => {
  const secondError = new Error('default launch failed');
  let calls = 0;
  await assert.rejects(launchFacebookWithFallback({ ...facebookLaunchOptions(() => false), executablePath: chrome }, async () => {
    if (++calls === 1) throw new Error('installed launch failed');
    throw secondError;
  }), error => error === secondError);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(launchFacebookWithFallback(facebookLaunchOptions(() => false), async () => {
    calls++;
    throw secondError;
  }), error => error === secondError);
  assert.equal(calls, 1);
});
