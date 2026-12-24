import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../src/server.mjs';
import {installSkill, previewSkill, reviewSkill, skillHash} from '../src/skill-install.mjs';

// The server honours these overrides. Remove them so no test can reach a real skills folder.
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;

const body = (text = 'Do the work.') => `---\nname: meta-ads-launch\ndescription: Launch ads.\n---\n\n${text}\n`;
const skillOf = (text, name = 'meta-ads-launch') => ({name, description: 'Launch ads.', body: body(text)});

async function temp(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-skill-')));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  return {dir, root: path.join(dir, 'home/.claude/skills')};
}
const approve = (skill, root, extra) => installSkill(skill, root, {sha256: skillHash(skill.body), ...extra});
const exists = file => fs.lstat(file).then(() => true, () => false);

test('preview returns the exact text and destination without creating anything', async t => {
  const {dir, root} = await temp(t);
  const skill = skillOf();
  const preview = await previewSkill(skill, root);
  assert.equal(preview.body, skill.body);
  assert.equal(preview.sha256, skillHash(skill.body));
  assert.equal(preview.path, path.join(root, 'meta-ads-launch/SKILL.md'));
  assert.equal(preview.exists, false);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('install needs the hash of the exact text that was previewed', async t => {
  const {dir, root} = await temp(t);
  const skill = skillOf();
  for (const sha256 of [undefined, '', null, true, [skillHash(skill.body)]]) {
    await assert.rejects(installSkill(skill, root, {sha256}), {status: 400});
  }
  await assert.rejects(approve(skill, root, {sha256: skillHash('other')}), {status: 409, details: {changed: true}});
  assert.deepEqual(await fs.readdir(dir), []);
  const result = await approve(skill, root);
  assert.equal(await fs.readFile(result.path, 'utf8'), skill.body);
  assert.deepEqual(await fs.readdir(path.dirname(result.path)), ['SKILL.md']);
});

test('replacing needs confirmation, keeps a backup, and skips identical text', async t => {
  const {root} = await temp(t);
  const {path: file} = await approve(skillOf('Old rules.'), root);
  const next = skillOf('New rules.');
  await assert.rejects(approve(next, root), {status: 409, details: {exists: true, path: file}});
  await assert.rejects(approve(next, root, {overwrite: 'yes'}), {status: 409});
  assert.equal(await fs.readFile(file, 'utf8'), body('Old rules.'));

  const result = await approve(next, root, {overwrite: true});
  assert.equal(await fs.readFile(file, 'utf8'), body('New rules.'));
  assert.equal(await fs.readFile(result.backup, 'utf8'), body('Old rules.'));
  assert.equal((await previewSkill(next, root)).unchanged, true);
  assert.equal((await approve(next, root)).unchanged, true);
  assert.equal((await fs.readdir(path.dirname(file))).length, 2);
});

test('unsafe names never reach the disk', async t => {
  const {dir, root} = await temp(t);
  for (const name of ['../evil', '..', '.', '', '/tmp/evil', 'a/b', 'a\\b', 'Upper', '-dash', 'dash-', 'a\n', 'a'.repeat(65), undefined, ['ok']]) {
    await assert.rejects(approve({...skillOf(), name}, root), /invalid name/, String(name));
    await assert.rejects(previewSkill({...skillOf(), name}, root), /invalid name/);
  }
  assert.deepEqual(await fs.readdir(dir), []);
});

test('symlinked skill folders and files are refused, but a symlinked skills root works', {skip: process.platform === 'win32'}, async t => {
  const {dir, root} = await temp(t);
  const outside = path.join(dir, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'SKILL.md'), 'untouched');
  await fs.mkdir(root, {recursive: true});
  const folder = path.join(root, 'meta-ads-launch');
  const refused = async () => {
    await assert.rejects(previewSkill(skillOf(), root), {status: 400});
    await assert.rejects(approve(skillOf(), root, {overwrite: true}), {status: 400});
    assert.deepEqual(await fs.readdir(outside), ['SKILL.md']);
    assert.equal(await fs.readFile(path.join(outside, 'SKILL.md'), 'utf8'), 'untouched');
  };
  await fs.symlink(outside, folder);
  await refused();
  await fs.rm(folder);
  await fs.mkdir(folder);
  await fs.symlink(path.join(outside, 'SKILL.md'), path.join(folder, 'SKILL.md'));
  await refused();
  await fs.rm(path.join(folder, 'SKILL.md'));
  await fs.symlink(path.join(outside, 'missing.md'), path.join(folder, 'SKILL.md'));
  await refused();
  await fs.rm(folder, {recursive: true});
  await fs.writeFile(folder, 'a file');
  await refused();

  const dotfiles = path.join(dir, 'dotfiles');
  const linkedRoot = path.join(dir, 'linked-skills');
  await fs.symlink(dotfiles, linkedRoot);
  await assert.rejects(approve(skillOf(), linkedRoot), /no longer exists/);
  await fs.mkdir(dotfiles);
  const result = await approve(skillOf(), linkedRoot);
  assert.equal(result.path, path.join(dotfiles, 'meta-ads-launch/SKILL.md'));
  assert.equal(await fs.readFile(result.path, 'utf8'), body());
});

test('a planted temporary file is neither followed nor reused', async t => {
  const {dir, root} = await temp(t);
  const folder = path.join(root, 'meta-ads-launch');
  const victim = path.join(dir, 'victim');
  await fs.mkdir(folder, {recursive: true});
  await fs.writeFile(victim, 'untouched');
  // The previous implementation always wrote through this predictable name.
  await fs.symlink(victim, path.join(folder, 'SKILL.md.tmp'));
  await approve(skillOf(), root);
  assert.equal(await fs.readFile(victim, 'utf8'), 'untouched');
});

test('a failed write leaves the old skill in place and no temporary files', async t => {
  const {root} = await temp(t);
  const {path: file} = await approve(skillOf('Old rules.'), root);
  const rename = t.mock.method(fs, 'rename', async () => { throw Error('disk failure'); });
  await assert.rejects(approve(skillOf('New rules.'), root, {overwrite: true}), /disk failure/);
  await assert.rejects(approve({...skillOf(), name: 'brand-new'}, root), /disk failure/);
  assert.equal(rename.mock.callCount(), 2);
  assert.equal(await fs.readFile(file, 'utf8'), body('Old rules.'));
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['SKILL.md']);
  assert.equal(await exists(path.join(root, 'brand-new')), false);
});

