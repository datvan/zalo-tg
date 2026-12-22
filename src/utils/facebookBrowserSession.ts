import { existsSync, mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import puppeteer, { type Browser, type Cookie } from 'puppeteer';
import { markHealth } from '../health.js';
import { dataPath, positiveEnv } from './paths.js';
import { readJson, writeJson } from './atomicJson.js';
import { sessionCheckErrors } from './sessionCheckErrors.js';

/**
 * Persistent Chrome profile that carries a real, logged-in Facebook session on disk — replaces
 * the previous approach of importing a hand-exported cookie JSON file, which went stale roughly
 * monthly and required a code change + redeploy every time (the file path was hardcoded per
 * export date). Login once via `scripts/login-facebook-profile.mjs`; Facebook then refreshes the
 * session itself as long as this profile keeps getting used, which the health-check below does.
 */
export const FB_PROFILE_DIR = process.env.FB_PROFILE_DIR?.trim() || dataPath('fb-profile');

/** Netscape-format cookie file yt-dlp's `--cookies` flag consumes. Kept fresh by
 * `refreshFacebookCookiesFile()`, exported from the same persistent-profile session. */
export const FB_NETSCAPE_COOKIES_PATH = process.env.FB_COOKIES_PATH?.trim()
  || dataPath('facebook-cookies.txt');

let browserPromise: Promise<Browser> | undefined;

export function facebookLaunchOptions(exists: (path: string) => boolean = existsSync) {
  const executablePath = [
    process.env.FB_CHROME_PATH?.trim(),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].find(candidate => candidate && exists(candidate));
  return {
    headless: true as const,
    userDataDir: FB_PROFILE_DIR,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required', '--disable-dev-shm-usage', '--restore-last-session'],
    ...(executablePath ? { executablePath } : {}),
  };
}

export async function launchFacebookWithFallback<T>(
  options: ReturnType<typeof facebookLaunchOptions>,
  launch: (options: ReturnType<typeof facebookLaunchOptions>) => Promise<T>,
): Promise<T> {
  if (!options.executablePath) return launch(options);
  try {
    return await launch(options);
  } catch {
    console.warn('[FacebookSession] Installed Chrome launch failed; trying Puppeteer default.');
    const { executablePath: _executablePath, ...defaultOptions } = options;
    return launch(defaultOptions);
  }
}

async function launchBrowser(): Promise<Browser> {
  const browser = await launchFacebookWithFallback(facebookLaunchOptions(), options => puppeteer.launch(options));
  browser.on('disconnected', () => { browserPromise = undefined; });
  return browser;
}

/** Shared singleton so every Facebook fallback download and the periodic session health-check
 * reuse one Chrome process against the profile directory. A profile's on-disk SingletonLock
 * rejects a second concurrent launch against the same userDataDir — relaunching per call (like
 * the old ephemeral-browser code did) would make concurrent Facebook downloads fight over the
 * lock. Reusing one browser and opening a page per call avoids that entirely. */
export async function getFacebookBrowser(): Promise<Browser> {
  if (!browserPromise) browserPromise = launchBrowser();
  try {
    return await browserPromise;
  } catch (err) {
    browserPromise = undefined;
    throw err;
  }
}

export function cookieToNetscapeRow(c: Pick<Cookie, 'name' | 'value' | 'domain' | 'path' | 'secure' | 'httpOnly' | 'expires' | 'session'>): string {
  const prefix = c.httpOnly ? '#HttpOnly_' : '';
  const includeSubdomains = c.domain.startsWith('.') ? 'TRUE' : 'FALSE';
  const secure = c.secure ? 'TRUE' : 'FALSE';
  const expiry = c.session || c.expires <= 0 ? '0' : String(Math.floor(c.expires));
  return [`${prefix}${c.domain}`, includeSubdomains, c.path || '/', secure, expiry, c.name, c.value].join('\t');
}

/** Exports the profile's current Facebook cookies to the Netscape file yt-dlp reads. Refuses to
 * overwrite a good file with an anonymous/logged-out session (no c_user/xs) — returns false in
 * that case, leaving whatever cookie file already exists on disk untouched. */
export async function refreshFacebookCookiesFile(): Promise<boolean> {
  const browser = await getFacebookBrowser();
  const cookies = (await browser.cookies()).filter(c => c.domain === 'facebook.com' || c.domain.endsWith('.facebook.com'));
  if (!cookies.some(c => c.name === 'c_user') || !cookies.some(c => c.name === 'xs')) return false;
  mkdirSync(path.dirname(FB_NETSCAPE_COOKIES_PATH), { recursive: true });
  const lines = ['# Netscape HTTP Cookie File', ...cookies.map(cookieToNetscapeRow)];
  writeFileSync(FB_NETSCAPE_COOKIES_PATH, `${lines.join('\n')}\n`, { mode: 0o600 });
  return true;
}

/** Builds a `Cookie: name=value; ...` header for Node-side `fetch()` calls (the CDN video/audio
 * downloads happen outside the page context, so the browser's own cookie jar doesn't apply). */
export async function facebookCookieHeader(): Promise<string> {
  const browser = await getFacebookBrowser();
  return (await browser.cookies())
    .filter(c => c.domain === 'facebook.com' || c.domain.endsWith('.facebook.com'))
    .map(c => `${c.name}=${c.value}`)
    .join('; ');
}

/** Earliest explicit expiry of Facebook login cookies; session-only cookies have no deadline. */
export function facebookSessionExpiresAt(cookies: Pick<Cookie, 'name' | 'domain' | 'expires' | 'session'>[]): string | undefined {
  const expiries = cookies.filter(c =>
    (c.domain === 'facebook.com' || c.domain.endsWith('.facebook.com'))
    && (c.name === 'c_user' || c.name === 'xs')
    && !c.session && Number.isFinite(c.expires) && c.expires > 0,
  ).map(c => c.expires * 1000);
  return expiries.length ? new Date(Math.min(...expiries)).toISOString() : undefined;
}

/** Facebook's logged-out homepage renders an email/password login form. */
export type FacebookSessionStatus = 'authenticated' | 'logged-out' | 'checkpoint' | 'unknown';
export function classifyFacebookSession(input: { url: string; hasLoginForm: boolean; hasLoginCookies: boolean; hasAuthenticatedUi: boolean }): FacebookSessionStatus {
  if (/checkpoint|challenge/i.test(input.url)) return 'checkpoint';
  if (input.hasLoginForm || !input.hasLoginCookies) return 'logged-out';
  return input.hasAuthenticatedUi ? 'authenticated' : 'unknown';
}
export async function checkFacebookSessionAlive(): Promise<{ alive: boolean; status: FacebookSessionStatus; reason?: string; expiresAt?: string }> {
  const browser = await getFacebookBrowser();
  const page = await browser.newPage();
  try {
    await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const state = await page.evaluate(() => ({
      hasLoginForm: Boolean(document.querySelector('input[name="email"], input[name="pass"]')),
      title: document.title,
    }));
    const cookies = (await browser.cookies()).filter(c => c.domain === 'facebook.com' || c.domain.endsWith('.facebook.com'));
    const status = classifyFacebookSession({ url: page.url(), hasLoginForm: state.hasLoginForm,
      hasLoginCookies: cookies.some(c => c.name === 'c_user') && cookies.some(c => c.name === 'xs'),
      hasAuthenticatedUi: Boolean(await page.$('[role="navigation"], a[href*="/me/"], [aria-label="Your profile"]')) });
    return { alive: status === 'authenticated', status, reason: status === 'authenticated' ? undefined : `Facebook session: ${status}`, expiresAt: facebookSessionExpiresAt(cookies) };
  } finally {
    await page.close().catch(() => undefined);
  }
}

const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60_000; // 6h — frequent enough to catch a dead session fast, cheap enough to not matter.
const ALERT_COOLDOWN_MS = 12 * 60 * 60_000; // avoid re-alerting every 6h while the operator hasn't fixed it yet.
let lastAlertAt = 0;
let lastExpiryAlertAt = 0;
const EXPIRY_WARNING_MS = 24 * 60 * 60_000;

/** Runs immediately and then on an interval: confirms the persistent profile's Facebook session
 * still works, keeps yt-dlp's cookie file fresh while it does, and calls `onSessionDead` (rate
 * limited) the moment it stops working — the whole point being to replace "found out a video
 * silently failed" with an explicit, immediate alert. */
export function startFacebookSessionWatchdog(onSessionDead: (reason: string) => void | Promise<unknown>, onSessionExpiring?: (expiresAt: string) => void | Promise<unknown>): () => void {
  const alertPath = dataPath('facebook-alert-cooldown.json');
  const previous = readJson(alertPath, () => ({ lastAlertAt: 0, lastExpiryAlertAt: 0 }));
  lastAlertAt = previous.lastAlertAt; lastExpiryAlertAt = previous.lastExpiryAlertAt;
  const persistAlerts = () => writeJson(alertPath, { lastAlertAt, lastExpiryAlertAt });
  let stopped = false;
  let running = false;
  const checkErrors = sessionCheckErrors('Facebook', onSessionDead);
  const run = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const result = await checkFacebookSessionAlive();
      if (stopped) return;
      markHealth({ fbSessionStatus: result.status });
      if (result.status === 'unknown') { await checkErrors.fail().catch(e => console.warn('[FacebookSession] alert failed:', e)); return; }
      if (result.alive) {
        if (!await refreshFacebookCookiesFile()) throw new Error('Facebook cookie export refused: login cookies missing');
        checkErrors.reset();
        markHealth({ fbSessionOk: true, fbSessionCheckedAt: new Date().toISOString(), fbSessionError: undefined, fbSessionExpiresAt: result.expiresAt });
        const now = Date.now();
        const remaining = result.expiresAt ? Date.parse(result.expiresAt) - now : Infinity;
        if (onSessionExpiring && result.expiresAt && remaining > 0 && remaining < EXPIRY_WARNING_MS && now - lastExpiryAlertAt > ALERT_COOLDOWN_MS) {
          try { await onSessionExpiring(result.expiresAt); lastExpiryAlertAt = now; persistAlerts(); }
          catch (e) { console.warn('[FacebookSession] alert failed:', e); }
        }
        return;
      }
      markHealth({ fbSessionOk: false, fbSessionCheckedAt: new Date().toISOString(), fbSessionError: result.reason });
      checkErrors.reset();
      console.warn(`[FacebookSession] session dead: ${result.reason}`);
      const now = Date.now();
      if (now - lastAlertAt > ALERT_COOLDOWN_MS) {
        try { await onSessionDead(result.reason ?? 'unknown'); lastAlertAt = now; persistAlerts(); }
        catch (e) { console.warn('[FacebookSession] alert failed:', e); }
      }
    } catch (err) {
      markHealth({ fbSessionOk: false, fbSessionCheckedAt: new Date().toISOString(), fbSessionError: err instanceof Error ? err.message : String(err) });
      console.warn('[FacebookSession] check/export failed:', err);
      if (!stopped) await checkErrors.fail().catch(e => console.warn('[FacebookSession] alert failed:', e));
    } finally { running = false; }
  };
  void run();
  const timer = setInterval(run, positiveEnv('FB_SESSION_CHECK_INTERVAL_MS', DEFAULT_CHECK_INTERVAL_MS));
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}

export async function closeFacebookBrowser(): Promise<void> {
  const pending = browserPromise;
  browserPromise = undefined;
  if (pending) await (await pending).close();
}
