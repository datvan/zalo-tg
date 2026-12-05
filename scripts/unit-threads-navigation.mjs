import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-navigation-'));
process.env.DATA_DIR = path.join(dir, 'data');
const canonical = 'https://www.threads.com/@creator/post/Target123';
const bytes = 'synthetic-video';
const sockets = new Set();
let base;
let pending = 0;
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/pending')) { pending++; return; }
  if (req.url === '/target.mp4') { res.writeHead(200, { 'content-type': 'video/mp4' }); res.end(bytes); return; }
  const video = `${base}/target.mp4`;
  const metadata = JSON.stringify({ post: { pk: '123', id: '123_1', code: 'Target123', media_type: 2, has_audio: false, video_versions: [{ url: video }] } });
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<html><body><script>for(let i=0;i<3;i++) fetch('/pending?'+i)</script>${req.url === '/missing' ? '' : `<video src="${video}" style="width:240px;height:430px"></video>`}<script type="application/json">${metadata}</script></body></html>`);
});
server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
const originalLaunch = puppeteer.launch;
let browser;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await originalLaunch.call(puppeteer, { headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const oldNavigation = assert.rejects(page.goto(base + '/', { waitUntil: 'networkidle2', timeout: 1200 }), /Navigation timeout of 1200 ms exceeded/);
  await page.waitForSelector('video');
  assert.equal(await page.$eval('video', el => !!el.src && el.getBoundingClientRect().width > 0), true);
  await oldNavigation;
  assert.ok(pending >= 3, 'three background requests remain pending');
  console.log('old networkidle2: timeout at 1200ms with target visible and three requests pending');
  await page.goto(base + '/', { waitUntil: 'domcontentloaded', timeout: 1200 });
  assert.equal(await page.$eval('video', el => !!el.src), true);
  console.log('domcontentloaded: target visible');
  await browser.close();
  browser = undefined;

  const { downloadThreadsViaBrowser } = await import('../dist/utils/threadsBrowserFallback.js');
  let route = '/';
  puppeteer.launch = async options => {
    const instance = await originalLaunch.call(puppeteer, { ...options, userDataDir: path.join(dir, 'profile') });
    const newPage = instance.newPage.bind(instance);
    instance.newPage = async () => {
      const p = await newPage();
      const goto = p.goto.bind(p);
      p.goto = (url, options) => {
        assert.equal(url, canonical);
        assert.equal(options.timeout, 60000);
        return goto(route === 'failure' ? 'http://127.0.0.1:1/' : base + route, { ...options, timeout: 1200 });
      };
      p.url = () => canonical;
      return p;
    };
    return instance;
  };
  const output = path.join(dir, 'output.mp4');
  assert.deepEqual(await downloadThreadsViaBrowser(canonical, output), { sourceAudio: false });
  assert.equal(fs.readFileSync(output, 'utf8'), bytes);
  console.log('actual downloader: target and ownership/audio verified');
  route = 'failure';
  await assert.rejects(downloadThreadsViaBrowser(canonical, output), /ERR_UNSAFE_PORT/);
  console.log('actual downloader: navigation failure propagated');
  route = '/missing';
  await assert.rejects(downloadThreadsViaBrowser(canonical, output), /could not find target video/);
  console.log('actual downloader: missing target rejected');
} finally {
  puppeteer.launch = originalLaunch;
  if (browser) await browser.close();
  for (const socket of sockets) socket.destroy();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
}
