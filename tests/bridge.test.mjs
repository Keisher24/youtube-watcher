import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import readline from 'node:readline';

test('native bridge bootstraps a fresh user without borrowing owner config or downloading WhisperX',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'watcher-new-user-'));
  const env={...process.env,HOME:root,USERPROFILE:root,YT_WATCHER_DATA:path.join(root,'data'),WATCH_ENGINE:'local',WATCH_WHISPER_BACKEND:'whisperx'};
  for(const name of ['WATCH_WHISPERX_BIN','GEMINI_API_KEY','OPENAI_API_KEY','GROQ_API_KEY','YT_WATCHER_CODEX','YT_WATCHER_CLAUDE'])delete env[name];
  const child=spawn(process.execPath,['src/bridge.mjs'],{env,stdio:['pipe','pipe','pipe']});
  const lines=readline.createInterface({input:child.stdout});let stderr='';child.stderr.on('data',d=>stderr+=d);
  const closed=new Promise(resolve=>child.on('close',resolve));
  t.after(async()=>{child.stdin.end();await closed;await fs.rm(root,{recursive:true,force:true});});
  const result=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Bridge startup timed out: '+stderr)),15000);lines.on('line',line=>{let message;try{message=JSON.parse(line);}catch{return reject(Error('Unexpected protocol output.'));}if(message.ready)child.stdin.write(JSON.stringify({id:'boot',route:'/api/bootstrap',method:'GET'})+'\n');else if(message.id==='boot'){clearTimeout(timer);resolve(message);}});child.on('error',reject);});
  assert.equal(result.status,200);assert.equal(result.body.defaultEngine,'local');assert.equal(result.body.setup.status,'idle');assert.equal(result.body.status.local.whisperxReady,false);assert.equal(result.body.status.local.ready,false);assert.ok(result.body.providers.some(p=>p.id==='claude'));
  await assert.rejects(()=>fs.access(path.join(root,'.config','watch','.env')));
  await assert.rejects(()=>fs.access(path.join(root,'.cache','watch','whisperx-venv')));
});

test('a picture reply carries the picture once, and the Mac window joins replies as bytes', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-bridge-')), id = '6f1c1d1e-0000-4000-8000-000000000001';
  const frames = path.join(dataDir, 'evidence', id, 'watch-abc', 'frames'), picture = Buffer.from(Array.from({length: 5000}, (_, i) => i * 7 % 256));
  await fs.mkdir(frames, {recursive: true});
  await fs.writeFile(path.join(frames, 'frame_0001.jpg'), picture);
  await fs.writeFile(path.join(dataDir, 'runs.json'), JSON.stringify([{id, createdAt: '2026-12-01T00:00:00.000Z', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ',
    title: 'Título', status: 'completed', engine: 'local', analysis: 'none', modes: ['summary'], report: `## Frames\n- \`/x/evidence/${id}/watch-abc/frames/frame_0001.jpg\` (t=0:01, scene)`}]));
  const child = spawn(process.execPath, ['src/bridge.mjs'], {env: {...process.env, YT_WATCHER_DATA: dataDir}, stdio: ['pipe', 'pipe', 'ignore']});
  const closed = new Promise(resolve => child.on('close', resolve));
  t.after(async () => { child.stdin.end(); await closed; await fs.rm(dataDir, {recursive: true, force: true, maxRetries: 5}); });
  const reply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('No reply.')), 15000);
    readline.createInterface({input: child.stdout}).on('line', line => {
      const message = JSON.parse(line);
      if (message.ready) child.stdin.write(JSON.stringify({id: 'frame', route: `/api/runs/${id}/frame?index=0`, method: 'GET'}) + '\n');
      else { clearTimeout(timer); resolve(message); }
    });
  });
  assert.deepEqual([reply.status, Buffer.from(reply.base64, 'base64').equals(picture), 'body' in reply], [200, true, false]);
  // Decoding each chunk as text dropped it whenever it ended inside a character, so pictures and notes went missing.
  const swift = await fs.readFile(new URL('../native/Watcher.swift', import.meta.url), 'utf8');
  assert.match(swift, /var buffer = Data\(\)/);
  assert.match(swift, /self\.buffer\.append\(data\)/);
});
