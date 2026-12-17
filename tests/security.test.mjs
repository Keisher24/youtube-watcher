import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../src/server.mjs';
import {prepareSynthesis} from '../src/synthesize.mjs';
import {providerEnv,providerError} from '../src/provider-security.mjs';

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
    return {code:0,report:`## Transcript\nTest transcript.\n- \`${frame}\` (t=00:02)`};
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
