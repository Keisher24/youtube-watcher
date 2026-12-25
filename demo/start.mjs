// `npm run demo`: the real app with a prepared sample video and a stand-in for the AI.
// It needs only Node.js. It uses no network, no account and no AI, and never opens the real library.
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createApp} from '../src/server.mjs';
import {synthesize} from '../src/synthesize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIDEO = 'YTWatchDemo';
export const DEMO_URL = `https://www.youtube.com/watch?v=${VIDEO}`;

/** `failOnce` makes the first AI request fail, to show that the evidence is kept and only the AI step is repeated. */
export async function createDemo({dataDir, delayMs = 2500, failOnce = false}) {
  let fail = failOnce;
  // Copies evidence that the real pipeline made earlier (scripts/make_demo.py) to where a normal run would save it.
  async function runProcess(job, {signal, onLog}) {
    if (job.videoId !== VIDEO || job.kind === 'short-form' || job.engine !== 'local') throw Error(`The demo only knows its sample video, processed on this computer: ${DEMO_URL}`);
    if (job.start || job.end || job.detail !== 'balanced') throw Error('The demo uses evidence prepared in advance, so clear the start and end times and keep the default frames.');
    onLog('Copying the prepared transcript and frames…\n');
    await wait(delayMs / 2, undefined, {signal});
    const folder = path.join(dataDir, 'evidence', job.id, 'watch-demo');
    await fs.cp(path.join(HERE, 'evidence'), folder, {recursive: true});
    const report = (await fs.readFile(path.join(folder, 'report.md'), 'utf8')).replaceAll('\r\n', '\n').replaceAll('{{EVIDENCE}}', folder);
    return {code: 0, report, manifest: 'watch-demo/manifest.json'};
  }
  return createApp({
    dataDir, runProcess, lookupTitle: null,
    // Skills added in the demo go to the demo's own folder.
    homeDir: path.join(dataDir, 'home'),
    demo: {url: DEMO_URL},
    getStatus: async () => ({local: {ready: true, whisperxReady: true, missingTools: []}, tools: {}, geminiReady: false}),
    setupProcess: async () => { throw Error('The demo does not install anything.'); },
    synthesize: (job, context) => synthesize(job, {...context, executable: process.execPath, spawnProcess: (node, args, options) => {
      const env = {...options.env, DEMO_DELAY_MS: String(delayMs), DEMO_FAIL: fail ? '1' : '0'};
      fail = false;
      return spawn(node, [path.join(HERE, 'stand-in.mjs'), job.analysis, ...args], {...options, env});
    }})
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flags = new Set(process.argv.slice(2)), dataDir = path.join(HERE, '..', '.data', 'demo');
  // These would send a skill added in the demo to the person's real folders.
  delete process.env.CLAUDE_CONFIG_DIR; delete process.env.CODEX_HOME;
  if (flags.has('--fresh')) await fs.rm(dataDir, {recursive: true, force: true});
  const app = await createDemo({dataDir, failOnce: flags.has('--fail-once')}).catch(error => { console.error(error.message); process.exit(1); });
  const url = await app.listen(Number(process.env.PORT || 0));
  console.log(`YT Watcher demo. No AI, account or network is used.\n\n  ${url}\n\nPress Control-C to stop.`);
  if (process.platform === 'darwin' && !flags.has('--no-open')) spawn('open', [url], {stdio: 'ignore'}).on('error', () => {});
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void app.close().then(() => process.exit(0)); });
}
