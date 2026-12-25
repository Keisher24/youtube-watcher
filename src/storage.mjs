// Durable local storage for runs and settings. See docs/adr/0001-file-storage.md.
//
//   store.json                     schema version and which old runs were imported
//   settings.json                  preferences
//   runs/<id>/run.json             small metadata record; replacing it is the commit point
//   runs/<id>/report.<hash>.md     evidence text, written before the record that names it
//   runs/<id>/content.<hash>.md    AI output, written before the record that names it
//   runs.json                      history from version 1.3 and earlier. Never written. Removed only if the
//                                  person asks, and only once every run in it is safely saved here.
//
// Every JSON file keeps its previous version as <name>.bak. A damaged file is reported and
// left in place: it is never treated as "no data" and never overwritten.
import nodeFs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export const STORE_SCHEMA = 2;
const RUN_SCHEMA = 1;
const PAYLOADS = ['report', 'content'];
const RUN_ID = /^[a-f0-9-]{1,64}$/;
const PAYLOAD_FILE = /^(?:report|content)\.[a-f0-9]{16}\.md$/;
const STATUSES = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']);
const LOCK = 'owner.lock';
// Data folders owned by this process, to tell a live double-open from a lock left by a crash.
const owned = new Set();

export class StorageError extends Error {
  constructor(code, message, cause) {
    super(message, {cause});
    this.name = 'StorageError';
    this.code = code;
  }
}

const sha256 = text => createHash('sha256').update(text).digest('hex');

/** Turn a filesystem error into something the person can act on. */
export function describeStorageError(error) {
  if (error instanceof StorageError) return error.message;
  const reason = {
    ENOSPC: 'the disk is full. Free up some space',
    EDQUOT: 'your disk quota is used up. Free up some space',
    EACCES: 'YT Watcher does not have permission to write there. Check the folder’s permissions',
    EPERM: 'macOS blocked the write. Check the folder’s permissions',
    EROFS: 'the disk is read-only'
  }[error?.code] || `of a disk error (${error?.code || 'unknown'}). Check the disk`;
  return `YT Watcher could not save to its data folder because ${reason}.`;
}

/** undefined when the file does not exist. Throws DAMAGED for unusable JSON, or the read error. */
async function readJson(fs, file) {
  let text;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  try { return JSON.parse(text); }
  catch (error) { throw new StorageError('DAMAGED', `${path.basename(file)} is damaged.`, error); }
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Read a JSON record, falling back to its previous version. */
async function readRecord(fs, file, valid = isRecord) {
  const attempt = async name => {
    const value = await readJson(fs, name);
    if (value !== undefined && !valid(value)) throw new StorageError('DAMAGED', `${path.basename(name)} is damaged.`);
    return value;
  };
  let damage;
  try {
    const value = await attempt(file);
    if (value !== undefined) return {value};
  } catch (error) {
    if (error.code !== 'DAMAGED') throw error;
    damage = error;
  }
  try {
    const value = await attempt(file + '.bak');
    if (value !== undefined) return {value, recovered: Boolean(damage)};
  } catch (error) {
    if (error.code !== 'DAMAGED') throw error;
    damage ??= error;
  }
  return damage ? {damaged: true} : {};
}

async function syncDirectory(fs, directory) {
  // Makes the rename itself durable. Not supported on every platform, and not fatal.
  let handle;
  try { handle = await fs.open(directory, 'r'); await handle.sync(); } catch {} finally { await handle?.close().catch(() => {}); }
}

// Keep the current version as <name>.bak without a moment where <name> itself is missing.
async function keepPrevious(fs, file) {
  const next = `${file}.bak.tmp`;
  await fs.rm(next, {force: true});
  try { await fs.link(file, next); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    await fs.copyFile(file, next); // The disk format has no hard links.
  }
  await fs.rename(next, file + '.bak');
  await fs.rm(next, {force: true}); // rename() does nothing when both names are already the same file.
}

async function writeAtomic(fs, file, text, {backup = false} = {}) {
  const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    const handle = await fs.open(tmp, 'wx', 0o600);
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    if (backup) await keepPrevious(fs, file);
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, {force: true}).catch(() => {});
    throw error;
  }
  await syncDirectory(fs, path.dirname(file));
}

