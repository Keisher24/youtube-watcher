import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createApp} from '../src/server.mjs';
import {diagnosticsText} from '../src/diagnostics.mjs';
import {withoutRepeats} from '../src/source-view.mjs';

const id = n => `6f1c1d1e-0000-4000-8000-${String(n).padStart(12, '0')}`;
const exists = file => fs.access(file).then(() => true, () => false);
const MB = 1e6;

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-disk-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true, maxRetries: 5}));
  return dir;
}
const run = (n, extra = {}) => ({id: id(n), createdAt: `2026-12-0${n}T00:00:00.000Z`, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ',
  title: 'First video', channel: 'Channel', status: 'completed', phase: 'done', engine: 'local', analysis: 'claude', modes: ['summary'], prompts: [], goal: '',
  output: {type: 'chat'}, evidenceReady: true, report: 'Report', content: 'Notes', ...extra});

/** A data folder where runs 1 and 2 share one download, run 3 has its own, and folder 9 belongs to nothing. */
async function library(t, {legacy = false, runs = [run(1), run(2), run(3, {videoId: 'aaaaaaaaaaa', title: 'Second video'})]} = {}) {
  const dir = await tempDir(t), files = {};
  for (const [n, bytes] of [[1, 2 * MB], [2, 0], [3, MB], [9, MB / 2]]) {
    const work = path.join(dir, 'evidence', id(n), 'watch-abc'), download = path.join(work, 'download', 'run-1');
    await fs.mkdir(path.join(work, 'frames'), {recursive: true});
    await fs.mkdir(download, {recursive: true});
    files[n] = {video: path.join(download, 'video.mp4'), frame: path.join(work, 'frames', 'frame_0001.jpg'), info: path.join(download, 'video.info.json')};
    if (bytes) await fs.writeFile(files[n].video, Buffer.alloc(bytes, n)); else await fs.link(files[1].video, files[n].video);
    await fs.writeFile(files[n].frame, `picture ${n}`);
    await fs.writeFile(files[n].info, '{}');
  }
  if (legacy) await fs.writeFile(path.join(dir, 'runs.json'), JSON.stringify(runs));
  else for (const {report, content, ...meta} of runs) {
    const folder = path.join(dir, 'runs', meta.id), payload = {};
    await fs.mkdir(folder, {recursive: true});
    for (const [name, text] of Object.entries({report, content})) {
      const sha256 = createHash('sha256').update(text).digest('hex'), file = `${name}.${sha256.slice(0, 16)}.md`;
      await fs.writeFile(path.join(folder, file), text);
      payload[name] = {file, sha256, bytes: text.length};
    }
    await fs.writeFile(path.join(folder, 'run.json'), JSON.stringify({schema: 1, run: meta, payload}));
  }
  return {dir, files};
}
async function open(t, dataDir, options = {}) {
  const app = await createApp({dataDir, homeDir: dataDir, lookupTitle: null, runProcess: async () => ({code: 0, report: 'New'}), synthesize: async () => 'Notes', getStatus: async () => ({}), ...options});
  t.after(() => app.close());
  return app;
}
const clean = (app, body) => app.dispatch('/api/storage/clean', 'POST', body);

test('a file shared by several runs is counted once and removed from all of them, and nothing else changes', async t => {
  const {dir, files} = await library(t), app = await open(t, dir);
  const {body} = await app.dispatch('/api/storage');
  assert.deepEqual([body.size.media, body.size.leftovers >= MB / 2, body.leftovers.folders], [3 * MB, true, 1]);
  assert.deepEqual(body.videos.map(v => [v.title, v.bytes]), [['First video', 2 * MB], ['Second video', MB]]);
  assert.ok(!JSON.stringify(body).includes(dir), 'file paths stay in the backend');

  const done = await clean(app, {videos: ['youtube:dQw4w9WgXcQ']});
  assert.deepEqual([done.status, done.body.freed, done.body.size.media], [200, 2 * MB, MB]);
  assert.deepEqual(await Promise.all([files[1].video, files[2].video, files[3].video].map(exists)), [false, false, true]);
  for (const n of [1, 2]) assert.ok(await exists(files[n].frame) && await exists(files[n].info));
  const view = (await app.dispatch(`/api/runs/${id(1)}`)).body;
  assert.deepEqual([view.content, view.report, view.evidence.mediaBytes], ['Notes', 'Report', 0]);
  assert.equal((await clean(app, {videos: ['youtube:dQw4w9WgXcQ']})).body.freed, 0, 'asking twice is harmless');
});

test('unused files are removed only when every saved run can be read', async t => {
  const first = await library(t), app = await open(t, first.dir);
  assert.ok((await clean(app, {leftovers: true})).body.freed >= MB / 2);
  assert.deepEqual((await fs.readdir(path.join(first.dir, 'evidence'))).sort(), [id(1), id(2), id(3)]);

  const second = await library(t);
  await fs.writeFile(path.join(second.dir, 'runs', id(3), 'run.json'), '{broken');
  const damaged = await open(t, second.dir);
  assert.equal((await damaged.dispatch('/api/storage')).body.leftovers.removable, false);
  assert.equal((await clean(damaged, {leftovers: true})).body.freed, 0);
  assert.ok(await exists(second.files[3].video) && await exists(second.files[9].video));
});

