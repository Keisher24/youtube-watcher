import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../src/server.mjs';
import {synthesisPrompt} from '../src/synthesize.mjs';

const input = {
  url: 'https://youtu.be/dQw4w9WgXcQ', engine: 'local', analysis: 'claude',
  goal: 'Understand sizing', modes: ['trading'], output: {type: 'obsidian', folder: 'Trading'}
};

test('only visual formats with available frames request numbered references', () => {
  for (const mode of ['playbook', 'trading', 'summary']) {
    const job = {...input, modes: [mode]};
    const prompt = synthesisPrompt(job, '', [{time: '01:10'}]);
    assert.equal(prompt.includes('<!--frame:N-->'), mode !== 'summary');
    assert.match(prompt, /Understand sizing/);
    assert.doesNotMatch(synthesisPrompt(job, '', []), /<!--frame:/);
  }
});

test('vault discovery, automatic save and manual save use only eligible folders and selected evidence', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-note-'));
  const vault = path.join(dataDir, 'vault');
  const excluded = ['Machine Learning Crash Course', 'Finance', 'Econ', '.obsidian'];
  for (const folder of [...excluded, 'Trading', 'Marketing']) {
    await fs.mkdir(path.join(vault, folder), {recursive: true});
  }
  await fs.symlink(dataDir, path.join(vault, 'Outside'), 'dir');
  await fs.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({
    obsidianVault: vault, obsidianFolders: ['Finance']
  }));
  const app = await createApp({
    dataDir,
    async runProcess(job) {
      const dir = path.join(dataDir, 'evidence', job.id);
      await fs.mkdir(dir, {recursive: true});
      const lines = [];
      for (const n of [1, 2, 3]) {
        const file = path.join(dir, n + '.jpg');
        await fs.writeFile(file, 'image-' + n);
        lines.push(`- \`${file}\` (t=00:0${n}, reason=selected)`);
      }
      return {code: 0, report: ['## Frames', ...lines].join('\n')};
    },
    synthesize: async () => [
      '## Trading', '### Sizing', '<!--frame:2-->', 'Risk table [00:02]',
      '<!--frame:2-->', '<!--frame:99-->', '<!--frame:1-->', '<!--frame:3-->'
    ].join('\n')
  });
  t.after(async () => {
    await app.close();
    await fs.rm(dataDir, {recursive: true, force: true});
  });
  const settings = await app.dispatch('/api/settings', 'PUT', {defaultEngine: 'local'});
  assert.deepEqual(settings.body.obsidian, {
    vault, folders: ['Marketing', 'Trading'], excluded: ['Machine Learning Crash Course', 'Finance', 'Econ']
  });
  for (const folder of [...excluded, 'Outside', '..']) {
    const res = await app.dispatch('/api/runs', 'POST', {...input, output: {type: 'obsidian', folder}});
    assert.equal(res.status, 400);
  }
  const created = await app.dispatch('/api/runs', 'POST', input);
  assert.equal(created.status, 201);
  const route = '/api/runs/' + created.body.id;
  let job;
  for (let i = 0; i < 100; i++) {
    job = (await app.dispatch(route)).body;
    if (job.note || job.noteError || job.error) break;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.ok(job.note, job.noteError || job.error);
  const manual = await app.dispatch(route + '/obsidian', 'POST', {folder: 'Marketing'});
  assert.equal(manual.status, 200);
  const again = await app.dispatch(route + '/obsidian', 'POST', {folder: 'Marketing'});
  assert.equal(again.status, 200);
  assert.equal(path.basename(path.dirname(again.body.note.path)), path.basename(path.dirname(manual.body.note.path)) + ' (2)');
  assert.equal((await app.dispatch(route, 'DELETE')).status, 200);
  for (const note of [job.note, manual.body.note, again.body.note]) {
    const file = path.join(vault, note.path);
    // Each note lives in its own folder named after the video, with only its frames folder beside it.
    const videoDir = path.dirname(file);
    assert.equal(path.basename(file, '.md'), path.basename(videoDir));
    const entries = (await fs.readdir(videoDir)).sort();
    assert.equal(entries.length, 2);
    assert.equal(entries[0], path.basename(file));
    assert.match(entries[1], /^yt-frames-/);
    const text = await fs.readFile(file, 'utf8');
    assert.doesNotMatch(text, /<!--frame:|frame-3/);
    assert.match(text, /### Sizing\n!\[Video frame at 00:02\]/);
    assert.match(text, /Risk table .*&t=2s/);
    const images = [...text.matchAll(/!\[.*?\]\((.*?)\)/g)];
    assert.equal(images.length, 2);
    assert.equal(await fs.readFile(path.join(path.dirname(file), images[0][1]), 'utf8'), 'image-2');
  }
});
