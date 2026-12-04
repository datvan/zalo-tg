import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { randomUUID } from 'crypto';
import path from 'path';
import puppeteer, { type Browser, type Cookie } from 'puppeteer';
import { cookieToNetscapeRow } from './facebookBrowserSession.js';
import { dataPath, positiveEnv } from './paths.js';
import { readJson, writeJson } from './atomicJson.js';
import { sessionCheckErrors } from './sessionCheckErrors.js';

export const TIKTOK_PROFILE_DIR = process.env.TIKTOK_PROFILE_DIR?.trim() || dataPath('tiktok-login-manual');
export const TIKTOK_COOKIES_PATH = process.env.TIKTOK_COOKIES_PATH?.trim() || dataPath('tiktok-cookies.txt');
let browserPromise: Promise<Browser> | undefined;

export function tikTokLaunchOptions(headless: boolean) {
  const executablePath = [process.env.TIKTOK_CHROME_PATH?.trim(), 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe']
    .find(candidate => candidate && existsSync(candidate));
  if (!executablePath) throw new Error('Installed Chrome not found; set TIKTOK_CHROME_PATH');
  return {
    headless, userDataDir: TIKTOK_PROFILE_DIR, executablePath,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      ...(process.platform === 'win32' ? [] : ['--no-sandbox', '--disable-setuid-sandbox']),
      '--disable-blink-features=AutomationControlled', '--autoplay-policy=no-user-gesture-required', '--disable-dev-shm-usage',
    ],
  };
}

export async function getTikTokBrowser(): Promise<Browser> {
  if (!browserPromise) browserPromise = puppeteer.launch(tikTokLaunchOptions(true))
    .then(browser => { browser.on('disconnected', () => { browserPromise = undefined; }); return browser; });
  try { return await browserPromise; } catch (error) { browserPromise = undefined; throw error; }
}

function loginCookie(cookies: Cookie[]): Cookie | undefined {
  return cookies.find(c => (c.domain === 'tiktok.com' || c.domain.endsWith('.tiktok.com'))
    && c.name === 'sessionid' && c.value && (c.session || (Number.isFinite(c.expires) && c.expires * 1000 > Date.now())));
}

export async function checkTikTokSession(browser: Browser): Promise<{ status: 'authenticated' | 'logged-out' | 'unknown'; cookies: Cookie[]; expiresAt?: string }> {
  const cookies = (await browser.cookies()).filter(c => c.domain === 'tiktok.com' || c.domain.endsWith('.tiktok.com'));
  const cookie = loginCookie(cookies);
  const expiresAt = cookie && !cookie.session && Number.isFinite(cookie.expires) && cookie.expires > 0 ? new Date(cookie.expires * 1000).toISOString() : undefined;
  return { status: cookie ? 'authenticated' : 'logged-out', cookies, expiresAt };
}

export function exportTikTokCookies(cookies: Cookie[]): boolean {
  if (!loginCookie(cookies)) return false;
  mkdirSync(path.dirname(TIKTOK_COOKIES_PATH), { recursive: true });
  const temp = `${TIKTOK_COOKIES_PATH}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `# Netscape HTTP Cookie File\n${cookies.filter(c => c.domain === 'tiktok.com' || c.domain.endsWith('.tiktok.com')).map(cookieToNetscapeRow).join('\n')}\n`, { mode: 0o600 });
    renameSync(temp, TIKTOK_COOKIES_PATH);
  } finally { try { unlinkSync(temp); } catch {} }
  return true;
}

export function startTikTokSessionWatchdog(alert: (reason: string) => void | Promise<unknown>, expiring: (expiresAt: string) => void | Promise<unknown>): () => void {
  const file = dataPath('tiktok-alert-cooldown.json');
  const previous = readJson(file, () => ({ lastAlertAt: 0, lastExpiryAlertAt: 0 }));
  let { lastAlertAt, lastExpiryAlertAt } = previous;
  const errors = sessionCheckErrors('TikTok', alert);
  let stopped = false;
  let running = false;
  const run = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const browser = await getTikTokBrowser();
      let result;
      try { result = await checkTikTokSession(browser); }
      finally { await closeTikTokBrowser(); }
      if (stopped) return;
      if (result.status === 'unknown') { await errors.fail().catch(e => console.warn('[TikTokSession] alert failed:', e)); return; }
      if (result.status === 'authenticated' && !exportTikTokCookies(result.cookies)) throw new Error('TikTok cookie export refused');
      errors.reset();
      const now = Date.now();
      if (result.status === 'logged-out' && (!lastAlertAt || now - lastAlertAt >= 12 * 60 * 60_000)) {
        try { await alert('TikTok session logged out'); lastAlertAt = now; writeJson(file, { lastAlertAt, lastExpiryAlertAt }); }
        catch (e) { console.warn('[TikTokSession] alert failed:', e); }
      } else if (result.status === 'authenticated' && result.expiresAt && Date.parse(result.expiresAt) - now > 0 && Date.parse(result.expiresAt) - now < 24 * 60 * 60_000 && (!lastExpiryAlertAt || now - lastExpiryAlertAt >= 12 * 60 * 60_000)) {
        try { await expiring(result.expiresAt); lastExpiryAlertAt = now; writeJson(file, { lastAlertAt, lastExpiryAlertAt }); }
        catch (e) { console.warn('[TikTokSession] alert failed:', e); }
      }
    } catch (error) {
      console.warn('[TikTokSession] check/export failed:', error);
      if (!stopped) await errors.fail().catch(e => console.warn('[TikTokSession] alert failed:', e));
    } finally { running = false; }
  };
  void run();
  const timer = setInterval(run, positiveEnv('TIKTOK_SESSION_CHECK_INTERVAL_MS', 6 * 60 * 60_000));
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}

export async function closeTikTokBrowser(): Promise<void> {
  const pending = browserPromise; browserPromise = undefined;
  if (pending) await (await pending).close();
}
