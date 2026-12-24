// Installs a model-written SKILL.md into the user's Claude Code or Codex skills folder.
//
// The text came from an AI model that read an untrusted video, and an assistant will later follow
// it as instructions. So installing takes two steps: previewSkill returns the exact text, its
// SHA-256 and the destination, and installSkill writes only the text whose hash the user approved.
import {createHash, randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const SKILL_FILE = 'SKILL.md';
// Windows has no O_NOFOLLOW. The lstat checks below still apply there.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

// An expected refusal. `status` and `details` become the HTTP response.
export class SkillInstallError extends Error {
  constructor(message, status = 400, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function skillHash(body) {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

/* ---------- Review hints ---------- */

// Zero-width, text-direction, tag, variation-selector and control characters. web/app.js marks the
// same set in the preview, so keep the two patterns identical.
const HIDDEN = /[\p{Cf}\p{Zl}\p{Zp}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufe00-\ufe0e\u{e0100}-\u{e01ef}]|\r(?!\n)/gu;
const SHELL_FENCE = /^[ \t]*(?:`{3,}|~{3,})[ \t]*(?:bash|sh|zsh|shell|console|terminal|powershell)\b/im;
const SHELL_COMMAND = /\b(?:curl|wget|sudo|chmod|osascript|npx|(?:npm|pip3?|brew) install|git clone|bash -c|rm -\w+)\b/gi;
const AUTO_RUN = /!`[^`\n]+`|^[ \t]*`{3,}!/m;
const CREDENTIAL = /\b(?:passwords?|passphrases?|api[ _-]?keys?|(?:access|auth|bearer) tokens?|credentials?|private keys?|keychain|cookies)\b|\.(?:env|ssh|aws|netrc)\b/gi;
const URL_TEXT = /https?:\/\/[^\s<>"'`)\]]+/gi;

function unique(matches, limit = 4) {
  const values = [...new Set(matches.map(value => value.toLowerCase()))];
  const more = values.length - limit;
  return values.slice(0, limit).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

function extraFields(body) {
  const front = body.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
  return [...front.matchAll(/^([\w-]+)[ \t]*:/gm)].map(match => match[1])
    .filter(key => !['name', 'description'].includes(key));
}

// Points the reader at parts worth a closer look. These are plain text matches: they miss things and
// flag harmless text, so they inform the user's decision and never block or approve a skill.
export function reviewSkill(body) {
  const hints = [];
  const add = (id, message) => hints.push({id, message});

  const hidden = body.match(HIDDEN)?.length;
  if (hidden) add('hidden', `Contains ${hidden} invisible or text-direction character${hidden > 1 ? 's' : ''}, marked in the text below.`);

  const fields = extraFields(body);
  if (fields.length) add('settings', `Sets extra options (${unique(fields)}) that can change what your assistant may do without asking.`);

  if (AUTO_RUN.test(body)) add('auto-run', 'Contains commands that Claude Code can run by itself when the skill loads.');

  const commands = body.match(SHELL_COMMAND) ?? [];
  if (commands.length) add('shell', `Mentions shell commands (${unique(commands)}).`);
  else if (SHELL_FENCE.test(body)) add('shell', 'Contains a block of shell commands.');

  const secrets = body.match(CREDENTIAL) ?? [];
  if (secrets.length) add('credentials', `Mentions credentials or private files (${unique(secrets)}).`);

  const hosts = (body.match(URL_TEXT) ?? []).map(url => {
    try { return new URL(url).host; } catch { return url.slice(0, 60); }
  });
  if (hosts.length) add('links', `Links to ${unique(hosts)}.`);
  return hints;
}

/* ---------- Destination checks ---------- */

async function lstatOrNull(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// The skills folder itself may be a symlink, for example into a dotfiles repository. That is the
// user's own setup, so follow it once here. Nothing below it may be a symlink.
async function resolveRoot(root) {
  try {
    return await fs.realpath(root);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (await lstatOrNull(root)) throw new SkillInstallError('Your skills folder is a link to a folder that no longer exists.');
    return null;
  }
}

async function readExisting(file) {
  const handle = await fs.open(file, constants.O_RDONLY | NO_FOLLOW);
  try {
    return {content: await handle.readFile(), mode: (await handle.stat()).mode & 0o777};
  } finally {
    await handle.close();
  }
}

// Returns the checked destination and the skill already installed there, if any. Changes nothing.
async function inspect(name, root) {
  if (typeof name !== 'string' || !SKILL_NAME.test(name)) throw new SkillInstallError('This skill has an invalid name.');
  const realRoot = await resolveRoot(root);
  const directory = path.join(realRoot ?? path.resolve(root), name);
  const file = path.join(directory, SKILL_FILE);
  const target = {realRoot, directory, file, directoryExists: false, existing: null};

  const folder = await lstatOrNull(directory);
  if (!folder) return target;
  if (folder.isSymbolicLink()) throw new SkillInstallError(`The ${name} skill folder is a link to another place, so it was left alone.`);
  if (!folder.isDirectory()) throw new SkillInstallError(`A file named ${name} is in the way in your skills folder.`);
  // Compare the parent only: on a case-insensitive disk the folder's own name may differ in case.
  if (path.dirname(await fs.realpath(directory)) !== realRoot) throw new SkillInstallError('That skill folder is outside your skills folder.');
  target.directoryExists = true;

  const current = await lstatOrNull(file);
  if (!current) return target;
  if (!current.isFile()) throw new SkillInstallError(`The existing ${name} ${SKILL_FILE} is a link or a special file, so it was left alone.`);
  target.existing = await readExisting(file);
  return target;
}

/* ---------- Preview and install ---------- */

// Everything the user needs to decide. Never creates or changes a file.
export async function previewSkill(skill, root) {
  const {file, existing} = await inspect(skill.name, root);
  const sha256 = skillHash(skill.body);
  return {
    name: skill.name,
    description: skill.description,
    body: skill.body,
    sha256,
    path: file,
    exists: Boolean(existing),
    unchanged: Boolean(existing) && skillHash(existing.content) === sha256,
    warnings: reviewSkill(skill.body)
  };
}

function alreadyExists(name, file) {
  return new SkillInstallError(`A skill named ${name} already exists.`, 409, {exists: true, path: file});
}

export async function installSkill(skill, root, {sha256, overwrite} = {}) {
  const expected = skillHash(skill.body);
  if (typeof sha256 !== 'string' || !sha256) throw new SkillInstallError('Read and approve this skill before adding it.');
  if (sha256 !== expected) {
    throw new SkillInstallError('This skill changed after you opened it. Read it again before adding it.', 409, {changed: true});
  }

  let target = await inspect(skill.name, root);
  if (!target.realRoot) {
    await fs.mkdir(root, {recursive: true});
    target = await inspect(skill.name, root);
  }
  const {directory, file, directoryExists, existing} = target;
  if (existing) {
    if (skillHash(existing.content) === expected) return {name: skill.name, path: file, unchanged: true};
    if (overwrite !== true) throw alreadyExists(skill.name, file);
  }
  if (!directoryExists) await fs.mkdir(directory);
  try {
    return {name: skill.name, path: file, ...await writeSkill(skill, target)};
  } catch (error) {
    // rmdir removes only an empty folder, so nothing another program added can be lost.
    if (!directoryExists) await fs.rmdir(directory).catch(() => {});
    throw error;
  }
}

// Fails if anything, including a planted link, already has this name.
async function writeNew(file, content, mode) {
  const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, mode);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    await fs.rm(file, {force: true});
    throw error;
  } finally {
    await handle.close();
  }
}

// Keep the replaced version, then move a complete new file into place in one step.
async function writeSkill(skill, {directory, file, existing}) {
  const temporary = path.join(directory, `.${SKILL_FILE}.${randomBytes(12).toString('hex')}.tmp`);
  await writeNew(temporary, skill.body, 0o644);
  let backup;
  try {
    if (existing) {
      const name = `${file}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      await writeNew(name, existing.content, existing.mode);
      backup = name;
    } else if (await lstatOrNull(file)) {
      throw alreadyExists(skill.name, file);
    }
    await fs.rename(temporary, file);
  } catch (error) {
    // The old SKILL.md is still in place, so a backup made a moment ago is not needed.
    await fs.rm(temporary, {force: true});
    if (backup) await fs.rm(backup, {force: true});
    throw error;
  }
  return backup ? {backup} : {};
}
