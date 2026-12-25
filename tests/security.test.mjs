import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../src/server.mjs';
import {prepareSynthesis} from '../src/synthesize.mjs';
import {codexPolicy,providerEnv,providerError} from '../src/provider-security.mjs';
import {claudeArgs} from '../src/synthesize.mjs';
import {redact,redactForDiagnostics,runChild} from '../src/runtime.mjs';
import {spawn} from 'node:child_process';
import readline from 'node:readline';
import vm from 'node:vm';

const input={url:'https://youtu.be/dQw4w9WgXcQ',engine:'local',analysis:'codex',modes:['summary']};
test('provider subprocesses receive only their own CLI store and a minimal environment',()=>{
  const env={HOME:'/home/test',PATH:'/bin',CODEX_HOME:'/test/codex',CLAUDE_CONFIG_DIR:'/test/claude',
    OPENAI_API_KEY:'dummy',ANTHROPIC_API_KEY:'dummy',BASH_ENV:'/tmp/hook',DYLD_INSERT_LIBRARIES:'/tmp/lib'};
  for(const id of ['codex','claude']){
    const result=providerEnv(id,env);
    for(const key of ['OPENAI_API_KEY','ANTHROPIC_API_KEY','BASH_ENV','DYLD_INSERT_LIBRARIES'])assert.ok(!(key in result));
    assert.equal(result.CODEX_HOME,id==='codex'?env.CODEX_HOME:undefined);
    assert.equal(result.CLAUDE_CONFIG_DIR,id==='claude'?env.CLAUDE_CONFIG_DIR:undefined);
  }
  assert.match(providerError('codex','HTTP 401'),/codex login/);
  assert.match(providerError('claude','HTTP 429'),/other provider/);
});

test('regeneration switches providers, preserves both answers, and shares frames without extracting again',async t=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'watcher-regenerate-'));
  let extractions=0;
  const app=await createApp({dataDir,runProcess:async job=>{
    extractions++;
    const dir=path.join(dataDir,'evidence',job.id);
    await fs.mkdir(dir,{recursive:true});
    const frame=path.join(dir,'frame.jpg');
    await fs.writeFile(frame,'fixture-image');
    return {code:0,report:`## Frames\n- \`${frame}\` (t=00:02)\n\n## Transcript\nTest transcript.`};
  },synthesize:async job=>{
    const {frames}=await prepareSynthesis(job,{dataDir});
    assert.equal(await fs.readFile(frames[0].file,'utf8'),'fixture-image');
    return `Answer from ${job.analysis}`;
  }});
  t.after(async()=>{await app.close();await fs.rm(dataDir,{recursive:true,force:true});});
  const wait=async id=>{
    for(let i=0;i<100;i++){
      const result=(await app.dispatch(`/api/runs/${id}`)).body;
      if(!['queued','running'].includes(result.status))return result;
      await new Promise(r=>setTimeout(r,5));
    }
    assert.fail('Run did not finish');
  };
  const first=(await app.dispatch('/api/runs','POST',input)).body;
  assert.equal((await wait(first.id)).content,'Answer from codex');
  const regen=await app.dispatch(`/api/runs/${first.id}/regenerate`,'POST',{analysis:'claude',model:'claude-sonnet-5-5',effort:'high',evidenceId:'malicious'});
  assert.equal(regen.status,201);
  const second=await wait(regen.body.id);
  assert.equal(second.content,'Answer from claude');
  assert.equal(second.model, 'claude-sonnet-5-5');
  assert.equal(second.effort, 'high');
  assert.equal(second.evidenceId,first.id);
  assert.equal(extractions,1);
  assert.equal((await wait(first.id)).content,'Answer from codex');
  await app.dispatch(`/api/runs/${first.id}`,'DELETE');
  assert.equal((await app.dispatch(`/api/runs/${second.id}/frame?index=0`)).data.toString(),'fixture-image');
  await app.dispatch(`/api/runs/${second.id}`,'DELETE');
  await assert.rejects(fs.access(path.join(dataDir,'evidence',first.id)),{code:'ENOENT'});
});

