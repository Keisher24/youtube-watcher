import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {synthesize,usageFromEvents} from '../src/synthesize.mjs';
import {createApp} from '../src/server.mjs';

const job = {id: 'job', modes: ['summary'], prompts: [], instructions: '', goal: '', report: '## Transcript\n[00:03] A concept.'};

// A stand-in CLI that prints the given JSON events, then exits.
function fakeCli(events, {code = 0, answerFile = false} = {}) {
  return (executable, args) => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin.resume();
    proc.stdin.on('finish', async () => {
      for (const event of events) proc.stdout.write(JSON.stringify(event) + '\n');
      if (answerFile) await fs.writeFile(args[args.indexOf('-o') + 1], '## Summary\nAn answer.');
      setImmediate(() => proc.emit('close', code));
    });
    return proc;
  };
}

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-timing-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  return dir;
}

test('usage is read from Claude result and Codex turn events', () => {
  const claude = usageFromEvents([
    '{"type":"system","subtype":"init"}',
    '{"type":"result","duration_api_ms":4200,"usage":{"input_tokens":10,"cache_read_input_tokens":900,"cache_creation_input_tokens":90,"output_tokens":300}}'
  ].join('\n'));
  assert.deepEqual(claude, {apiMs: 4200, inputTokens: 1000, cachedTokens: 900, outputTokens: 300});
  const codex = usageFromEvents('{"type":"thread.started"}\n{"type":"turn.completed","usage":{"input_tokens":800,"cached_input_tokens":200,"output_tokens":150}}\nnot json');
  assert.deepEqual(codex, {inputTokens: 800, cachedTokens: 200, outputTokens: 150});
  assert.deepEqual(usageFromEvents(''), {});
});

test('Claude runs report stage timings, payload size and model usage', async t => {
  const dataDir = await tempDir(t);
  const image = path.join(dataDir, 'evidence/job/frame.jpg');
  await fs.mkdir(path.dirname(image), {recursive: true});
  await fs.writeFile(image, Buffer.alloc(3000));
  const report = `${job.report}\n\n## Frames\n- \`${image}\` (t=00:03, reason=selected)`;
  let timing;
  const events = [
    {type: 'system', subtype: 'init'},
    {type: 'result', subtype: 'success', result: '## Summary\nAn answer.', duration_api_ms: 1234, usage: {input_tokens: 50, output_tokens: 20}}
  ];
  const content = await synthesize({...job, report, analysis: 'claude', model: 'sonnet', effort: 'medium'},
    {dataDir, spawnProcess: fakeCli(events), onTiming: value => { timing = value; }});
  assert.match(content, /An answer/);
  assert.equal(timing.provider, 'claude');
  assert.equal(timing.model, 'sonnet');
  assert.equal(timing.effort, 'medium');
  assert.equal(timing.frames, 1);
  assert.equal(timing.imageBytes, 3000);
  assert.ok(timing.payloadBytes > 4000, 'base64 images make the Claude message larger than the raw image');
  assert.equal(timing.apiMs, 1234);
  assert.equal(timing.outputTokens, 20);
  for (const key of ['prepareMs', 'startupMs', 'cliMs', 'totalMs']) assert.equal(typeof timing[key], 'number', key);
  assert.ok(timing.totalMs >= timing.cliMs);
});

test('Codex runs report timings with defaults, and failures still report', async t => {
  const dataDir = await tempDir(t);
  let timing;
  await synthesize({...job, analysis: 'codex'}, {
    dataDir, onTiming: value => { timing = value; },
    spawnProcess: fakeCli([{type: 'thread.started'}, {type: 'turn.completed', usage: {input_tokens: 70, output_tokens: 30}}], {answerFile: true})
  });
  assert.equal(timing.provider, 'codex');
  assert.equal(timing.model, 'default');
  assert.equal(timing.effort, 'default');
  assert.equal(timing.imageBytes, undefined);
  assert.equal(timing.outputTokens, 30);

  timing = null;
  await assert.rejects(() => synthesize({...job, analysis: 'codex'}, {
    dataDir, onTiming: value => { timing = value; },
    spawnProcess: fakeCli([{type: 'error', message: 'Usage limit reached.'}], {code: 1})
  }), /Usage limit reached/);
  assert.equal(typeof timing.cliMs, 'number', 'a failed run still reports how long it took');
});

test('runs keep their timings in history, including the evidence stage', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-timing-'));
  const app = await createApp({
    dataDir,
    runProcess: async () => ({code: 0, report: job.report, stages: {schemaVersion: 1, ms: {download: 12, transcription: null}}}),
    synthesize: async (j, {onTiming}) => { onTiming({provider: 'claude', cliMs: 5, totalMs: 6}); return '## Summary\nDone.'; }
  });
  // Close the app before removing its folder, so its last history write has somewhere to go.
  t.after(async () => { await app.close(); await fs.rm(dataDir, {recursive: true, force: true}); });
  const created = await app.dispatch('/api/runs', 'POST', {url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', modes: ['summary'], engine: 'local', analysis: 'claude'});
  assert.equal(created.status, 201, JSON.stringify(created.body));
  let run;
  for (let i = 0; i < 100; i++) {
    run = (await app.dispatch('/api/runs/' + created.body.id)).body;
    if (['completed', 'failed'].includes(run.status)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(run.status, 'completed', run.error || run.stage);
  assert.equal(run.timings.evidenceReused, false);
  assert.equal(typeof run.timings.evidenceMs, 'number');
  assert.equal(run.timings.provider, 'claude');
  assert.equal(run.timings.cliMs, 5);
  assert.deepEqual(run.timings.stages.ms, {download: 12, transcription: null}, 'a stage that did not run stays null');
});

test('old notes written without the transcript say so, and other notes do not', async () => {
  const source = await fs.readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('const OLD_PATHS'), source.indexOf('// The steps of a run in progress.'));
  const lost = new Function('PENDING', 'PROVIDERS', `${code}; return lostTranscript;`)(['queued', 'running'], ['codex', 'claude']);
  const report = speech => `- \`/private/frame_1.jpg\` (t=00:01)\n\n## Transcript\n\n\`\`\`\n${speech}\n\`\`\`\n`;
  const slash = report('[00:01] open the and/or menu\n[00:02] and save'), plain = report('[00:01] open the menu\n[00:02] and save');
  const run = (extra = {}) => ({status: 'completed', engine: 'local', analysis: 'codex', content: 'notes', report: slash, timings: {payloadBytes: 40}, ...extra});
  assert.equal(lost(run()), true);
  assert.equal(lost(run({timings: undefined})), true, 'runs from before timings existed');
  assert.equal(lost(run({report: plain})), false, 'the old pattern only matched when the speech had a slash');
  assert.equal(lost(run({timings: {promptBytes: 40, payloadBytes: 40}})), false, 'new runs send the transcript');
  assert.equal(lost(run({timings: {payloadBytes: slash.length + 900}})), false, 'everything was sent');
  for (const other of [{analysis: 'none'}, {engine: 'gemini'}, {status: 'running'}, {content: ''}, {report: undefined}]) assert.equal(lost(run(other)), false);
});
