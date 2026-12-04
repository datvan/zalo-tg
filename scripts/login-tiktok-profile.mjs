import { spawn } from 'node:child_process';
import readline from 'node:readline/promises';
import puppeteer from 'puppeteer';
import { TIKTOK_PROFILE_DIR, checkTikTokSession, exportTikTokCookies, tikTokLaunchOptions } from '../dist/utils/tiktokBrowserSession.js';

const options = tikTokLaunchOptions(true);
console.log(`[login-tiktok-profile] Using profile: ${TIKTOK_PROFILE_DIR}`);
const chrome = spawn(options.executablePath, [`--user-data-dir=${TIKTOK_PROFILE_DIR}`, 'https://www.tiktok.com/login'], { stdio: 'ignore' });
await new Promise((resolve, reject) => { chrome.once('spawn', resolve); chrome.once('error', reject); });
console.log('Log in to TikTok, then close all Chrome windows using this profile.');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
try { await rl.question('Press Enter after closing Chrome... '); } finally { rl.close(); }

const browser = await puppeteer.launch(options);
let result;
try { result = await checkTikTokSession(browser); } finally { await browser.close(); }
if (result.status !== 'authenticated' || !exportTikTokCookies(result.cookies)) {
  console.error('[login-tiktok-profile] Login not confirmed; existing cookie file preserved.');
  process.exitCode = 1;
} else console.log('[login-tiktok-profile] Login confirmed; cookies exported.');