test('queue waits for cancellation cleanup before marking cancelled or running next job',async t=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'watcher-cancel-order-'));
  let release,calls=0;
  const app=await createApp({dataDir,runProcess:async(job,{signal})=>{calls++;if(calls===1)await new Promise((resolve,reject)=>{release=()=>reject(Error('Cancelled.'));signal.addEventListener('abort',()=>{}, {once:true});});return{code:0,report:'ok'};}});
  t.after(async()=>{release?.();await app.close();await fs.rm(dataDir,{recursive:true,force:true});});
  const first=(await app.dispatch('/api/runs','POST',{...input,analysis:'none'})).body;
  while(!release)await new Promise(r=>setTimeout(r,5));
  await app.dispatch('/api/runs','POST',{...input,analysis:'none'});
  await app.dispatch(`/api/runs/${first.id}/cancel`,'POST',{});
  assert.equal((await app.dispatch(`/api/runs/${first.id}`)).body.status,'running');
  assert.equal(calls,1);
  release();
  for(let i=0;i<100;i++){if(calls===2)break;await new Promise(r=>setTimeout(r,5));}
  assert.equal(calls,2);assert.equal((await app.dispatch(`/api/runs/${first.id}`)).body.status,'cancelled');
});

// Bootstrap checks CLI sign-in. Point both at a missing file so these tests never start a real provider.
process.env.YT_WATCHER_CODEX = process.env.YT_WATCHER_CLAUDE = path.join(os.tmpdir(), 'watcher-no-such-cli');

/* ---------- Local API guards ---------- */
async function fixture(t, options = {}) {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-security-')));
  const app = await createApp({
    dataDir, homeDir: dataDir, getStatus: async () => ({}),
    runProcess: async () => ({code: 0, report: 'ok'}), ...options
  });
  t.after(async () => {
    await app.close();
    await fs.rm(dataDir, {recursive: true, force: true});
  });
  return {app, dataDir};
}
async function finished(app, body = {...input, analysis: 'none'}) {
  const {id} = (await app.dispatch('/api/runs', 'POST', body)).body;
  for (let i = 0; i < 100; i++) {
    const run = (await app.dispatch(`/api/runs/${id}`)).body;
    if (!['queued', 'running'].includes(run.status)) return run;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return assert.fail('Run did not finish');
}

test('every API method needs the token, the loopback host, the same origin and JSON', async t => {
  const {app} = await fixture(t);
  const status = async (headers, method = 'GET', route = '/api/runs') =>
    (await app.dispatch(route, method, method === 'GET' ? undefined : {}, headers)).status;
  assert.equal(await status({}), 200);
  for (const host of ['localhost:1', 'evil.test', '127.0.0.1.evil.test:1', '127.0.0.1', '127.0.0.1:1@evil.test', '[::1]:1']) {
    assert.equal(await status({host}), 403, host);
  }
  for (const origin of ['null', 'https://127.0.0.1:1', 'http://127.0.0.1:2', 'http://localhost:1']) {
    assert.equal(await status({origin}), 403, origin);
  }
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(await status({'x-watcher-token': '0'.repeat(64)}, method), 401, method);
    assert.equal(await status({'x-watcher-token': 'é'.repeat(64)}, method), 401, method);
    assert.equal(await status({'x-watcher-token': 'short'}, method), 401, method);
  }
  assert.equal(await status({'x-watcher-token': ''}, 'GET', '/api/runs?token=' + '0'.repeat(64)), 401);
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', undefined]) {
    assert.equal(await status({'content-type': type}, 'POST'), 415, type);
  }
});

test('static files come from a fixed list, whatever the path looks like', async t => {
  const {app} = await fixture(t);
  for (const route of ['/../package.json', '/%2e%2e/package.json', '/web/app.js', '/app.js/..%2f..%2fpackage.json', '/api/../src/server.mjs', '//etc/passwd']) {
    assert.equal((await app.dispatch(route)).status, 404, route);
  }
  assert.equal((await app.dispatch('/', 'POST', {})).status, 405);
});

