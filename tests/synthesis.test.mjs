import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {synthesisPrompt,prepareSynthesis,synthesizeWithCodex} from '../src/synthesize.mjs';
import {createApp} from '../src/server.mjs';
const job={id:'job',url:'https://www.youtube.com/watch?v=dQw4w9WgXcQ',engine:'local',analysis:'codex',modes:['teach','playbook'],prompts:[{name:'P1',text:'Use beginner examples.'}],instructions:'',report:'## Transcript\n[00:02] A useful idea.\nLocal file: `/private/user/video.mp4`'};
async function temp(t){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'watcher-synthesis-'));await fs.mkdir(path.join(dir,'evidence/job'),{recursive:true});t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;}
test('synthesis is grounded in sampled evidence and strips private file paths',()=>{const prompt=synthesisPrompt(job,job.report,[]);assert.match(prompt,/not continuous video playback/);assert.match(prompt,/No frames available/);assert.match(prompt,/Do not browse, call tools/);assert.ok(!prompt.includes('/private/user'));assert.match(prompt,/Use beginner examples/);});
test('rejects evidence paths outside the workspace',async t=>{const dataDir=await temp(t);const outside=path.join(dataDir,'outside.jpg');await fs.writeFile(outside,'x');await assert.rejects(()=>prepareSynthesis({...job,report:`## Frames\n- \`${outside}\` (t=00:03, reason=selected)`},{dataDir}),/outside this workspace/);});
test('Codex adapter passes all frames without a shell and uses a restricted isolated session',async t=>{const dataDir=await temp(t);const image=path.join(dataDir,'evidence/job/frame.jpg');await fs.writeFile(image,'x');const report=`${job.report}\n\n## Frames\n- \`${image}\` (t=00:03, reason=selected)`;let captured,stdin='';
  function fakeSpawn(executable,args,options){captured={executable,args,options};const proc=new EventEmitter();proc.stdout=new PassThrough();proc.stderr=new PassThrough();proc.stdin=new PassThrough();proc.stdin.on('data',d=>stdin+=d);proc.stdin.on('finish',async()=>{const output=args[args.indexOf('-o')+1];await fs.writeFile(output,'## Teach me\nA grounded lesson.');proc.emit('close',0);});return proc;}
  const content=await synthesizeWithCodex({...job,report,model:'gpt-6.3-astra',effort:'medium'},{dataDir,spawnProcess:fakeSpawn});
  assert.equal(captured.args[captured.args.indexOf('--model')+1], 'gpt-6.3-astra');
  assert.ok(captured.args.includes('model_reasoning_effort="medium"'));
  assert.match(content,/grounded lesson/);assert.ok(captured.args.includes('--ignore-user-config'));assert.ok(captured.args.includes('permissions.watcher.filesystem={":minimal"="read"}'));assert.ok(captured.args.includes('shell_tool'));assert.ok(captured.args.includes('view_image'));assert.ok(captured.args.includes('approval_policy="never"'));assert.equal(captured.args[captured.args.indexOf('-i')+1],path.join(captured.options.cwd,'frame-0.jpg'));assert.equal(captured.options.shell,undefined);assert.match(stdin,/Image 1: 00:03/);assert.ok(!stdin.includes('/private/user'));
});
test('local extraction flows into synthesis and preserves evidence on analysis failure',async t=>{const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'watcher-flow-'));let seen=false;const app=await createApp({dataDir,runProcess:async()=>({code:0,report:job.report}),synthesize:async j=>{seen=true;assert.equal(j.report,job.report);throw Error('Sign-in expired.');}});t.after(async()=>{await app.close();await fs.rm(dataDir,{recursive:true,force:true});});const created=await app.dispatch('/api/runs','POST',{...job,analysis:'claude'});let result;for(let n=0;n<50;n++){result=(await app.dispatch('/api/runs/'+created.body.id)).body;if(result.status==='failed')break;await new Promise(r=>setTimeout(r,10));}assert.ok(seen);assert.equal(result.status,'failed');assert.equal(result.report,job.report);assert.match(result.error,/Sign-in expired/);});
