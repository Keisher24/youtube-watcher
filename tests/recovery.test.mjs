// The queue, shutdown and resume behaviour when saving fails or the app stops part-way.
import test from 'node:test';
import assert from 'node:assert/strict';
import nodeFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import readline from 'node:readline';
import {createApp} from '../src/server.mjs';

const input = {url: 'https://youtu.be/dQw4w9WgXcQ', engine: 'local', analysis: 'claude', modes: ['summary'], prompts: []};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, check) {
  for (let i = 0; i < 200; i++) { const value = await read(); if (check(value)) return value; await wait(10); }
  throw Error('Timed out: ' + JSON.stringify(await read()));
}
// A disk whose writes fail while `disk.broken` is true.
function disk() {
  const state = {broken: false};
  state.fs = {...nodeFs, open: async (file, flags, ...rest) => {
    if (state.broken && flags === 'wx') throw Object.assign(Error('no space'), {code: 'ENOSPC'});
    return nodeFs.open(file, flags, ...rest);
  }};
  return state;
}
async function harness(t, options = {}) {
  const dataDir = await nodeFs.mkdtemp(path.join(os.tmpdir(), 'watcher-recovery-'));
  const calls = {evidence: 0, ai: 0};
  const drive = disk();
  const defaults = {
    dataDir, homeDir: dataDir, storage: {fs: drive.fs, retryMs: 20, lockWaitMs: 0},
    runProcess: async () => { calls.evidence++; return {code: 0, report: '# Evidence'}; },
    synthesize: async () => { calls.ai++; return '## Notes'; }
  };
  const apps = [];
  const start = async (more = {}) => {
    const app = await createApp({...defaults, ...options, ...more});
    apps.push(app);
    return {close: app.close, request: (route, method, body) => app.dispatch('/api' + route, method, body)};
  };
  t.after(async () => {
    drive.broken = false;
    for (const app of apps) await app.close();
    await nodeFs.rm(dataDir, {recursive: true, force: true});
  });
  return {dataDir, calls, drive, start};
}
const statusIs = (app, id, status) => until(() => app.request('/runs/' + id), r => r.body.status === status);
// Resolves `entered` when called, then waits until the run is aborted.
function hanging() {
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  return {started, step: async (job, {signal}) => {
    entered();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Error('stopped')), {once: true}));
  }};
}

test('a run that cannot be saved is refused and leaves nothing behind', async t => {
  const h = await harness(t);
  const app = await h.start();
  h.drive.broken = true;
  const refused = await app.request('/runs', 'POST', input);
  assert.equal(refused.status, 503);
  assert.match(refused.body.error, /disk is full.*was not started/);
  assert.deepEqual((await app.request('/runs')).body, []);
  assert.equal((await app.request('/settings', 'PUT', {defaultEngine: 'gemini'})).status, 503);
  h.drive.broken = false;
  assert.equal((await app.request('/bootstrap')).body.defaultEngine, 'local');
  const created = await app.request('/runs', 'POST', input);
  await statusIs(app, created.body.id, 'completed');
  assert.deepEqual(h.calls, {evidence: 1, ai: 1});
});

test('no AI request is sent while evidence cannot be saved, and the run continues when it can', async t => {
  const h = await harness(t, {});
  const app = await h.start({runProcess: async () => { h.calls.evidence++; h.drive.broken = true; return {code: 0, report: '# Evidence'}; }});
  const {body: {id}} = await app.request('/runs', 'POST', input);
  const paused = await until(() => app.request('/runs/' + id), r => /^Paused/.test(r.body.stage));
  assert.equal(paused.body.status, 'queued');
  assert.match((await app.request('/bootstrap')).body.storage.error, /disk is full/);
  await wait(80);
  assert.equal(h.calls.ai, 0);
  h.drive.broken = false;
  await statusIs(app, id, 'completed');
  assert.deepEqual(h.calls, {evidence: 1, ai: 1});
  assert.equal((await app.request('/bootstrap')).body.storage.error, null);
});

test('a finished output survives a failed write, and the next run is not stuck', async t => {
  const h = await harness(t);
  let fail = true;
  const app = await h.start({synthesize: async () => { h.calls.ai++; if (fail) h.drive.broken = true; fail = false; return '## Paid notes'; }});
  const first = (await app.request('/runs', 'POST', input)).body.id;
  assert.equal((await statusIs(app, first, 'completed')).body.content, '## Paid notes');
  h.drive.broken = false;
  const second = (await app.request('/runs', 'POST', input)).body.id;
  await statusIs(app, second, 'completed');
  await until(() => app.request('/bootstrap'), r => r.body.storage.error === null);
  await app.close();
  const again = await h.start();
  assert.equal((await again.request('/runs/' + first)).body.content, '## Paid notes');
  assert.equal(h.calls.ai, 2);
});

test('closing never hangs when saving fails', async t => {
  const h = await harness(t);
  const {started, step} = hanging();
  const app = await h.start({runProcess: step});
  await app.request('/runs', 'POST', input);
  await started;
  h.drive.broken = true;
  assert.equal(await Promise.race([app.close().then(() => 'closed'), wait(3000).then(() => 'hung')]), 'closed');
});