test('the frame route serves only files inside its own evidence folder', {skip: process.platform === 'win32'}, async t => {
  let dataDir;
  const fixtureApp = await fixture(t, {runProcess: async job => {
    const dir = path.join(dataDir, 'evidence', job.id);
    const sibling = path.join(dataDir, 'evidence', job.id + '-other');
    await fs.mkdir(dir, {recursive: true});
    await fs.mkdir(sibling);
    const secret = path.join(dataDir, 'secret.jpg');
    await fs.writeFile(secret, 'secret');
    await fs.writeFile(path.join(sibling, 'a.jpg'), 'secret');
    await fs.writeFile(path.join(dir, 'real.jpg'), 'frame');
    await fs.symlink(secret, path.join(dir, 'link.jpg'));
    const files = [path.join(dir, 'real.jpg'), secret, path.join(dir, 'link.jpg'),
      `${dir}/../${path.basename(sibling)}/a.jpg`, path.join(sibling, 'a.jpg'), path.join(dir, 'gone.jpg')];
    return {code: 0, report: ['## Frames', ...files.map(file => `- \`${file}\` (t=00:01)`)].join('\n')};
  }});
  dataDir = fixtureApp.dataDir;
  const {app} = fixtureApp;
  const run = await finished(app);
  const frame = index => app.dispatch(`/api/runs/${run.id}/frame?index=${index}`);
  assert.equal((await frame(0)).data.toString(), 'frame');
  for (const index of [1, 2, 3, 4]) {
    const result = await frame(index);
    assert.equal(result.status, 403, `index ${index}`);
    assert.doesNotMatch(result.data.toString(), /secret/);
  }
  const missing = await frame(5);
  assert.equal(missing.status, 404);
  assert.ok(!missing.data.toString().includes(dataDir), 'the error does not reveal a local path');
  for (const index of ['6', '-1', '0.5', 'x', '__proto__']) assert.equal((await frame(index)).status, 404, index);
  assert.equal((await app.dispatch('/api/runs/..%2f..%2fetc/frame?index=0')).status, 404);
});

test('the native bridge rejects malformed and non-API messages and keeps running', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-bridge-'));
  const child = spawn(process.execPath, ['src/bridge.mjs'], {
    env: {...process.env, HOME: root, USERPROFILE: root, YT_WATCHER_DATA: path.join(root, 'data')},
    stdio: ['pipe', 'pipe', 'ignore']
  });
  const closed = new Promise(resolve => child.on('close', resolve));
  t.after(async () => {
    child.stdin.end();
    await closed;
    await fs.rm(root, {recursive: true, force: true});
  });
  const replies = readline.createInterface({input: child.stdout})[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await replies.next()).value);
  assert.equal((await next()).ready, true);
  const bad = ['not json', 'null', '[]', '{"id":"a"}', '{"id":"b","route":7}', '{"id":"c","route":"/package.json"}',
    '{"id":"d","route":"file:///etc/passwd"}', '{"id":"e","route":"http://evil.test/api/runs"}'];
  for (const message of bad) {
    child.stdin.write(message + '\n');
    assert.equal((await next()).status, 500, message);
  }
  child.stdin.write('{"id":"f","route":"/api/../src/server.mjs","method":"GET"}\n');
  assert.equal((await next()).status, 404);
  child.stdin.write('{"id":"ok","route":"/api/runs","method":"GET"}\n');
  assert.deepEqual(await next().then(({id, status, body}) => ({id, status, body})), {id: 'ok', status: 200, body: []});
});

