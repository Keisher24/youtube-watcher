import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {spawnSync} from 'node:child_process';

const python = process.env.YT_WATCHER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const run = args => spawnSync(python, ['-B', ...args], {encoding: 'utf8', env: {...process.env, PYTHONUTF8: '1'}});

test('benchmark memory covers the whole process tree and nothing else', () => {
  const result = run(['-c', String.raw`
import sys
sys.path.insert(0, 'scripts')
from bench import parse_ps, spread, tree_rss
rows = parse_ps('''  10   1  100 /usr/bin/python3
  11  10  200 /opt/some dir/ffmpeg
  12  11 4000 whisperx
  13   1 9999 unrelated
broken line''')
assert tree_rss(rows, 10) == (4300, 'whisperx')
assert tree_rss(rows, 99) == (0, None)
assert spread([3, 1, 2]) == '2.0 (1.0-3.0)'
assert spread([]) == spread([1, None]) == 'not measured'
`]);
  assert.equal(result.status, 0, result.stderr);
});

test('benchmark captions repeat with exact offsets and parse back to the same times', () => {
  const result = run(['-c', String.raw`
import sys, tempfile
from pathlib import Path
sys.path[:0] = ['scripts', 'vendor/watch']
from bench_fixtures import build_vtt
from transcribe import parse_vtt
with tempfile.TemporaryDirectory() as folder:
    path = Path(folder, 'a.vtt')
    path.write_text(build_vtt([(0, 1.5, 'One'), (2, 3.25, 'Two')], repeats=2, period=3600))
    assert [(s['start'], s['end']) for s in parse_vtt(str(path))] == [(0, 1.5), (2, 3.25), (3600, 3601.5), (3602, 3603.25)]
`]);
  assert.equal(result.status, 0, result.stderr);
});

test('benchmarks refuse to start a local AI model without the matching flag', () => {
  for (const [args, flag] of [
    [['scripts/bench.py', '--cases', 'uncaptioned-motion-5'], /--whisperx/],
    [['scripts/bench.py', '--whisperx', '--cases', 'uncaptioned-motion-60'], /--allow-long-transcription/],
    [['scripts/bench_experiments.py', 'overlap'], /--whisperx/]
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, flag);
  }
});

test('every benchmark table in the docs is generated from the committed raw results', async () => {
  const docs = (await fs.readFile('docs/BENCHMARKS.md', 'utf8')).replaceAll('\r\n', '\n');
  const tables = [...docs.matchAll(/<!-- (scripts\/\S+) (--render|--compare) ([^>]+?) -->\n([\s\S]*?)\n<!-- end -->/g)];
  assert.ok(tables.length >= 4);
  for (const [, script, mode, files, table] of tables) {
    const results = files.split(' ');
    const rendered = run([script, mode, ...results]);
    assert.equal(rendered.status, 0, rendered.stderr);
    assert.equal(rendered.stdout.replaceAll('\r\n', '\n').trim(), table.trim(), files);
    for (const file of results) assert.doesNotMatch(await fs.readFile(file, 'utf8'), /\/Users\/|\/home\//);
  }
});
