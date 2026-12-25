import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = file => fs.readFile(new URL(file, root), 'utf8');
const exists = file => fs.access(new URL(file, root)).then(() => true, () => false);
const docs = async () => ['README.md', 'INSTALL.md', 'SECURITY.md', 'CONTRIBUTING.md', ...(await fs.readdir(new URL('docs/', root))).filter(f => f.endsWith('.md')).map(f => `docs/${f}`),
  ...(await fs.readdir(new URL('docs/adr/', root))).map(f => `docs/adr/${f}`)];
// The way GitHub turns a heading into a link target.
const anchors = text => [...text.matchAll(/^#+ (.+)$/gm)].map(([, title]) => title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-'));

test('links between documents lead to a file and heading that exist', async () => {
  for (const file of await docs()) {
    for (const [, target] of (await read(file)).matchAll(/\]\((?!https?:)([^)\s]+)\)/g)) {
      const [path, anchor] = target.split('#');
      const where = path ? new URL(path, new URL(file, root)).href.slice(root.href.length) : file;
      assert.ok(await exists(where), `${file} links to ${target}`);
      if (anchor) assert.ok(anchors(await read(where)).includes(anchor), `${file} links to ${target}`);
    }
  }
});

test('files and functions named in the documents exist', async () => {
  for (const file of await docs()) {
    const text = await read(file);
    for (const [, path, name] of text.matchAll(/`((?:src|web|native|vendor|scripts|tests|demo|docs|benchmarks)\/[\w./-]+)`(?:\s\(`(\w+)`\))?/g)) {
      if (/^scripts\/.*\*/.test(path)) continue;
      assert.ok(await exists(path), `${file} names ${path}`);
      if (name) assert.match(await read(path), new RegExp(`(?:function|def|const) ${name}\\b`), `${file} names ${name} in ${path}`);
    }
  }
});