test('links to other places are not followed, measured or removed', {skip: process.platform === 'win32'}, async t => {
  const {dir, files} = await library(t), outside = path.join(await tempDir(t), 'mine.mp4');
  await fs.writeFile(outside, Buffer.alloc(MB));
  await fs.symlink(path.dirname(outside), path.join(path.dirname(files[1].video), 'linked'));
  await fs.symlink(outside, path.join(path.dirname(files[1].video), 'other.mp4'));
  await fs.symlink(path.dirname(outside), path.join(dir, 'evidence', id(8)));
  const app = await open(t, dir);
  assert.equal((await app.dispatch('/api/storage')).body.size.media, 3 * MB);
  await clean(app, {videos: ['youtube:dQw4w9WgXcQ']});
  await clean(app, {leftovers: true});
  assert.ok(await exists(outside));
});

test('cleanup needs one clear choice and waits for a running video', async t => {
  const {dir, files} = await library(t);
  let finish;
  const app = await open(t, dir, {runProcess: () => new Promise(resolve => { finish = () => resolve({code: 0, report: 'New'}); })});
  for (const body of [{}, {videos: []}, {videos: 'all'}, {videos: [1]}, {leftovers: 'yes'}, {leftovers: true, oldHistory: true}]) assert.equal((await clean(app, body)).status, 400);
  const {body: job} = await app.dispatch('/api/runs', 'POST', {url: 'https://youtu.be/dQw4w9WgXcQ', engine: 'local', analysis: 'none', modes: ['summary']});
  while (!finish) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await clean(app, {videos: ['youtube:dQw4w9WgXcQ']})).status, 409);
  assert.ok(await exists(files[1].video));
  finish();
  while ((await app.dispatch(`/api/runs/${job.id}`)).body.status !== 'completed') await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await clean(app, {videos: ['youtube:dQw4w9WgXcQ']})).status, 200);
});

test('the old history file is removed only on request, and the library survives a restart', async t => {
  const {dir} = await library(t, {legacy: true}), old = path.join(dir, 'runs.json');
  let app = await createApp({dataDir: dir, homeDir: dir, lookupTitle: null, runProcess: async () => {}, getStatus: async () => ({})});
  const {oldHistory} = (await app.dispatch('/api/storage')).body;
  assert.deepEqual([oldHistory.keep, oldHistory.bytes], [null, (await fs.stat(old)).size]);
  assert.equal((await app.dispatch(`/api/runs/${id(2)}`, 'DELETE')).status, 200);
  assert.ok((await fs.readFile(old, 'utf8')).includes(id(2)), 'the old file still holds a deleted run');
  const done = await clean(app, {oldHistory: true});
  assert.deepEqual([done.body.freed, done.body.oldHistory, await exists(old)], [oldHistory.bytes, null, false]);
  await app.close();
  app = await open(t, dir);
  assert.deepEqual((await app.dispatch('/api/runs')).body.map(r => r.id), [id(1), id(3)]);
  assert.equal((await app.dispatch(`/api/runs/${id(1)}`)).body.content, 'Notes');
});

test('the old history file stays while it could hold the only copy of something', async t => {
  const damage = {
    'a saved text is damaged': async dir => {
      const folder = path.join(dir, 'runs', id(1)), file = (await fs.readdir(folder)).find(name => name.startsWith('content.'));
      await fs.writeFile(path.join(folder, file), 'changed');
    },
    'a run is unreadable': async dir => { for (const name of ['run.json', 'run.json.bak']) await fs.writeFile(path.join(dir, 'runs', id(1), name), '{'); },
    'the file changed while the app was open': async (dir, app) => { await fs.writeFile(path.join(dir, 'runs.json'), JSON.stringify([run(1), run(7)])); return app; },
    'part of it is unreadable': async dir => fs.writeFile(path.join(dir, 'runs.json'), JSON.stringify([run(1), {id: 'broken'}]))
  };
  for (const [name, act] of Object.entries(damage)) {
    const {dir} = await library(t, {legacy: true});
    let app = await createApp({dataDir: dir, homeDir: dir, lookupTitle: null, runProcess: async () => {}, getStatus: async () => ({})});
    if (!await act(dir, app)) { await app.close(); app = await createApp({dataDir: dir, homeDir: dir, lookupTitle: null, runProcess: async () => {}, getStatus: async () => ({})}); }
    assert.ok((await app.dispatch('/api/storage')).body.oldHistory.keep, name);
    assert.equal((await clean(app, {oldHistory: true})).status, 409, name);
    assert.ok(await exists(path.join(dir, 'runs.json')), name);
    await app.close();
  }
});

