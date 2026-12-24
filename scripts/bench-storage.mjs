// Compare ways to save one status change as history grows. Uses synthetic text in a temporary folder.
//   node scripts/bench-storage.mjs [runs...]      default: 20 200 1000
// The evidence behind docs/adr/0001-file-storage.md. SQLite needs a Node version with node:sqlite.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {openStore} from '../src/storage.mjs';

const SIZES = process.argv.slice(2).map(Number).filter(Boolean);
const REPEATS = 7;
const text = bytes => randomBytes(bytes / 2).toString('hex');
const makeRun = n => ({
  id: n.toString(16).padStart(8, '0'), url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ',
  status: 'completed', stage: 'Your outputs are ready.', modes: ['summary'], prompts: [], title: 'Synthetic run ' + n,
  createdAt: new Date(1.7e12 + n * 1000).toISOString(), report: text(330_000), content: text(40_000)
});
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round = value => Math.round(value * 10) / 10;
async function time(task) { const start = performance.now(); await task(); return performance.now() - start; }
async function durable(file, data) {
  const handle = await fs.open(file, 'w');
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
}

const sqlite = await import('node:sqlite').catch(() => null);
const results = [];
for (const count of SIZES.length ? SIZES : [20, 200, 1000]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-bench-store-'));
  try {
    const runs = Array.from({length: count}, (_, n) => makeRun(n));
    const record = async (name, change, open) => {
      const saves = [];
      for (let i = 0; i < REPEATS; i++) saves.push(await time(() => change(i)));
      results.push({runs: count, store: name, saveMs: round(median(saves)), saveMaxMs: round(Math.max(...saves)), openMs: round(await time(open))});
    };

    // Version 1.3: rewrite everything. It did not fsync, so both variants are shown.
    const json = path.join(dir, 'whole.json');
    const old = sync => async i => {
      runs[0].stage = 'step ' + i;
      const data = JSON.stringify(runs, null, 2);
      await (sync ? durable(json + '.tmp', data) : fs.writeFile(json + '.tmp', data));
      await fs.rename(json + '.tmp', json);
    };
    const readOld = async () => JSON.parse(await fs.readFile(json, 'utf8'));
    await record('one JSON file (v1.3)', old(false), readOld);
    await record('one JSON file + fsync', old(true), readOld);
    await fs.rm(json);

    const files = path.join(dir, 'files');
    let store = await openStore(files);
    for (const run of runs) await store.save(run);
    const {report, content, ...small} = runs[0];
    await record('file per run (this app)', i => store.save({...small, stage: 'step ' + i}), async () => {
      await store.close();
      store = await openStore(files);
    });
    await store.close();
    await fs.rm(files, {recursive: true});

    if (sqlite) {
      const file = path.join(dir, 'runs.db');
      let db = new sqlite.DatabaseSync(file);
      // fullfsync matches what Node's fsync does on macOS, so both stores give the same guarantee.
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA fullfsync=1; CREATE TABLE runs(id TEXT PRIMARY KEY, meta TEXT, report TEXT, content TEXT)');
      const insert = db.prepare('INSERT INTO runs VALUES(?,?,?,?)');
      db.exec('BEGIN');
      for (const {report, content, ...meta} of runs) insert.run(meta.id, JSON.stringify(meta), report, content);
      db.exec('COMMIT');
      const update = db.prepare('UPDATE runs SET meta=? WHERE id=?');
      await record('SQLite (WAL, full sync)', async i => update.run(JSON.stringify({...small, stage: 'step ' + i}), small.id), async () => {
        db.close();
        db = new sqlite.DatabaseSync(file);
        db.prepare('SELECT meta FROM runs').all().map(row => JSON.parse(row.meta));
      });
      db.close();
    }
  } finally { await fs.rm(dir, {recursive: true, force: true}); }
}
console.table(results);
console.log(JSON.stringify({node: process.version, platform: `${os.platform()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model, repeats: REPEATS, results}));
