// Run with node tests/ui-smoke.mjs and Playwright on NODE_PATH.
// Optionally set CHROME_PATH for a system browser and SHOTS for screenshots.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../src/server.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-ui-'));
const jobs = [];
const app = await createApp({
  dataDir, homeDir: dataDir,
  getStatus: async () => ({local: {ready: true, whisperxReady: true}}),
  lookupTitle: async () => {},
  runProcess: async job => {
    jobs.push(job);
    return {code: 0, report: '# watch: video report\n- **Title:** Example video\n\n## Transcript\nSample.'};
  },
  synthesize: async () => '## Key points\n\nA sample lesson at [00:10].'
});
let browser;
try {
  const url = await app.listen();
  browser = await chromium.launch({executablePath: process.env.CHROME_PATH});
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', res => {
    if (res.url().includes('/api/') && !res.ok()) errors.push(res.status() + ' ' + res.url());
  });
  await page.route('https://**', route => route.abort());
  await page.route('**/api/bootstrap', async route => {
    const response = await route.fetch();
    const json = await response.json();
    for (const provider of json.providers) Object.assign(provider, {connection: 'connected', available: true});
    json.obsidian = {vault: '/Example', folders: ['Learning']};
    await route.fulfill({response, json});
  });
  const click = selector => page.locator(selector).click();
  async function shot(name, width, height) {
    await page.setViewportSize({width, height});
    await page.mouse.move(0, 0);
    assert.equal(await page.locator('.shell').count(), 1);
    await page.evaluate(() => { document.querySelector('.scroll').scrollTop = 0; });
    assert.ok(await page.evaluate(() => [document.documentElement, document.querySelector('.scroll')]
      .every(el => el.scrollWidth <= el.clientWidth)), name);
    // Only the content area may scroll, never the window.
    assert.ok(await page.evaluate(() => {
      window.scrollTo(0, 500);
      return window.scrollY === 0 && document.documentElement.scrollHeight <= innerHeight;
    }), name + ' window stays put');
    if (process.env.SHOTS) {
      await page.waitForTimeout(300);
      await page.screenshot({path: path.join(process.env.SHOTS, name + '.png'), fullPage: true, animations: 'disabled'});
    }
  }
  await page.goto(url);
  await page.waitForSelector('#createForm');
  const favicon = await page.locator('link[rel=icon]').getAttribute('href');
  assert.equal(favicon, '/icon.svg');
  const brand = page.locator('.brand-mark');
  assert.ok(await brand.isVisible());
  assert.ok(await brand.evaluate(async (element, href) => {
    const image = new Image();
    image.src = href;
    await image.decode();
    return image.naturalWidth > 0 && getComputedStyle(element).backgroundImage.includes(image.src);
  }, favicon));
  for (const theme of ['light', 'dark']) {
    await click('button[data-theme=' + theme + ']');
    assert.ok(await page.evaluate(() => {
      const probe = document.body.appendChild(document.createElement('i'));
      probe.style.color = 'var(--surface)';
      const expected = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(document.querySelector('.mode[aria-pressed=false]')).backgroundColor === expected;
    }), theme + ' applies at once');
    await shot(theme + '-desktop', 1440, 900);
    await shot(theme + '-tablet', 768, 1024);
    await shot(theme + '-mobile', 390, 844);
  }
  await click('button[data-theme=light]');
  await shot('compact', 1024, 768);
  assert.ok(await page.evaluate(() => {
    const area = document.querySelector('.scroll');
    area.scrollTop = 200;
    const moved = area.scrollTop > 0;
    area.scrollTop = 0;
    return moved;
  }), 'content scrolls');
  await click('#toggleNav');
  assert.equal(await page.isVisible('.sidebar'), false);
  await click('#toggleNav');
  await page.fill('#videoUrl', 'https://youtu.be/dQw4w9WgXcQ');
  await page.fill('#goal', 'Learn the basics');
  await click('[data-mode=teach]');
  await click('[data-provider=claude]');
  await page.keyboard.press('ArrowLeft');
  await click('[data-output=obsidian]');
  await click('.destinations label');
  await click('[data-output=chat]');
  await click('.side summary');
  await click('#noAi');
  assert.equal(await page.isVisible('#newModel'), false);
  await click('#noAi');
  await click('[data-provider=codex]');
  await click('#submitRun');
  await page.waitForSelector('#exportOutput');
  assert.equal(jobs[0].analysis, 'codex');
  assert.equal(jobs[0].goal, 'Learn the basics');
  assert.deepEqual(jobs[0].modes, ['summary', 'teach']);
  await shot('result', 1440, 900);
  await shot('result-mobile', 390, 844);
  await click('[data-page=shortForm]');
  await shot('clip-mobile', 390, 844);
  await shot('clip', 1440, 900);
  await page.fill('#shortFormUrl', 'https://www.instagram.com/reel/abc_123/');
  await click('#shortForm .primary');
  await page.waitForSelector('#exportOutput');
  assert.deepEqual(jobs[1].modes, ['short-form']);
  await page.waitForSelector('#resultBody .markdown');
  await click('#back');
  await page.locator('.row .pill.warn').first().waitFor({state: 'hidden'});
  await click('[data-source=shortForm]');
  assert.equal(await page.locator('.row').count(), 1);
  await click('[data-source=all]');
  assert.equal(await page.locator('.row').count(), 2);
  await shot('library', 1440, 900);
  await shot('library-mobile', 390, 844);
  await page.fill('#librarySearch', 'missing');
  await page.waitForSelector('.empty');
  await click('[data-page=settings]');
  await shot('settings-mobile', 390, 844);
  await shot('settings', 1440, 900);
  assert.deepEqual(errors, []);
  console.log('UI smoke checks passed');
} finally {
  await browser?.close();
  await app.close();
  await fs.rm(dataDir, {recursive: true, force: true});
}
