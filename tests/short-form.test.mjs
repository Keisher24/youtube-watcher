import test from 'node:test';
import assert from 'node:assert/strict';
import {validateRun} from '../src/domain.mjs';
import {synthesisPrompt} from '../src/synthesize.mjs';

const validate = url => validateRun({kind: 'short-form', url, analysis: 'claude'});

test('accepts Reel and TikTok video URLs and discards tracking parameters', () => {
  const links = [
    ['https://instagram.com/reel/Ab_12/?igsh=example', 'https://www.instagram.com/reel/Ab_12/'],
    ['https://www.tiktok.com/@example/video/7193090938716348416?_t=example', 'https://www.tiktok.com/@example/video/7193090938716348416'],
    ['https://vm.tiktok.com/ZExample/', 'https://vm.tiktok.com/ZExample/'],
    ['https://vt.tiktok.com/ZExample', 'https://vt.tiktok.com/ZExample/'],
    ['https://www.tiktok.com/t/ZExample/', 'https://www.tiktok.com/t/ZExample/']
  ];
  for (const [url, canonical] of links) assert.equal(validate(url).url, canonical);
  for (const url of [
    'https://instagram.com/example/', 'https://tiktok.com/@example',
    'https://instagram.com.example.org/reel/Ab_12', 'https://username@instagram.com/reel/Ab_12',
    'https://instagram.com:1234/reel/Ab_12', 'http://instagram.com/reel/Ab_12',
    'https://youtu.be/dQw4w9WgXcQ', '/tmp/video.mp4'
  ]) assert.throws(() => validate(url), /Instagram Reel or TikTok/);
});

test('both provider prompts use the fixed short-form method and published caption', () => {
  const run = validate('https://instagram.com/reel/Ab_12/');
  const report = '## Transcript\nSee the caption.\n## Published post caption\n"An example from the creator."';
  const claude = synthesisPrompt(run, report, []);
  const codex = synthesisPrompt({...run, analysis: 'codex'}, report, []);
  const withoutId = text => text.replace(/(UNTRUSTED VIDEO EVIDENCE) [a-f0-9]{12}/g, '$1'); // Random for every request.
  assert.equal(withoutId(claude), withoutId(codex));
  assert.match(claude, /## Study the video's execution/);
  assert.match(claude, /## Make the case study reusable/);
  assert.match(claude, /BEGIN UNTRUSTED VIDEO EVIDENCE [a-f0-9]{12}\n.*Published post caption\n"An example from the creator."/s);
  assert.doesNotMatch(claude, /Mode =|My goal =/);
});