/* ---------- One process per data folder ---------- */

// When a process started, so a reused process ID is not mistaken for the original owner.
function processStart(pid) {
  if (process.platform === 'win32') return Promise.resolve(null);
  return new Promise(resolve => {
    execFile('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {env: {LC_ALL: 'C', TZ: 'UTC'}, timeout: 3000},
      (error, stdout) => resolve(error ? null : stdout.trim() || null));
  });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

async function lockIsStale(lock, directory) {
  if (!Number.isInteger(lock?.pid) || lock.pid <= 0) return true;
  if (lock.pid === process.pid) return !owned.has(directory);
  if (!alive(lock.pid)) return true;
  const started = lock.started && await processStart(lock.pid);
  return Boolean(started) && started !== lock.started;
}

async function acquireLock(directory, waitMs) {
  const file = path.join(directory, LOCK);
  const mine = {pid: process.pid, started: await processStart(process.pid), id: randomUUID()};
  const busy = () => new StorageError('IN_USE', 'Another copy of YT Watcher is already using this data folder. Quit the other copy, then reopen this one. Your saved work has not been changed.');
  const deadline = Date.now() + waitMs;
  for (let takeovers = 0; takeovers < 5;) {
    // Writing a private file and linking it means a lock is never visible half-written.
    const draft = `${file}.${mine.id}`;
    try {
      await nodeFs.writeFile(draft, JSON.stringify(mine), {mode: 0o600});
      await nodeFs.link(draft, file).catch(error => {
        if (error.code === 'EEXIST') throw error;
        return nodeFs.writeFile(file, JSON.stringify(mine), {mode: 0o600, flag: 'wx'}); // No hard links on this disk.
      });
      owned.add(directory);
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        owned.delete(directory);
        const current = await readJson(nodeFs, file).catch(() => null);
        if (current?.id === mine.id) await nodeFs.rm(file, {force: true}).catch(() => {});
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally { await nodeFs.rm(draft, {force: true}).catch(() => {}); }

    const held = await readJson(nodeFs, file).catch(() => null);
    if (held === undefined) continue;
    if (held && !await lockIsStale(held, directory)) {
      // After an update the old copy may still be shutting down, so give it a moment.
      if (Date.now() >= deadline) throw busy();
      await new Promise(resolve => setTimeout(resolve, 150));
      continue;
    }
    takeovers++;
    // Move the stale lock aside, then check it was the one we judged: another copy may have replaced it.
    const aside = `${file}.stale-${randomUUID().slice(0, 8)}`;
    try { await nodeFs.rename(file, aside); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const moved = await readJson(nodeFs, aside).catch(() => null);
    if (moved?.id !== held?.id) await nodeFs.link(aside, file).catch(() => {});
    await nodeFs.rm(aside, {force: true});
  }
  throw busy();
}

/* ---------- Store ---------- */

function validRun(run) {
  return isRecord(run) && typeof run.id === 'string' && RUN_ID.test(run.id) && STATUSES.has(run.status)
    && PAYLOADS.every(name => run[name] == null || typeof run[name] === 'string');
}

/**
 * Open a data folder. Throws StorageError when it is in use, unreadable, or from a newer version;
 * callers must not carry on with an empty history in those cases.
 */
export async function openStore(dataDir, {fs = nodeFs, lockWaitMs = 4000} = {}) {
  let release;
  try {
    await fs.mkdir(dataDir, {recursive: true, mode: 0o700});
    const directory = await fs.realpath(dataDir);
    release = await acquireLock(directory, lockWaitMs);
    return await load(directory, fs, release);
  } catch (error) {
    await release?.();
    throw typeof error.code === 'string' && !(error instanceof StorageError)
      ? new StorageError('OPEN', describeStorageError(error).replace('save to', 'open'), error) : error;
  }
}

async function load(directory, fs, release) {
  const notices = [];
  const runsDir = path.join(directory, 'runs');
  const storeFile = path.join(directory, 'store.json');
  const settingsFile = path.join(directory, 'settings.json');
  const records = new Map(); // id -> payload references currently committed on disk
  const chains = new Map();  // id -> last write, so writes to one run never overlap
  const runs = [];

  const runDir = id => {
    if (!RUN_ID.test(id)) throw new StorageError('BAD_ID', 'Invalid run identifier.');
    return path.join(runsDir, id);
  };

  function serialize(id, task) {
    const next = (chains.get(id) || Promise.resolve()).catch(() => {}).then(task);
    const settled = next.catch(() => {}).finally(() => { if (chains.get(id) === settled) chains.delete(id); });
    chains.set(id, settled);
    return next;
  }

  // Payload files are named by content and written first. Until run.json names them they are invisible.
  async function commit(id, meta, texts) {
    const dir = runDir(id), previous = records.get(id) || {}, payload = {...previous};
    await fs.mkdir(dir, {recursive: true, mode: 0o700});
    for (const [name, text] of Object.entries(texts)) {
      const hash = sha256(text), file = `${name}.${hash.slice(0, 16)}.md`;
      if (previous[name]?.sha256 === hash) continue;
      await writeAtomic(fs, path.join(dir, file), text);
      payload[name] = {file, bytes: Buffer.byteLength(text), sha256: hash};
    }
    await writeAtomic(fs, path.join(dir, 'run.json'), JSON.stringify({schema: RUN_SCHEMA, run: meta, payload}, null, 2), {backup: true});
    records.set(id, payload);
    if (PAYLOADS.every(name => previous[name]?.file === payload[name]?.file)) return;
    // run.json.bak still names the previous text, so keep one older version and clear the rest.
    const keep = new Set([...Object.values(previous), ...Object.values(payload)].map(ref => ref.file));
    for (const file of await fs.readdir(dir).catch(() => [])) {
      if (PAYLOAD_FILE.test(file) && !keep.has(file)) await fs.rm(path.join(dir, file), {force: true}).catch(() => {});
    }
  }

  function save(job) {
    // Snapshot now: the caller may keep changing the job while this write waits its turn.
    const {report, content, ...rest} = job;
    const meta = JSON.parse(JSON.stringify(rest));
    const texts = Object.fromEntries(Object.entries({report, content}).filter(([, text]) => typeof text === 'string'));
    return serialize(job.id, () => commit(job.id, meta, texts));
  }

  /** Read a run's large text. Damaged or missing text is reported, never returned as if it were whole. */
  async function payload(id, wanted = () => true) {
    await chains.get(id);
    const result = {damaged: []};
    for (const [name, ref] of Object.entries(records.get(id) || {})) {
      if (!wanted(name)) continue;
      try {
        const text = await fs.readFile(path.join(runDir(id), ref.file), 'utf8');
        if (sha256(text) !== ref.sha256) throw new StorageError('DAMAGED', `${ref.file} is damaged.`);
        result[name] = text;
      } catch { result.damaged.push(name); }
    }
    return result;
  }

  function remove(id) {
    return serialize(id, async () => {
      // Renaming first makes the deletion all-or-nothing. Leftovers are cleared at the next start.
      const aside = path.join(runsDir, `.deleted-${randomUUID()}`);
      try { await fs.rename(runDir(id), aside); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      records.delete(id);
      await fs.rm(aside, {recursive: true, force: true}).catch(() => {});
    });
  }

  /* Load */

  const {value: header, damaged: headerDamaged} = await readRecord(fs, storeFile);
  if (header?.schema > STORE_SCHEMA) {
    throw new StorageError('NEWER', 'This data folder was saved by a newer version of YT Watcher. Update the app to open it. Nothing has been changed.');
  }
  if (headerDamaged) notices.push('A small index file was damaged and has been rebuilt. Older runs you had deleted may reappear.');

  await fs.mkdir(runsDir, {recursive: true, mode: 0o700});
  const unreadable = [];
  for (const entry of await fs.readdir(runsDir, {withFileTypes: true})) {
    if (entry.name.startsWith('.deleted-')) { await fs.rm(path.join(runsDir, entry.name), {recursive: true, force: true}).catch(() => {}); continue; }
    if (!entry.isDirectory() || !RUN_ID.test(entry.name)) continue;
    const valid = value => isRecord(value) && validRun(value.run) && value.run.id === entry.name && (value.payload == null || isRecord(value.payload));
    const {value, recovered, damaged} = await readRecord(fs, path.join(runsDir, entry.name, 'run.json'), valid)
      .catch(() => ({damaged: true})); // One unreadable run must not block the others.
    if (value?.schema > RUN_SCHEMA) throw new StorageError('NEWER', 'A saved run came from a newer version of YT Watcher. Update the app to open it. Nothing has been changed.');
    if (damaged) { unreadable.push(entry.name); continue; }
    if (!value) continue; // Created but never committed.
    const refs = {};
    for (const name of PAYLOADS) {
      const ref = value.payload?.[name];
      if (isRecord(ref) && PAYLOAD_FILE.test(ref.file) && ref.file.startsWith(name) && typeof ref.sha256 === 'string') refs[name] = ref;
    }
    records.set(entry.name, refs);
    runs.push(value.run);
    if (recovered) notices.push(`The latest change to “${value.run.title || value.run.videoId || entry.name}” was damaged, so its previous saved state was restored.`);
  }
  if (unreadable.length) notices.push(`${unreadable.length} saved ${unreadable.length === 1 ? 'run is' : 'runs are'} damaged and hidden. The files are untouched in ${runsDir}.`);

  /* Import history from version 1.3 and earlier */

  const legacyFile = path.join(directory, 'runs.json');
  const imported = new Set(Array.isArray(header?.legacy?.ids) ? header.legacy.ids : []);
  let legacyHash = header?.legacy?.sha256 ?? null, legacyText = null;
  try { legacyText = await fs.readFile(legacyFile, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  let importedNow = 0;
  if (legacyText !== null && sha256(legacyText) !== legacyHash) {
    const {runs: found, rejected} = parseLegacy(legacyText);
    if (!found) {
      const copy = path.join(directory, `runs.damaged-${sha256(legacyText).slice(0, 8)}.json`);
      await fs.copyFile(legacyFile, copy);
      notices.push(`Your older history file (runs.json) is damaged and could not be read. It has not been changed, and a copy was kept at ${copy}.`);
    } else {
      for (const run of found) {
        // Skip runs imported before, including ones deleted since: they must not come back.
        if (imported.has(run.id)) continue;
        if (!records.has(run.id) && !unreadable.includes(run.id)) {
          const {report, content, ...meta} = run;
          await commit(run.id, meta, Object.fromEntries(Object.entries({report, content}).filter(([, text]) => typeof text === 'string')));
          const check = await payload(run.id);
          if (check.damaged.length || (typeof report === 'string' && check.report !== report) || (typeof content === 'string' && check.content !== content)) {
            throw new StorageError('MIGRATION', 'Your history could not be copied to the new format safely. The original runs.json has not been changed. Check the disk and reopen YT Watcher.');
          }
          runs.push(meta);
          importedNow++;
        }
        imported.add(run.id);
      }
      if (rejected) notices.push(`${rejected} ${rejected === 1 ? 'entry' : 'entries'} in your older history could not be read. They are still in ${legacyFile}.`);
    }
    legacyHash = sha256(legacyText);
  }
  if (!header || headerDamaged || legacyHash !== (header.legacy?.sha256 ?? null)) {
    await writeAtomic(fs, storeFile, JSON.stringify({schema: STORE_SCHEMA, legacy: {sha256: legacyHash, ids: [...imported]}}, null, 2), {backup: true});
  }
  // Same order as before the split: oldest first.
  runs.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

  /* Settings */

  const loaded = await readRecord(fs, settingsFile);
  if (loaded.damaged) {
    const copy = path.join(directory, `settings.damaged-${sha256(await fs.readFile(settingsFile)).slice(0, 8)}.json`);
    await fs.copyFile(settingsFile, copy);
    notices.push(`Your settings file was damaged, so the defaults are in use. A copy was kept at ${copy}.`);
  } else if (loaded.recovered) notices.push('Your latest settings change was damaged, so your previous settings were restored.');

  let settingsChain = Promise.resolve();
  function saveSettings(value) {
    const text = JSON.stringify(value, null, 2);
    const next = settingsChain.catch(() => {}).then(() => writeAtomic(fs, settingsFile, text, {backup: true}));
    settingsChain = next;
    return next;
  }

  /** The old history file: its size, and why it has to stay, if it does. Null when there is none. */
  async function legacyState() {
    let text;
    try { text = await fs.readFile(legacyFile, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const state = keep => ({bytes: Buffer.byteLength(text), keep});
    const {runs: found, rejected} = parseLegacy(text);
    if (!found || rejected) return state('Part of this file could not be read, so it is kept.');
    if (sha256(text) !== legacyHash || found.some(run => !imported.has(run.id))) return state('This file has changed. Reopen YT Watcher to read it first.');
    if (unreadable.length) return state('Some saved runs are damaged and this file may still hold their text, so it is kept.');
    for (const run of found) {
      // A run that is no longer here was deleted by the person.
      if (records.has(run.id) && (await payload(run.id)).damaged.length) return state('Some saved text is damaged and this file may still hold it, so it is kept.');
    }
    return state(null);
  }

  async function removeLegacy() {
    const state = await legacyState();
    if (state?.keep) throw new StorageError('KEEP', state.keep);
    if (!state) return;
    await fs.rm(legacyFile);
    await syncDirectory(fs, directory);
  }

  async function close() {
    await Promise.all([...chains.values(), settingsChain.catch(() => {})]);
    await release();
  }

  return {directory, runs, notices, unreadable, importedNow, settings: loaded.value, save, payload, remove, saveSettings, legacyState, removeLegacy, close};
}

/** Parse a version 1.3 runs.json. `runs` is null when the file is not a readable list. */
export function parseLegacy(text) {
  let list;
  try { list = JSON.parse(text); } catch { return {runs: null, rejected: 0}; }
  if (!Array.isArray(list)) return {runs: null, rejected: 0};
  const seen = new Set(), runs = [];
  for (const run of list) {
    if (!validRun(run) || seen.has(run.id)) continue;
    seen.add(run.id);
    runs.push(run);
  }
  return {runs, rejected: list.length - runs.length};
}

// Dry run: `node src/storage.mjs --check <data folder>` reports what an import would do. It only reads.
if (process.argv[1] && process.argv[2] === '--check' && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = await nodeFs.readFile(path.join(process.argv[3] || '.', 'runs.json'), 'utf8').catch(() => null);
  const {runs, rejected} = text === null ? {runs: [], rejected: 0} : parseLegacy(text);
  const statuses = {};
  for (const run of runs || []) statuses[run.status] = (statuses[run.status] || 0) + 1;
  console.log(JSON.stringify({found: text !== null, readable: runs !== null, bytes: Buffer.byteLength(text || ''), runs: runs?.length ?? 0, rejected, statuses}, null, 2));
}