test('the run list is sent again only when it changed', async t => {
  const {dir} = await library(t), app = await open(t, dir);
  const {version, runs} = (await app.dispatch('/api/runs?known=')).body;
  assert.equal(runs.length, 3);
  assert.deepEqual((await app.dispatch(`/api/runs?known=${version}`)).body, {version});
  await app.dispatch(`/api/runs/${id(3)}`, 'DELETE');
  const next = (await app.dispatch(`/api/runs?known=${version}`)).body;
  assert.deepEqual([next.runs.length, next.version === version], [2, false]);
  assert.equal((await app.dispatch('/api/runs')).body.length, 2, 'the plain list still works');
});

test('a cited time shows the words and frame saved around it, and says when there are none', async t => {
  const report = '## Frames\n' + [30, 200].map((s, i) => `- \`/old/place/evidence/${id(1)}/watch-abc/frames/frame_000${i + 1}.jpg\` (t=${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}, scene)`).join('\n') +
    '\n\n## Transcript\n[00:20] Before\n[00:40] The point\n[00:45] After\n[05:00] Much later';
  const {dir} = await library(t, {runs: [run(1, {report})]}), app = await open(t, dir);
  const source = async query => (await app.dispatch(`/api/runs/${id(1)}/source?${query}`)).body;
  const near = await source('at=42');
  assert.deepEqual(near.lines.map(l => [l.time, l.text, l.cited]), [['00:20', 'Before', false], ['00:40', 'The point', true], ['00:45', 'After', false]]);
  assert.deepEqual(near.frame, {index: 0, time: '0:30', away: 12, before: true});
  const range = await source('at=180&to=310');
  assert.deepEqual([range.frame.time, range.frame.away, range.lines.map(l => l.text)], ['3:20', 0, ['After', 'Much later']]);
  assert.deepEqual(await source('at=9000'), {lines: [], more: false, frame: null, hasTranscript: true});
  for (const query of ['', 'at=x', 'at=-1', 'at=1&to=x']) assert.equal((await app.dispatch(`/api/runs/${id(1)}/source?${query}`)).status, 400, query);
  const {evidence} = (await app.dispatch(`/api/runs/${id(1)}`)).body;
  assert.deepEqual([evidence.lines, evidence.frames, evidence.from, evidence.to, evidence.source], [4, 2, '00:20', '05:05', null]);
});

test('scrolling captions show each word once, and repeated speech stays', () => {
  const show = rows => withoutRepeats(rows.map(([start, end, text]) => ({start, end, text}))).map(line => line.text);
  assert.deepEqual(show([[0, 2, 'we start with'], [2, 2.01, 'we start with'], [2.01, 5, 'we start with a small test'], [5, 5.01, 'a small test'], [5.01, 8, 'a small test and then scale']]),
    ['we start with', 'a small test', 'and then scale']);
  assert.deepEqual(show([[0, 2, 'No'], [2, 4, 'No way'], [30, 32, 'No way']]), ['No', 'No way', 'No way']);
});

test('the diagnostics report has no titles, links, goals, questions, paths or credentials', async t => {
  const secret = 'sk-ant-api03-abcdefghij0123456789abcdefghij';
  const job = run(1, {status: 'failed', title: 'My private title', channel: 'Quiet Channel', goal: 'win the secret contract', output: {type: 'obsidian', folder: 'Clients'},
    note: {path: 'Clients/My private title/My private title.md'}, timings: {evidenceMs: 1200, stages: {ms: {download: 800.4}}},
    error: `Could not read /Users/someone/Library/x for “My private title” by Quiet Channel at https://www.youtube.com/watch?v=dQw4w9WgXcQ to win the secret contract. key=${secret}`,
    noteError: 'No folder /Volumes/Work/Vault/Clients'});
  const question = run(2, {kind: 'question', question: 'What did they say about my rival?', error: 'Failed on: What did they say about my rival?'});
  const text = diagnosticsText({version: '1.3.0', jobs: [job, question], disk: {size: {media: 5e6, frames: 0, text: 0, leftovers: 0}}, vault: '/Volumes/Work/Vault', home: '/Users/someone',
    providers: [{id: 'claude', connection: 'connected'}], status: {tools: {ffmpeg: true}}});
  for (const word of ['private', 'Quiet', 'secret contract', 'youtube.com', 'dQw4w9WgXcQ', 'someone', 'Vault', 'Clients', 'rival', secret, 'Notes', 'Report']) assert.ok(!text.includes(word), word);
  for (const word of ['Could not read ~/Library/x', 'download 800', 'claude connected', '5.0 MB', 'videos failed 1', 'questions completed 1']) assert.ok(text.includes(word), `${word}\n${text}`);
  const {dir} = await library(t), app = await open(t, dir);
  const report = (await app.dispatch('/api/diagnostics')).body.text;
  assert.match(report, /App: \d+\.\d+\.\d+ \(from source\)/);
  assert.ok(!report.includes('First video') && !report.includes(dir));
});
