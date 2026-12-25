import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createDemo, DEMO_URL} from '../demo/start.mjs';
import {NOTES} from '../demo/answers.mjs';
import {MODES} from '../src/domain.mjs';

async function demo(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ytw-demo-'));
  const app = await createDemo({dataDir, delayMs: 0, ...options});
  t.after(async () => { await app.close(); await fs.rm(dataDir, {recursive: true, force: true}); });
  const post = (route, body = {}) => app.dispatch(route, 'POST', body);
  const settled = async (id, questions = 0) => {
    for (let i = 0; i < 600; i++) {
      const run = (await app.dispatch(`/api/runs/${id}`)).body;
      if (![run, ...run.questions].some(r => ['queued', 'running'].includes(r.status)) && run.questions.length >= questions) return run;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('The demo run did not finish.');
  };
  const start = async (extra = {}) => {
    const created = await post('/api/runs', {url: DEMO_URL, modes: ['summary', 'playbook'], engine: 'local', analysis: 'claude', ...extra});
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return settled(created.body.id);
  };
  return {app, dataDir, post, settled, start};
}

test('the demo runs the sample video, a rerun with the other provider and a question without any AI', async t => {
  const {app, post, settled, start} = await demo(t);
  const boot = (await app.dispatch('/api/bootstrap')).body;
  assert.equal(boot.demo.url, DEMO_URL);
  const run = await start();
  assert.equal(run.status, 'completed', run.error);
  assert.equal(run.title, 'The 3-2-1 backup rule');
  assert.match(run.content, /^> \*\*Demo\.\*\*.*No AI was used/);
  assert.match(run.content, /^## Summary$[\s\S]*^## Playbook$/m);
  assert.equal(run.frames.length, 7);
  assert.equal((await app.dispatch(`/api/runs/${run.id}/frame?index=6`)).status, 200);
  assert.equal(run.timings.inputTokens, undefined, 'no usage is made up');

  const other = await settled((await post(`/api/runs/${run.id}/regenerate`, {analysis: 'codex'})).body.id);
  assert.equal(other.status, 'completed', other.error);
  assert.equal(other.timings.evidenceReused, true);
  assert.equal(other.content, run.content);

  await post(`/api/runs/${run.id}/ask`, {question: 'Why is syncing not a backup?', analysis: 'codex'});
  const [question] = (await settled(run.id, 1)).questions;
  assert.equal(question.status, 'completed', question.error);
  assert.match(question.content, /No AI was used[\s\S]*syncing is not a backup[\s\S]*<!--frame:6-->/);
});

test('every time and frame in the prepared notes exists in the sample', async t => {
  const {start} = await demo(t);
  assert.deepEqual(Object.keys(NOTES).sort(), MODES.map(mode => mode.name).sort());
  const run = await start({modes: MODES.map(mode => mode.id), analysis: 'codex'});
  assert.equal(run.status, 'completed', run.error);
  assert.ok(run.citations.total > 10);
  assert.deepEqual(run.citations.unmatched, []);
  for (const [, number] of run.content.matchAll(/<!--frame:(\d+)-->/g)) assert.ok(run.frames[number - 1]);
  assert.equal(run.skill.name, 'backup-check');
});

test('a failed AI request in the demo keeps the evidence and only repeats the AI step', async t => {
  const {post, settled, start} = await demo(t, {failOnce: true});
  const run = await start();
  assert.equal(run.status, 'failed');
  assert.match(run.error, /on purpose/);
  assert.equal(run.phase, 'analyze');
  await post(`/api/runs/${run.id}/resume`);
  const again = await settled(run.id);
  assert.equal(again.status, 'completed', again.error);
  assert.equal(again.timings.evidenceReused, true);
});

test('the demo refuses anything but its sample instead of pretending to process it', async t => {
  const {start} = await demo(t);
  for (const other of [{url: 'https://youtu.be/dQw4w9WgXcQ'}, {kind: 'short-form', url: 'https://www.tiktok.com/@a/video/7000000000000000000'}, {start: '0:10'}, {detail: 'transcript'}]) {
    const run = await start(other);
    assert.equal(run.status, 'failed');
    assert.match(run.error, /The demo (?:only knows|uses evidence)/);
  }
});

test('the committed sample evidence is intact and has no private paths', async () => {
  const folder = new URL('../demo/evidence/', import.meta.url);
  const manifest = JSON.parse(await fs.readFile(new URL('manifest.json', folder), 'utf8'));
  for (const item of manifest.frames.items) assert.equal(createHash('sha256').update(await fs.readFile(new URL(item.path, folder))).digest('hex'), item.sha256);
  for (const file of ['manifest.json', 'report.md']) assert.doesNotMatch(await fs.readFile(new URL(file, folder), 'utf8'), /\/Users\/|\/private\/|\/var\/|\/tmp\//);
});
