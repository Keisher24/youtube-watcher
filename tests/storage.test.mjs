import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {openStore} from '../src/storage.mjs';

const legacyRun = (id, extra = {}) => ({
  id, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ', engine: 'local', analysis: 'claude',
  modes: ['summary'], prompts: [], status: 'completed', stage: 'Your outputs are ready.', createdAt: `2026-01-0${id.at(-1)}T00:00:00.000Z`,
  report: `# Report ${id}`, content: `Notes ${id} é 漢字`, ...extra
});
async function folder(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-store-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  return dir;
}
const open = (dir, options) => openStore(dir, {lockWaitMs: 0, ...options});
const writeLegacy = (dir, runs) => fs.writeFile(path.join(dir, 'runs.json'), JSON.stringify(runs));

test('a new folder starts empty, and a saved run survives reopening', async t => {
  const dir = await folder(t);
  let store = await open(dir);
  assert.deepEqual([store.runs, store.notices, store.settings], [[], [], undefined]);
  await store.save(legacyRun('a1'));
  await store.saveSettings({defaultEngine: 'local'});
  await store.close();
  store = await open(dir);
  assert.equal(store.runs[0].id, 'a1');
  assert.equal(store.runs[0].content, undefined, 'large text is not loaded with the record');
  assert.equal((await store.payload('a1')).content, 'Notes a1 é 漢字');
  assert.deepEqual(store.settings, {defaultEngine: 'local'});
  await store.close();
});

test('older history is imported completely and runs.json is never changed', async t => {
  const dir = await folder(t);
  const runs = [legacyRun('a1'), legacyRun('a2', {status: 'failed', content: undefined, error: 'No network.'}),
    legacyRun('a3', {status: 'cancelled', report: undefined, content: undefined}), legacyRun('a4', {evidenceId: 'a1'})];
  await writeLegacy(dir, runs);
  const before = await fs.readFile(path.join(dir, 'runs.json'));
  let store = await open(dir);
  assert.equal(store.importedNow, 4);
  for (const run of runs) {
    const {damaged, ...text} = await store.payload(run.id);
    assert.deepEqual(damaged, []);
    assert.deepEqual({...store.runs.find(r => r.id === run.id), ...text}, JSON.parse(JSON.stringify(run)));
  }
  await store.remove('a2');
  await store.close();
  store = await open(dir);
  assert.equal(store.importedNow, 0, 'the import happens once');
  assert.deepEqual(store.runs.map(r => r.id), ['a1', 'a3', 'a4'], 'a deleted run does not come back');
  await store.close();
  assert.deepEqual(await fs.readFile(path.join(dir, 'runs.json')), before);

  // An older app version used on the same folder adds a run: only the new one is picked up.
  await writeLegacy(dir, [...runs, legacyRun('a5')]);
  store = await open(dir);
  assert.equal(store.importedNow, 1);
  assert.deepEqual(store.runs.map(r => r.id), ['a1', 'a3', 'a4', 'a5']);
  await store.close();
});

test('an import that is cut short finishes on the next start', async t => {
  const dir = await folder(t);
  await writeLegacy(dir, [legacyRun('a1'), legacyRun('a2'), legacyRun('a3')]);
  let renames = 0;
  const failing = {...fs, rename: async (from, to) => {
    if (to.endsWith('run.json') && ++renames === 2) throw Object.assign(Error('full'), {code: 'ENOSPC'});
    return fs.rename(from, to);
  }};
  await assert.rejects(() => open(dir, {fs: failing}), /disk is full/);
  const store = await open(dir);
  assert.deepEqual(store.runs.map(r => r.id), ['a1', 'a2', 'a3']);
  await store.close();
});

test('a damaged runs.json is reported and preserved, not treated as empty', async t => {
  const dir = await folder(t);
  const text = JSON.stringify([legacyRun('a1')]).slice(0, -20);
  await fs.writeFile(path.join(dir, 'runs.json'), text);
  const store = await open(dir);
  assert.match(store.notices.join(), /runs\.json\) is damaged/);
  await store.save(legacyRun('b1'));
  await store.close();
  assert.equal(await fs.readFile(path.join(dir, 'runs.json'), 'utf8'), text);
  const copy = (await fs.readdir(dir)).find(name => name.startsWith('runs.damaged-'));
  assert.equal(await fs.readFile(path.join(dir, copy), 'utf8'), text);
});

test('entries that cannot be read are counted, and unsafe identifiers never become paths', async t => {
  const dir = await folder(t);
  await writeLegacy(dir, [legacyRun('a1'), {...legacyRun('a2'), id: '../../escape'}, null, {id: 'a3', status: 'unknown'}]);
  const store = await open(dir);
  assert.deepEqual(store.runs.map(r => r.id), ['a1']);
  assert.match(store.notices.join(), /3 entries in your older history could not be read/);
  await assert.rejects(() => store.remove('../x'), /Invalid run identifier/);
  await store.close();
});

