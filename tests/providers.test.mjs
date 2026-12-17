import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {synthesize,claudeMessage,claudeArgs,parseClaudeResult} from '../src/synthesize.mjs';
import {findExecutable,runtimeEnv} from '../src/runtime.mjs';
import {validateRun} from '../src/domain.mjs';
const input={url:'https://youtu.be/dQw4w9WgXcQ',engine:'local',analysis:'claude',modes:['summary'],model:'sonnet'};
test('Claude provider and model aliases validate; arguments cannot be injected',()=>{assert.equal(validateRun(input).analysis,'claude');for(const model of ['--dangerously-skip-permissions','sonnet;rm -rf /','a\nb'])assert.throws(()=>validateRun({...input,model}));});
test('Claude receives all images as data; no file tool is required',async t=>{const dir=await fs.mkdtemp(path.join(os.tmpdir(),'watcher-images-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const file=path.join(dir,'frame.png');await fs.writeFile(file,Buffer.from([1,2,3]));const body=JSON.parse(await claudeMessage('A grounded prompt.',[{file,time:'00:03'}]));assert.equal(body.message.content[1].source.data,'AQID');assert.equal(body.message.content[1].source.media_type,'image/png');const args=claudeArgs();assert.equal(args[args.indexOf('--tools')+1],'');assert.ok(args.includes('--strict-mcp-config'));assert.ok(args.includes('--restricted'));assert.ok(args.includes('--safe-mode'));assert.ok(args.includes('--no-session-persistence'));assert.ok(!args.some(s=>s.includes('dangerously')));});
test('Claude errors embedded in successful process output are failures',()=>{assert.throws(()=>parseClaudeResult('{"type":"result","is_error":true,"result":"Login required"}\n'),/Login required/);assert.throws(()=>parseClaudeResult('{"type":"result","subtype":"error_max_turns","result":""}\n'),/error_max_turns/);assert.throws(()=>parseClaudeResult('{"type":"system"}\n'),/no final result/);assert.equal(parseClaudeResult('{"type":"result","subtype":"success","result":"A lesson."}\n'),'A lesson.');});
test('Claude adapter uses an isolated directory and does not select an authentication method',async t=>{const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'watcher-claude-'));t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));let captured,stdin='';function fakeSpawn(executable,args,options){captured={executable,args,options};const proc=new EventEmitter();proc.stdin=new PassThrough();proc.stdout=new PassThrough();proc.stderr=new PassThrough();proc.stdin.on('data',d=>stdin+=d);proc.stdin.on('finish',()=>{proc.stdout.write('{"type":"result","subtype":"success","result":"## Summary\\nAn answer from evidence."}\n');proc.emit('close',0);});return proc;}const result=await synthesize({...validateRun({...input,effort:'high'}),id:'job',report:'## Transcript\n[00:03] A concept.'},{dataDir,spawnProcess:fakeSpawn});assert.match(result,/answer from evidence/);assert.equal(captured.options.shell,undefined);assert.equal(captured.args[captured.args.indexOf('--effort')+1],'high');assert.equal(captured.args[captured.args.indexOf('--model')+1],'sonnet');assert.ok(!captured.args.some(x=>/oauth|api.key|login/i.test(x)));assert.match(stdin,/A concept/);assert.equal((await fs.readdir(dataDir)).length,0);});
test('provider discovery supports another user installation and absolute overrides',async()=>{const home=path.join(os.tmpdir(),'another-user');const env={HOME:home,PATH:path.join(home,'my-tools')};const expected=path.join(home,'my-tools',process.platform==='win32'?'claude.exe':'claude');const found=await findExecutable('claude',{env,access:async candidate=>{if(candidate!==expected)throw Error('missing');}});assert.equal(found,expected);assert.equal(await findExecutable('claude',{env:{YT_WATCHER_CLAUDE:'claude; rm -rf /'}}),null);assert.ok(runtimeEnv(env).PATH.includes(path.join(home,'.local/bin')));});

test('reasoning effort is optional for legacy jobs and limited to Medium or High', () => {
  assert.equal(validateRun(input).effort, '');
  for (const effort of ['medium', 'high']) assert.equal(validateRun({...input, effort}).effort, effort);
  for (const effort of ['low', 'xhigh', '--help', 42]) assert.throws(() => validateRun({...input, effort}));
});