/* ---------- Markdown rendering ---------- */
// web/app.js is a browser module with no exports, so run its real renderer source on its own.
async function loadRenderer() {
  const source = await fs.readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const line = start => source.split('\n').find(text => text.startsWith(start));
  const renderer = source.slice(source.indexOf('/* ---------- Markdown'), source.indexOf('/* ---------- Settings'));
  assert.ok(renderer.includes('function markdown('));
  return vm.runInNewContext(`const token = 'T';\n${line('const esc = ')}\n${line('const frameList = ')}\n${renderer}\nmarkdown;`);
}
// Read tags the way a browser does, so a quote or bracket inside an attribute value is not a new tag.
function tagsIn(html) {
  const tags = [];
  const tag = /<(\/?)([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/y;
  for (let at = html.indexOf('<'); at >= 0; at = html.indexOf('<', at)) {
    tag.lastIndex = at;
    const match = tag.exec(html);
    assert.ok(match, 'broken tag: ' + html.slice(at, at + 80));
    const attributes = [...match[3].matchAll(/([^\s=/"']+)(?:="([^"]*)")?/g)].map(([, name, value]) => [name, value]);
    tags.push({name: match[2], attributes});
    at = tag.lastIndex;
  }
  return tags;
}
function assertSafe(html, source) {
  const allowed = {
    a: ['class', 'href', 'target', 'rel'], img: ['class', 'loading', 'src', 'alt'], li: ['class'], div: ['class'],
    input: ['type', 'disabled', 'checked']
  };
  const plain = ['p', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'strong', 'em', 'code', 'pre', 'blockquote', 'hr',
    'table', 'thead', 'tbody', 'tr', 'th', 'td'];
  for (const {name, attributes} of tagsIn(html)) {
    assert.ok(name in allowed || plain.includes(name), `<${name}> from ${JSON.stringify(source)}`);
    for (const [key, value] of attributes) {
      assert.ok(allowed[name]?.includes(key), `${name} ${key} from ${JSON.stringify(source)}`);
      if (key === 'href') assert.match(value, /^https?:\/\//);
      if (key === 'src') assert.match(value, /^\/api\/runs\/run-id\/frame\?index=\d+&token=T$/);
    }
  }
}

test('hostile Markdown cannot create scripts, handlers, unsafe links or remote images', async () => {
  const markdown = await loadRenderer();
  const run = {id: 'run-id', frames: [{time: '00:01"><img src=x onerror=alert(1)>'}]};
  const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  const payloads = [
    '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '# <svg onload=alert(1)>', '> <iframe src=//evil.test>',
    '[x](javascript:alert(1))', '[x](JaVaScRiPt:alert(1))', '[x](data:text/html,<script>1</script>)',
    '[x](https://evil.test/"onmouseover="alert(1))', '[x" onclick="alert(1)](https://evil.test)',
    "[x](https://evil.test/'onmouseover='alert(1))", '![x](https://evil.test/pixel.png)',
    '[00:10](https://evil.test/[00:10])', '`<b>`<i>`', '[`"><script>`](https://evil.test/`"><script>`)',
    '\u00000\u0000 `"><script>alert(1)</script>`', '| <b> | b |\n|---|---|\n| <img src=x onerror=1> | `<x>` |',
    '```"><script>\n</code></pre><script>alert(1)</script>\n```', '```skill\n</code><script>\n```',
    '- [x] <input autofocus onfocus=alert(1)>', '<!--frame:1-->', '<!--frame:2-->', '<!--frame:1--><script>',
    '**[x](https://a.test/*b*)**', '&lt;script&gt;', '<a href="obsidian://open">x</a>'
  ];
  for (const source of payloads) assertSafe(markdown(source, url, run), source);
  assert.doesNotMatch(markdown('![x](https://evil.test/pixel.png)', url, run), /<img/);
  assert.match(markdown('<!--frame:1-->', url, run), /^<img class="note-frame"/);

  // Join random fragments, so escaping also holds where the renderer's replacements overlap.
  const parts = ['<script>', '"', "'", '>', '`', '```', '**', '*', '[', ']', '(', ')', '](https://e.test/', '[00:10]',
    '\u0000', '0', '\n', '|', '---', '- ', '# ', '> ', 'onerror=', 'javascript:', '&', '<!--frame:1-->', ' '];
  let seed = 7;
  const random = n => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let i = 0; i < 20000; i++) {
    const source = Array.from({length: 2 + random(12)}, () => parts[random(parts.length)]).join('');
    assertSafe(markdown(source, url, run), source);
  }
});

/* ---------- Native shell and providers ---------- */
// Swift is not compiled here. This guards the source against an accidental change to the allowlists.
test('the Mac shell opens only web and obsidian://open links and trusts only its own page', async () => {
  const swift = await fs.readFile(new URL('../native/Watcher.swift', import.meta.url), 'utf8');
  assert.match(swift, /func openExternal\(_ url: URL\) \{ if \["https", "http"\]\.contains\(url\.scheme \?\? ""\) \|\| \(url\.scheme == "obsidian" && url\.host == "open"\) \{ NSWorkspace\.shared\.open\(url\) \} \}/);
  assert.match(swift, /guard message\.frameInfo\.isMainFrame, let url = message\.frameInfo\.request\.url, isLocal\(url\)/);
  assert.match(swift, /func isLocal\(_ url: URL\) -> Bool \{ url\.host == "app" && url\.scheme == "watcher" \}/);
});

test('provider restrictions stay complete', () => {
  const after = (args, flag) => args[args.indexOf(flag) + 1];
  const claude = claudeArgs();
  assert.equal(after(claude, '--tools'), '');
  assert.equal(after(claude, '--setting-sources'), '');
  assert.deepEqual(JSON.parse(after(claude, '--mcp-config')), {mcpServers: {}});
  assert.equal(JSON.parse(after(claude, '--settings')).disableAllHooks, true);
  assert.equal(after(claude, '--permission-mode'), 'dontAsk');
  for (const setting of ['permissions.watcher.network.enabled=false', 'approval_policy="never"', 'web_search="disabled"',
    'mcp_servers={}', 'plugins={}', 'shell_environment_policy.inherit="none"', 'project_doc_max_bytes=0']) {
    assert.equal(codexPolicy[codexPolicy.indexOf(setting) - 1], '-c', setting);
  }
  const disabled = codexPolicy.filter((value, i) => codexPolicy[i - 1] === '--disable');
  for (const feature of ['shell_tool', 'apps', 'plugins', 'hooks', 'multi_agent', 'remote_control', 'code_mode']) {
    assert.ok(disabled.includes(feature), feature);
  }
  for (const arg of [...claude, ...codexPolicy]) assert.doesNotMatch(arg, /dangerous|bypass|yolo|skip-permissions/i);
});

/* ---------- Redaction ---------- */
// Assembled at run time so no key-shaped text sits in the repository.
const fake = (prefix, length = 40) => prefix + 'a1B2c3D4'.repeat(20).slice(0, length);

test('redaction covers common credential forms', () => {
  const keys = [fake('sk-ant-api03-'), fake('sk-ant-oat01-'), fake('sk-proj-'), fake('sk-'), fake('AIza', 35), fake('ya29.'),
    fake('ghp_'), fake('gho_'), fake('github_pat_'), 'AKIA' + 'ABCDEFGH23456789', 'ASIA' + 'ABCDEFGH23456789',
    fake('hf_'), fake('gsk_'), fake('xoxb-'), [fake('eyJ'), fake('eyJ'), fake('')].join('.')];
  for (const key of keys) assert.equal(redact(`Error: ${key} was rejected`), 'Error: [redacted credential] was rejected');

  const value = fake('');
  const named = [`Authorization: Bearer ${value}`, 'Authorization: Basic dXNlcg==', `authorization: ${value}`, `Bearer ${value}`,
    `{"authorization":"Bearer ${value}"}`, `Cookie: SID=${value}; HSID=plainvalue`, `Set-Cookie: session=${value}; Path=/`,
    `x-api-key: ${value}`, `"refresh_token": "${value}"`, `AWS_SECRET_ACCESS_KEY=${value}`, `https://a.test/?token=${value}`,
    'https://bob:hunter2@a.test/x'];
  for (const text of named) {
    const safe = redact(text);
    assert.match(safe, /\[redacted credential\]/, text);
    for (const secret of [value, 'dXNlcg', 'plainvalue', 'hunter2']) assert.ok(!safe.includes(secret), safe);
  }
  const pem = `-----BEGIN PRIVATE KEY-----\n${value}\n-----END PRIVATE KEY-----`;
  assert.equal(redact(`key:\n${pem}\nend`), 'key:\n[redacted credential]\nend');
});

test('redaction keeps useful error text readable', () => {
  for (const text of [
    'HTTP 401 Bearer authentication_error: invalid api key', 'api_key: not_configured', 'Cookies are required. Use --cookies FILE.',
    "ENOENT: no such file or directory, open '/Users/me/Library/Application Support/YT Watcher/runs.json'",
    'risk-management-and-position-sizing-explained', 'Unexpected token } in JSON at position 120',
    'http://127.0.0.1:52100/api/runs failed for a@b.test', 'Authorization failed. Run codex login.'
  ]) assert.equal(redact(text), text);
  assert.match(providerError('claude', `HTTP 401 Authorization: Bearer ${fake('')}`), /claude auth login/);
});

test('diagnostics redaction also hides account names in home paths', () => {
  const text = `/Users/me/Movies/a.mp4 /Users/meredith/b /home/sam/c C:\\Users\\Sam\\d /opt/homebrew/bin/node ${fake('sk-')}`;
  assert.equal(redactForDiagnostics(text, '/Users/me'),
    '~/Movies/a.mp4 /Users/[user]/b /home/[user]/c C:\\Users\\[user]\\d /opt/homebrew/bin/node [redacted credential]');
});

/* ---------- Obsidian folder filter ---------- */
test('hidden Obsidian folders are user settings, and upgrades keep the three old names', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-hidden-')));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const vault = path.join(root, 'vault');
  for (const name of ['Finance', 'Econ', 'machine learning crash course', 'Notes']) await fs.mkdir(path.join(vault, name), {recursive: true});
  const legacy = ['Machine Learning Crash Course', 'Finance', 'Econ'];
  const withApp = async (name, saved, use) => {
    const dataDir = path.join(root, name);
    await fs.mkdir(dataDir, {recursive: true});
    if (saved) await fs.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify(saved));
    const app = await createApp({dataDir, homeDir: root, getStatus: async () => ({}), runProcess: async () => ({code: 0, report: 'ok'})});
    try {
      await use(patch => app.dispatch('/api/settings', 'PUT', {defaultEngine: 'local', ...patch}),
        async () => (await app.dispatch('/api/bootstrap')).body.obsidian);
    } finally { await app.close(); }
  };

  await withApp('fresh', null, async (save, status) => {
    assert.deepEqual((await status()).excluded, []);
    assert.equal((await save({obsidianVault: vault})).body.obsidian.folders.length, 4);
  });
  await withApp('fresh', null, async (save, status) => assert.deepEqual((await status()).excluded, []));

  await withApp('upgrade', {obsidianVault: vault}, async (save, status) => {
    assert.deepEqual(await status(), {vault, folders: ['Notes'], excluded: legacy});
    await save({});
  });
  await withApp('upgrade', null, async (save, status) => {
    assert.deepEqual((await status()).excluded, legacy, 'saving another setting keeps the names');
    for (const bad of ['Finance', [''], ['../x'], ['/abs'], ['.obsidian'], [7], Array(41).fill('a')]) {
      assert.equal((await save({obsidianExcluded: bad})).status, 400, JSON.stringify(bad));
    }
    const saved = await save({obsidianExcluded: [' finance ', 'finance']});
    assert.deepEqual(saved.body.obsidianExcluded, ['finance']);
    assert.deepEqual(saved.body.obsidian.folders, ['Econ', 'machine learning crash course', 'Notes']);
  });
  await withApp('upgrade', null, async (save, status) => assert.deepEqual((await status()).excluded, ['finance']));
});

test('trimming long error output never leaves part of a credential behind', async () => {
  const secret = 'sk-ant-' + 'A1b2'.repeat(12);
  // Place the credential across the point where the kept output starts.
  const script = `process.stderr.write('x'.repeat(500) + ' ${secret} ' + 'y'.repeat(5970))`;
  const {stderr} = await runChild(process.execPath, ['-e', script]);
  assert.ok(stderr.length <= 6000);
  assert.doesNotMatch(stderr, /A1b2/);
});