test('a damaged record falls back to its previous version, otherwise it is hidden and left alone', async t => {
  const dir = await folder(t);
  let store = await open(dir);
  await store.save({...legacyRun('a1'), content: 'first'});
  await store.save({...legacyRun('a1'), content: 'second'});
  await store.save(legacyRun('b1'));
  await store.close();
  await fs.writeFile(path.join(dir, 'runs/a1/run.json'), '{"schema":1,"run":');
  await fs.writeFile(path.join(dir, 'runs/b1/run.json'), 'garbage');
  store = await open(dir);
  assert.deepEqual(store.runs.map(r => r.id), ['a1']);
  assert.equal((await store.payload('a1')).content, 'first', 'the previous record still has its own text');
  assert.match(store.notices.join(), /previous saved state was restored/);
  assert.match(store.notices.join(), /1 saved run is damaged and hidden/);
  assert.deepEqual(store.unreadable, ['b1']);
  await store.close();
  assert.equal(await fs.readFile(path.join(dir, 'runs/b1/run.json'), 'utf8'), 'garbage');
});

test('changed payload text is reported as damaged instead of being shown', async t => {
  const dir = await folder(t);
  const store = await open(dir);
  await store.save(legacyRun('a1'));
  const file = (await fs.readdir(path.join(dir, 'runs/a1'))).find(name => name.startsWith('content.'));
  await fs.writeFile(path.join(dir, 'runs/a1', file), 'half');
  const text = await store.payload('a1');
  assert.deepEqual(text.damaged, ['content']);
  assert.equal(text.content, undefined);
  assert.equal(text.report, '# Report a1');
  await store.close();
});

test('damaged settings are kept aside and the previous version is used', async t => {
  const dir = await folder(t);
  const file = path.join(dir, 'settings.json');
  await fs.writeFile(file, '{oops');
  let store = await open(dir);
  assert.equal(store.settings, undefined);
  assert.match(store.notices.join(), /defaults are in use/);
  await store.saveSettings({n: 1});
  await store.saveSettings({n: 2});
  await store.close();
  assert.ok((await fs.readdir(dir)).some(name => name.startsWith('settings.damaged-')));
  await fs.writeFile(file, '{oops');
  store = await open(dir);
  assert.deepEqual(store.settings, {n: 1});
  await store.close();
});

test('every write or rename failure leaves the last saved version readable', async t => {
  const dir = await folder(t);
  let store = await open(dir);
  await store.save({...legacyRun('a1'), content: 'original'});
  await store.close();
  // Fail each filesystem step in turn, so no single failure point can lose the saved run.
  for (let step = 1; step < 12; step++) {
    let calls = 0;
    const count = operation => async (...args) => {
      if (++calls === step) throw Object.assign(Error('fault'), {code: 'EIO'});
      return operation(...args);
    };
    store = await open(dir);
    await store.close();
    const faulty = {...fs, open: count(fs.open), rename: count(fs.rename), link: count(fs.link)};
    let failed = false;
    store = await open(dir, {fs: faulty});
    calls = 0;
    await store.save({...legacyRun('a1'), content: 'changed ' + step}).catch(() => { failed = true; });
    await store.close();
    store = await open(dir);
    const text = await store.payload('a1');
    assert.deepEqual(text.damaged, []);
    assert.match(text.content, failed ? /original|changed/ : new RegExp(`changed ${step}`));
    assert.equal(store.runs.length, 1);
    await store.close();
  }
});

test('saves of one run apply in order and leave no temporary files', async t => {
  const dir = await folder(t);
  const store = await open(dir);
  await Promise.all(Array.from({length: 30}, (_, n) => store.save({...legacyRun('a1'), stage: String(n), content: 'v' + n})));
  await store.close();
  const files = await fs.readdir(path.join(dir, 'runs/a1'));
  assert.ok(!files.some(name => name.includes('.tmp')), files.join());
  assert.ok(files.length <= 5, files.join());
  const again = await open(dir);
  assert.equal(again.runs[0].stage, '29');
  assert.equal((await again.payload('a1')).content, 'v29');
  await again.close();
});

test('data from a newer version is refused without being changed', async t => {
  const dir = await folder(t);
  await fs.writeFile(path.join(dir, 'store.json'), '{"schema":99}');
  await assert.rejects(() => open(dir), /newer version of YT Watcher/);
  assert.equal(await fs.readFile(path.join(dir, 'store.json'), 'utf8'), '{"schema":99}');
  await assert.rejects(() => fs.access(path.join(dir, 'owner.lock')), 'the folder is released again');
});

test('a second process is refused, and a crashed owner does not block the next start', async t => {
  const dir = await folder(t);
  const code = `import {openStore} from ${JSON.stringify(new URL('../src/storage.mjs', import.meta.url).href)};
    await openStore(process.argv[1]); console.log('open'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, dir], {stdio: ['ignore', 'pipe', 'inherit']});
  const exited = new Promise(resolve => child.on('exit', resolve));
  await new Promise(resolve => child.stdout.once('data', resolve));
  await assert.rejects(() => open(dir), /Another copy of YT Watcher/);
  child.kill('SIGKILL');
  await exited;
  const store = await open(dir);
  await assert.rejects(() => open(dir), /Another copy/, 'also within one process');
  await store.close();
});

test('a lock left by a reused process ID is recognised as stale', {skip: process.platform === 'win32'}, async t => {
  const dir = await folder(t);
  await fs.writeFile(path.join(dir, 'owner.lock'), JSON.stringify({pid: process.ppid, started: 'Mon Jan  1 00:00:00 2001', id: 'old'}));
  await (await open(dir)).close();
  await fs.writeFile(path.join(dir, 'owner.lock'), 'not json');
  await (await open(dir)).close();
});