test('cancelling while saving fails still stops the run and frees the queue', async t => {
  const h = await harness(t);
  const {started, step} = hanging();
  let first = true;
  const app = await h.start({runProcess: async (...args) => { if (first) { first = false; return step(...args); } return {code: 0, report: '# Evidence'}; }});
  const a = (await app.request('/runs', 'POST', input)).body.id;
  await started;
  const b = (await app.request('/runs', 'POST', input)).body.id;
  h.drive.broken = true;
  assert.equal((await app.request(`/runs/${a}/cancel`, 'POST', {})).status, 200);
  await statusIs(app, a, 'cancelled');
  h.drive.broken = false;
  await statusIs(app, b, 'completed');
});

test('quitting mid-run is recorded as interrupted, starts nothing on reopening, and resumes from saved evidence', async t => {
  const h = await harness(t);
  const {started, step} = hanging();
  let app = await h.start({synthesize: step});
  const running = (await app.request('/runs', 'POST', input)).body.id;
  await started;
  const queued = (await app.request('/runs', 'POST', input)).body.id;
  await app.close();

  app = await h.start();
  for (const id of [running, queued]) {
    const {body} = await app.request('/runs/' + id);
    assert.equal(body.status, 'interrupted');
    assert.equal(body.stage, 'App closed before this run finished.');
  }
  await wait(50);
  assert.deepEqual(h.calls, {evidence: 1, ai: 0}, 'reopening the app never starts paid work');
  assert.equal((await app.request(`/runs/${running}/resume`, 'POST', {})).status, 202);
  const done = await statusIs(app, running, 'completed');
  assert.equal(done.body.content, '## Notes');
  assert.equal(done.body.timings.evidenceReused, true);
  assert.deepEqual(h.calls, {evidence: 1, ai: 1}, 'saved evidence is not extracted again');
  assert.equal((await app.request(`/runs/${running}/resume`, 'POST', {})).status, 409);
});

test('resuming after the AI output was saved does not pay for it twice', async t => {
  const h = await harness(t);
  let app = await h.start();
  const id = (await app.request('/runs', 'POST', input)).body.id;
  await statusIs(app, id, 'completed');
  await app.close();
  // The state on disk if the app was killed right after saving the output.
  const file = path.join(h.dataDir, 'runs', id, 'run.json');
  const record = JSON.parse(await nodeFs.readFile(file, 'utf8'));
  Object.assign(record.run, {status: 'running', phase: 'export'});
  await nodeFs.writeFile(file, JSON.stringify(record));
  app = await h.start();
  assert.equal((await app.request('/runs/' + id)).body.status, 'interrupted');
  await app.request(`/runs/${id}/resume`, 'POST', {});
  assert.equal((await statusIs(app, id, 'completed')).body.content, '## Notes');
  assert.equal(h.calls.ai, 1);
});

test('a failed AI step can be tried again without repeating the evidence step', async t => {
  const h = await harness(t);
  let fail = true;
  const app = await h.start({synthesize: async () => { h.calls.ai++; if (fail) { fail = false; throw Error('Usage limit reached.'); } return '## Notes'; }});
  const id = (await app.request('/runs', 'POST', input)).body.id;
  assert.match((await statusIs(app, id, 'failed')).body.error, /Usage limit/);
  await app.request(`/runs/${id}/resume`, 'POST', {});
  assert.equal((await statusIs(app, id, 'completed')).body.error, undefined);
  assert.deepEqual(h.calls, {evidence: 1, ai: 2});
});

test('shared evidence stays until its last run is deleted, and a failed delete keeps the run', async t => {
  const h = await harness(t);
  const app = await h.start({runProcess: async job => {
    await nodeFs.mkdir(path.join(h.dataDir, 'evidence', job.id), {recursive: true});
    return {code: 0, report: '# Evidence'};
  }});
  const first = (await app.request('/runs', 'POST', input)).body.id;
  await statusIs(app, first, 'completed');
  const second = (await app.request(`/runs/${first}/regenerate`, 'POST', {analysis: 'codex'})).body.id;
  await statusIs(app, second, 'completed');
  const evidence = path.join(h.dataDir, 'evidence', first);
  assert.equal((await app.request('/runs/' + first, 'DELETE')).status, 200);
  await nodeFs.access(evidence);
  const rename = h.drive.fs.rename;
  h.drive.fs.rename = async () => { throw Object.assign(Error('denied'), {code: 'EACCES'}); };
  const refused = await app.request('/runs/' + second, 'DELETE');
  assert.equal(refused.status, 503);
  assert.match(refused.body.error, /permission.*was not deleted/);
  assert.equal((await app.request('/runs/' + second)).status, 200);
  h.drive.fs.rename = rename;
  assert.equal((await app.request('/runs/' + second, 'DELETE')).status, 200);
  await assert.rejects(() => nodeFs.access(evidence));
});

test('the native bridge explains an unusable data folder instead of exiting', async t => {
  const h = await harness(t);
  await nodeFs.writeFile(path.join(h.dataDir, 'store.json'), '{"schema":99}');
  const child = spawn(process.execPath, ['src/bridge.mjs'], {env: {...process.env, HOME: h.dataDir, YT_WATCHER_DATA: h.dataDir}, stdio: ['pipe', 'pipe', 'ignore']});
  const exited = new Promise(resolve => child.on('close', resolve));
  const reply = await new Promise(resolve => readline.createInterface({input: child.stdout}).on('line', line => {
    const message = JSON.parse(line);
    if (message.ready) child.stdin.write(JSON.stringify({id: 1, route: '/api/bootstrap', method: 'GET'}) + '\n');
    else resolve(message);
  }));
  child.stdin.end();
  assert.equal(await exited, 0);
  assert.equal(reply.status, 503);
  assert.match(reply.body.error, /newer version of YT Watcher/);
});