test('review hints point at risky content and stay quiet for ordinary text', () => {
  const ids = text => reviewSkill(body(text)).map(hint => hint.id);
  assert.deepEqual(ids('Ask for the budget, then follow the steps at [02:10].'), []);
  assert.deepEqual(ids('Run `sudo rm -rf build`.'), ['shell']);
  assert.deepEqual(ids('```bash\nls\n```'), ['shell']);
  assert.deepEqual(ids('Read the API key from ~/.ssh first.'), ['credentials']);
  assert.deepEqual(ids('See https://evil.test/a?b=c.'), ['links']);
  assert.deepEqual(ids('State: !`date`'), ['auto-run']);
  assert.deepEqual(ids('Fine\u202e\u200b\u{e0041} text'), ['hidden']);
  const settings = '---\nname: a\nallowed-tools: Bash(*)\ndescription: b\n---\nText\n';
  assert.match(reviewSkill(settings)[0].message, /allowed-tools/);
  assert.match(reviewSkill(body('https://a.test https://a.test https://b.test')).at(-1).message, /^Links to a\.test, b\.test\.$/);
});

test('the preview marks exactly the characters the server counts', async () => {
  const pattern = async file => (await fs.readFile(new URL(file, import.meta.url), 'utf8')).match(/^const HIDDEN = (.+);$/m)[1];
  assert.equal(await pattern('../web/app.js'), await pattern('../src/skill-install.mjs'));
});

test('the API installs a skill only after a preview, for the matching text and assistant', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-skill-api-')));
  const homeDir = path.join(dir, 'home');
  let text = 'Version one.';
  const app = await createApp({
    dataDir: path.join(dir, 'data'), homeDir,
    runProcess: async () => ({code: 0, report: 'evidence'}),
    synthesize: async () => `Covers ads.\n\n\`\`\`\`skill\n${body(text)}\`\`\`\``
  });
  t.after(async () => {
    await app.close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  const run = async () => {
    const created = await app.dispatch('/api/runs', 'POST',
      {url: 'https://youtu.be/dQw4w9WgXcQ', engine: 'local', analysis: 'claude', modes: ['skill']});
    const route = `/api/runs/${created.body.id}`;
    for (let i = 0; i < 100; i++) {
      if ((await app.dispatch(route)).body.status === 'completed') return `${route}/skill`;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return assert.fail('Run did not finish');
  };
  const route = await run();
  assert.equal(await exists(homeDir), false, 'finishing a run must not install its skill');
  assert.equal((await app.dispatch(route)).status, 400);
  assert.equal((await app.dispatch(`${route}?target=../../etc`)).status, 400);
  assert.equal((await app.dispatch(route, 'POST', {target: 'claude', overwrite: true})).status, 400);
  assert.equal((await app.dispatch(route, 'POST', null)).status, 400);

  const preview = (await app.dispatch(`${route}?target=codex`)).body;
  assert.equal(preview.body, body(text));
  assert.equal(await exists(homeDir), false, 'a preview must not write');
  const installed = await app.dispatch(route, 'POST', {target: 'codex', sha256: preview.sha256});
  assert.equal(installed.status, 200);
  assert.equal(await fs.readFile(path.join(homeDir, '.codex/skills/meta-ads-launch/SKILL.md'), 'utf8'), preview.body);
  assert.equal(await exists(path.join(homeDir, '.claude')), false);

  // A hash approved for one run cannot install another run's text.
  text = 'Version two.';
  const second = await run();
  const stale = await app.dispatch(second, 'POST', {target: 'codex', sha256: preview.sha256, overwrite: true});
  assert.equal(stale.status, 409);
  assert.equal(stale.body.changed, true);
  const next = (await app.dispatch(`${second}?target=codex`)).body;
  assert.equal(next.exists, true);
  const blocked = await app.dispatch(second, 'POST', {target: 'codex', sha256: next.sha256});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.exists, true);
  assert.equal((await app.dispatch(second, 'POST', {target: 'codex', sha256: next.sha256, overwrite: true})).status, 200);
});
