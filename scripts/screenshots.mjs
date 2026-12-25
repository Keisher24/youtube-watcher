// Take the README pictures again: `node scripts/screenshots.mjs`. Uses the demo, so no real video or AI answer is shown.
// Needs Google Chrome. Set CHROME to its path if it is not in the usual macOS place.
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createDemo} from '../demo/start.mjs';

const OUT = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'images');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'ytw-shots-'));
const app = await createDemo({dataDir: path.join(work, 'data'), delayMs: 1500});
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${path.join(work, 'chrome')}`, '--no-first-run', '--hide-scrollbars', await app.listen()], {stdio: ['ignore', 'ignore', 'pipe']});
try {
  const port = await new Promise((resolve, reject) => {
    let text = '';
    chrome.on('error', reject);
    chrome.stderr.on('data', chunk => { text += chunk; const found = text.match(/ws:\/\/127\.0\.0\.1:(\d+)/); if (found) resolve(found[1]); });
  });
  let page;
  while (!page) { await wait(100); page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(target => target.type === 'page'); }
  const socket = new WebSocket(page.webSocketDebuggerUrl), waiting = new Map(), problems = [];
  await new Promise(resolve => { socket.onopen = resolve; });
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id) { waiting.get(message.id)(message.result); waiting.delete(message.id); }
    else if (message.method === 'Runtime.exceptionThrown') problems.push(message.params.exceptionDetails.exception?.description);
  };
  let sent = 0;
  const send = (method, params = {}) => new Promise(resolve => { waiting.set(++sent, resolve); socket.send(JSON.stringify({id: sent, method, params})); });
  const run = async expression => (await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true})).result?.value;
  const until = async (expression, tries = 200) => { while (!await run(`Boolean(${expression})`)) { if (!tries--) throw Error(`Not found: ${expression}`); await wait(100); } };
  const click = async selector => { await until(`document.querySelector(${JSON.stringify(selector)})`); await run(`document.querySelector(${JSON.stringify(selector)}).click()`); };
  const save = async name => {
    // Pictures that are still loading, or a message that is fading out, would make each result different.
    await until(`[...document.images].filter(i => i.loading !== 'lazy').every(i => i.complete)`);
    await until(`!document.querySelector('#toast.show')`);
    await wait(400);
    await fs.writeFile(path.join(OUT, `${name}.png`), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
  };
  await fs.mkdir(OUT, {recursive: true});
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', {width: 1240, height: 780, deviceScaleFactor: 1.5, mobile: false});
  await click('[data-mode=playbook]');
  await until(`document.querySelector('#videoUrl').value`);
  await click('#submitRun');
  await until(`document.querySelector('.markdown a.ts')`);
  await run(`document.querySelector('.markdown h2:nth-of-type(2)').scrollIntoView()`);
  await save('notes');
  await run(`[...document.querySelectorAll('.markdown a.ts')].find(a => a.textContent === '01:32' || a.textContent === '01:28').click()`);
  await until(`document.querySelector('dialog img')`);
  await save('check-a-time');
  await click('dialog [data-close]');
  await click('[data-tab=ask]');
  await until(`document.querySelector('#askForm textarea')`);
  await run(`(() => { const box = document.querySelector('#askForm textarea'); box.value = 'Why is syncing not a backup?'; box.dispatchEvent(new Event('input', {bubbles: true})); box.form.requestSubmit(); })()`);
  await until(`document.querySelector('#resultBody .markdown a.ts, #resultBody a.ts')`);
  await run(`document.querySelector('[data-tab=ask]').scrollIntoView()`);
  await save('ask');
  if (problems.length) throw Error(problems.join('\n'));
  socket.close();
} finally {
  chrome.kill();
  await app.close();
  await wait(500);
  await fs.rm(work, {recursive: true, force: true, maxRetries: 5});
}
