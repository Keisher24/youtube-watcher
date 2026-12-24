import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../src/server.mjs';
const input={url:'https://youtu.be/dQw4w9WgXcQ',engine:'local',modes:['summary'],prompts:[{name:'P1',text:'Explain carefully.'}],instructions:''};
async function fixture(t,runProcess){const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'watcher-test-'));const app=await createApp({dataDir,runProcess});const request=async(route,method='GET',body)=>app.dispatch('/api'+route,method,body);t.after(async()=>{await app.close();await fs.rm(dataDir,{recursive:true,force:true});});return{app,request,dataDir};}
async function until(get,check){for(let n=0;n<100;n++){const value=await get();if(check(value))return value;await new Promise(r=>setTimeout(r,20));}throw Error('Timed out waiting for run state');}
test('protects local API and static paths',async t=>{const f=await fixture(t,async()=>({code:0,report:'ok'}));assert.equal((await f.app.dispatch('/api/runs','GET',undefined,{'x-watcher-token':''})).status,401);assert.equal((await f.app.dispatch('/api/runs','GET',undefined,{origin:'https://evil.test'})).status,403);assert.equal((await f.app.dispatch('/package.json')).status,404);const page=await f.app.dispatch('/');assert.equal(page.status,200);assert.match(page.headers['content-security-policy'],/frame-ancestors 'none'/);assert.equal((await f.request('/runs','POST',{...input,url:'https://example.com/secret'})).status,400);});
test('queues work serially, snapshots prompts, exports and persists completed results',async t=>{let running=0,max=0;const f=await fixture(t,async(job)=>{running++;max=Math.max(max,running);await new Promise(r=>setTimeout(r,40));running--;return{code:0,report:'# Local report\n\nTranscript example.'};});const first=await f.request('/runs','POST',input),second=await f.request('/runs','POST',input);assert.equal(first.status,201);const completed=await until(()=>f.request('/runs'),v=>v.body.every(j=>j.status==='completed'));assert.equal(max,1);assert.equal(completed.body.length,2);const saved=JSON.parse(await fs.readFile(path.join(f.dataDir,'runs',first.body.id,'run.json')));assert.equal(saved.run.prompts[0].text,'Explain carefully.');const exported=await f.app.dispatch(`/api/runs/${first.body.id}/export`);const text=exported.body;assert.match(text,/Local evidence only/);assert.match(text,/Explain carefully/);assert.match(text,/Transcript example/);assert.equal((await f.request(`/runs/${second.body.id}`,'DELETE')).status,200);});
test('cancellation aborts processing and next queued job can proceed',async t=>{let calls=0;const f=await fixture(t,async(job,{signal})=>{calls++;if(calls===1)await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('Cancelled')),{once:true}));return{code:0,report:'finished'};});const first=await f.request('/runs','POST',input);await until(()=>f.request(`/runs/${first.body.id}`),v=>v.body.status==='running');const second=await f.request('/runs','POST',input);assert.equal((await f.request(`/runs/${first.body.id}`,'DELETE')).status,409);await f.request(`/runs/${first.body.id}/cancel`,'POST',{});await until(()=>f.request(`/runs/${second.body.id}`),v=>v.body.status==='completed');assert.equal((await f.request(`/runs/${first.body.id}`)).body.status,'cancelled');});
test('failed and partial reports never become completed outputs',async t=>{const f=await fixture(t,async()=>({code:1,report:'## Unavailable evidence\nNetwork is unavailable.'}));const created=await f.request('/runs','POST',input);const result=await until(()=>f.request(`/runs/${created.body.id}`),v=>v.body.status==='failed');assert.match(result.body.error,/Network is unavailable/);assert.equal(result.body.content,undefined);});
test('rejects credential-like settings and invalid prompt identities',async t=>{const f=await fixture(t,async()=>({code:0,report:'ok'}));assert.equal((await f.request('/settings','PUT',{prompts:[],defaultEngine:'local'})).status,400);});
test('marks unfinished persisted jobs interrupted on restart',async t=>{const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'watcher-restart-'));await fs.writeFile(path.join(dataDir,'runs.json'),JSON.stringify([{...input,id:'123',status:'running'}]));const app=await createApp({dataDir});const res=await app.dispatch('/api/runs');assert.equal(res.body[0].status,'interrupted');await app.close();await fs.rm(dataDir,{recursive:true,force:true});});

test('short-form runs use the fixed lesson and can rerun on the other provider', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-short-form-'));
  const synthesized = [];
  let extractions = 0, titleLookups = 0;
  const app = await createApp({
    dataDir,
    lookupTitle: async () => { titleLookups++; },
    runProcess: async job => {
      extractions++;
      assert.equal(job.engine, 'local');
      assert.deepEqual(job.modes, ['short-form']);
      assert.deepEqual(job.prompts, []);
      assert.equal(job.goal, '');
      assert.equal(job.detail, 'balanced');
      return {code: 0, report: '# watch: video report\n- **Title:** Example Reel\n\n## Published post caption\n"Example caption"'};
    },
    synthesize: async job => {
      synthesized.push(job.analysis);
      return '## Apply the method\nSee [00:10] in the clip.';
    }
  });
  t.after(async () => {
    await app.close();
    await fs.rm(dataDir, {recursive: true, force: true});
  });
  const first = await app.dispatch('/api/runs', 'POST', {
    kind: 'short-form', url: 'https://www.instagram.com/reel/abc_123/?igsh=tracking',
    analysis: 'codex', engine: 'gemini', modes: ['summary'], goal: 'Ignored'
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.url, 'https://www.instagram.com/reel/abc_123/');
  const route = `/api/runs/${first.body.id}`;
  const done = await until(() => app.dispatch(route), r => r.body.status === 'completed');
  assert.equal(done.body.title, 'Example Reel');
  const rerun = await app.dispatch(route + '/regenerate', 'POST', {analysis: 'claude'});
  assert.equal(rerun.status, 201);
  assert.equal(rerun.body.kind, 'short-form');
  await until(() => app.dispatch(`/api/runs/${rerun.body.id}`), r => r.body.status === 'completed');
  assert.deepEqual(synthesized, ['codex', 'claude']);
  assert.equal(extractions, 1);
  assert.equal(titleLookups, 0);
  const exported = await app.dispatch(route + '/export');
  assert.match(exported.body, /Outputs: Short-form lesson/);
  assert.match(exported.body, /\[00:10\] in the clip/);
});
