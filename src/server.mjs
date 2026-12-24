import {SHORT_FORM_MODE} from './short-form.mjs';
import {prepareNoteImages} from './note-images.mjs';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {PassThrough, Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {synthesize as synthesizeProvider,PROVIDERS} from './synthesize.mjs';
import {probeProvider} from './provider-security.mjs';
import {findExecutable,runtimeEnv,redact,runChild} from './runtime.mjs';
import {SkillInstallError,installSkill,previewSkill} from './skill-install.mjs';
import {MODES,PROMPTS,validateRun,buildPrompt,extractSkill,noteName,reportMetadata,linkTimestamps} from './domain.mjs';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const MAX_BODY=80000;
const modeName=id=>MODES.find(m=>m.id===id)?.name||(id===SHORT_FORM_MODE.id?SHORT_FORM_MODE.name:id);
const PLACEHOLDER_TITLE=/^Video [\w-]{11}$/;
// Ask YouTube for the public title and channel. Local runs later confirm both from yt-dlp metadata.
async function youtubeMetadata(url){
  const res=await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`,{signal:AbortSignal.timeout(8000)});
  if(!res.ok)return null;
  const data=await res.json();
  return {title:typeof data.title==='string'?data.title.slice(0,300):null,channel:typeof data.author_name==='string'?data.author_name.slice(0,200):null};
}
// Use the vault Obsidian last opened, so a fresh install points at the right place.
async function detectVault(home){
  try{
    const config=JSON.parse(await fs.readFile(path.join(home,'Library/Application Support/obsidian/obsidian.json'),'utf8'));
    const vaults=Object.values(config.vaults||{}).filter(v=>typeof v?.path==='string');
    return (vaults.find(v=>v.open)||vaults.sort((a,b)=>(b.ts||0)-(a.ts||0))[0])?.path||'';
  }catch{return '';}
}
function validFolder(folder){return typeof folder==='string'&&folder.trim()&&folder.length<=200&&!path.isAbsolute(folder)&&!folder.split(/[\\/]/).some(part=>!part||part==='..'||part.startsWith('.'));}
export async function createApp({dataDir=process.env.YT_WATCHER_DATA||path.join(ROOT,'.data'),python=process.env.YT_WATCHER_PYTHON||null,runProcess,synthesize=synthesizeProvider,getStatus,setupProcess,lookupTitle,homeDir=os.homedir()}={}) {
  python=python||await findExecutable(process.platform==='win32'?'python':'python3')||'python3';
  await fs.mkdir(dataDir,{recursive:true,mode:0o700});
  const token=randomBytes(32).toString('hex'), jobs=new Map();
  let active=null,closing=false,writeChain=Promise.resolve(),setupTask=null,setupController=null;
  let setupState={status:'idle',stage:'',logs:[]};
  let settings={prompts:PROMPTS,defaultEngine:'local',defaultAnalysis:'claude',obsidianVault:'',obsidianFolders:[]};
  try {settings={...settings,...JSON.parse(await fs.readFile(path.join(dataDir,'settings.json'),'utf8'))};}catch{}
  if(!settings.obsidianVault&&!runProcess)settings.obsidianVault=await detectVault(homeDir);
  const findTitle=lookupTitle===undefined?(runProcess?null:youtubeMetadata):lookupTitle;
  try {for(const job of JSON.parse(await fs.readFile(path.join(dataDir,'runs.json'),'utf8'))){if(['running','queued'].includes(job.status)){job.status='interrupted';job.stage='App closed before this run finished.';}
    if(!job.title||PLACEHOLDER_TITLE.test(job.title)){const meta=reportMetadata(job.report);job.title=meta.title;job.channel=job.channel||meta.channel;}
    job.goal??='';job.output??={type:'chat'};
    jobs.set(job.id,job);}}catch{}
  function atomic(name,value) {writeChain=writeChain.catch(()=>{}).then(async()=>{const tmp=path.join(dataDir,name+'.tmp');await fs.writeFile(tmp,JSON.stringify(value,null,2),{mode:0o600});await fs.rename(tmp,path.join(dataDir,name));});return writeChain;}
  const persist=()=>atomic('runs.json',[...jobs.values()]);
  async function fillTitle(job){
    if(job.kind==='short-form'||job.title||!findTitle)return;
    try{const meta=await findTitle(job.url);if(meta?.title&&!job.title){job.title=meta.title;job.channel=job.channel||meta.channel;for(const other of jobs.values())if((other.evidenceId||other.id)===(job.evidenceId||job.id)&&!other.title){other.title=job.title;other.channel=job.channel;}await persist();}}catch{}
  }
  for(const job of jobs.values())if(!job.title)void fillTitle(job);
  function noteText(job){
    const yaml=value=>JSON.stringify(String(value??''));
    const modes=job.modes.map(modeName);
    return `---\ntitle: ${yaml(job.title||job.videoId)}\nsource: ${job.url}\n${job.channel?`channel: ${yaml(job.channel)}\n`:''}created: ${job.createdAt.slice(0,10)}\nmodes: [${modes.map(yaml).join(', ')}]\n${job.goal?`goal: ${yaml(job.goal)}\n`:''}tags: [yt-watcher]\n---\n\n${linkTimestamps(job.content,job.url)}\n`;
  }
  // Write a new note inside its own folder named after the video, with the frames beside it:
  // <folder>/<title>/<title>.md and <folder>/<title>/yt-frames-*/. Existing folders are never
  // reused or overwritten: a numbered folder is created instead.
  async function saveNote(job, folder, expectedVault) {
    const {vault, folders} = await obsidianStatus();
    if (expectedVault && expectedVault !== vault) {
      throw Error('Your vault changed during processing. Select a folder to save again.');
    }
    if (!vault || !folders.includes(folder)) throw Error('Choose an available folder in your Obsidian vault.');
    if (!job.content) throw Error('There is no finished output to save yet.');
    const base = await fs.realpath(vault);
    const directory = path.join(base, folder);
    if (await fs.realpath(directory) !== directory) throw Error('The selected folder changed. Choose it again.');
    const name = noteName(job.title || `YouTube ${job.videoId}`);
    let videoDir = null, videoName = name;
    for (let i = 1; i < 100 && !videoDir; i++) {
      videoName = `${name}${i > 1 ? ` (${i})` : ''}`;
      try {
        await fs.mkdir(path.join(directory, videoName));
        videoDir = path.join(directory, videoName);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    if (!videoDir) throw Error('Too many notes with this title already exist in that folder.');
    try {
      const {content} = await prepareNoteImages(job, dataDir, videoDir);
      const file = path.join(videoDir, `${videoName}.md`);
      const handle = await fs.open(file, 'wx', 0o644);
      try {
        await handle.writeFile(noteText({...job, content}));
      } finally {
        await handle.close();
      }
      return {vault: path.basename(base), path: path.relative(base, file)};
    } catch (error) {
      // The folder was created by this save, so removing it removes only this note's files.
      await fs.rm(videoDir, {recursive: true, force: true});
      throw error;
    }
  }
  function skillRoot(target){
    return target==='claude'?path.join(process.env.CLAUDE_CONFIG_DIR||path.join(homeDir,'.claude'),'skills'):path.join(process.env.CODEX_HOME||path.join(homeDir,'.codex'),'skills');
  }
  // Versions before this setting always hid three folders. Settings saved by those versions keep
  // hiding them until the user edits the list. A fresh install hides nothing.
  if (!Array.isArray(settings.obsidianExcluded)) {
    const upgraded = await fs.access(path.join(dataDir, 'settings.json')).then(() => true, () => false);
    settings.obsidianExcluded = upgraded ? ['Machine Learning Crash Course', 'Finance', 'Econ'] : [];
  }
  async function obsidianStatus() {
    const vault = settings.obsidianVault;
    const excluded = new Set(settings.obsidianExcluded.map(name => String(name).trim().toLowerCase()));
    let folders = [];
    if (vault) {
      try {
        const entries = await fs.readdir(vault, {withFileTypes: true});
        folders = entries.filter(entry => entry.isDirectory() && validFolder(entry.name)
          && !excluded.has(entry.name.trim().toLowerCase()))
          .map(entry => entry.name).sort((a, b) => a.localeCompare(b));
      } catch {
        // The vault can be offline. Preserve its configured path.
      }
    }
    return {vault, folders, excluded: settings.obsidianExcluded};
  }
  const publicJob=({report,content,...j})=>j;
  async function startPython(args,{input,onLog,signal}={}) {
    const result=await runChild(python,[path.join(ROOT,'src/runner.py'),...args],{
      cwd:ROOT,env:runtimeEnv(),input:input?JSON.stringify(input):'',onLog,signal,
      timeoutMs:45*60*1000,maxOutput:24_000_000,label:'Local video engine'
    });
    let value;
    try{value=JSON.parse(result.stdout);}catch{throw Error(result.stderr||`Video engine returned invalid JSON (exit ${result.code}).`);}
    if(value.error)throw Error(redact(value.error));
    if(result.code!==0)throw Error(result.stderr||`Video engine exited with code ${result.code}.`);
    return value;
  }
  const readStatus=getStatus||(()=>startPython(['status']));
  const installLocal=setupProcess||((ctx)=>startPython(['setup'],ctx));
  async function providerStatus(){
    return Promise.all(PROVIDERS.map(async p=>p.id==='none'?{...p,available:true}:{...p,...await probeProvider(p.id)}));
  }
  async function connectionError(analysis) {
    if(runProcess || analysis==='none') return null;
    const status=await probeProvider(analysis);
    if(status.connection==='missing') return `${analysis==='codex'?'Codex':'Claude Code'} CLI is missing. Open Settings for installation instructions.`;
    return status.available?null:status.message;
  }
  function queueError(){
    if(setupTask) return 'Local setup is running. Wait for WhisperX to finish installing.';
    if([...jobs.values()].filter(j=>['queued','running'].includes(j.status)).length>=10) return 'The queue is full. Wait for a run to finish.';
    return null;
  }
  async function enqueue(job){
    jobs.set(job.id,job);
    await persist();
    void pump();
  }

  function setupSnapshot(){return {...setupState,logs:[...setupState.logs]};}
  async function doSetup(){
    try{
      const result=await installLocal({signal:setupController.signal,onLog:log=>{for(const line of String(log).split('\n').filter(Boolean)){setupState.stage=redact(line).slice(0,300);setupState.logs.push(redact(line).slice(0,1000));}setupState.logs=setupState.logs.slice(-80);}});
      if(setupController.signal.aborted)return;
      if(result.code!==0||!result.local?.ready)throw Error('Local setup did not finish. Check the installation log and retry.');
      setupState.status='completed';setupState.stage='WhisperX and local video tools are ready.';
    }catch(e){if(setupController.signal.aborted){setupState.status='cancelled';setupState.stage='Setup cancelled. Run it again to finish installation.';}else{setupState.status='failed';setupState.error=redact(e.message);setupState.stage='Setup needs attention.';}}
    finally{if(setupController.signal.aborted){setupState.status='cancelled';setupState.stage='Setup cancelled. Run it again to finish installation.';}setupTask=null;setupController=null;}
  }
  const processRun = runProcess || ((job, ctx) => {
    const evidence = path.join(dataDir, 'evidence');
    const mediaSources = new Set();
    if (job.engine === 'local' && job.kind !== 'short-form') {
      for (const previous of [...jobs.values()].reverse()) {
        if (previous.id === job.id || previous.engine !== 'local' ||
            previous.kind === 'short-form' || previous.videoId !== job.videoId) continue;
        const id = previous.evidenceId || previous.id;
        if (/^[a-f0-9-]{36}$/.test(id)) mediaSources.add(path.join(evidence, id));
      }
    }
    return startPython(['run'], {...ctx, input: {
      ...job, question: buildPrompt(job), outDir: path.join(evidence, job.id),
      mediaSources: [...mediaSources]
    }});
  });
  async function pump(){
    if(active||closing||setupTask)return;
    const job=[...jobs.values()].find(j=>j.status==='queued');if(!job)return;
    const controller=new AbortController();let resolveDone;const done=new Promise(r=>{resolveDone=r;});active={id:job.id,controller,done,resolveDone};job.status='running';job.stage=job.evidenceId?'Reusing saved transcript and frames…':job.engine==='gemini'?'Watching with Gemini…':'Extracting local video evidence…';await persist();
    try{
      // Stage timings for this run, so slow steps can be found. Kept with the job in history.
      const runStarted=performance.now();
      job.timings={evidenceReused:Boolean(job.evidenceId)};
      const result=job.evidenceId?{code:0,report:job.report}:await processRun(job,{signal:controller.signal,onLog:log=>{const lines=log.split('\n').filter(Boolean);if(lines.length){job.stage=lines.at(-1).replace(/^\[watch\]\s*/,'').slice(0,300);}}});
      if(controller.signal.aborted)return;
      job.timings.evidenceMs=Math.round(performance.now()-runStarted);
      job.report=result.report||'';
      const meta=reportMetadata(job.report);if(meta.title){job.title=meta.title;job.channel=meta.channel||job.channel;}
      if(result.code!==0){job.status='failed';job.stage='The video engine could not finish.';job.error=job.report.split('## Unavailable evidence').at(-1).trim().slice(0,3000)||'No usable evidence was returned.';}
      else {
        if(job.engine==='local')job.evidenceReady=Boolean(job.report);
        if(job.engine==='local'&&['codex','claude'].includes(job.analysis)){
          job.stage='Local extraction complete. Preparing your outputs with your selected provider…';await persist();
          job.content=await synthesize(job,{dataDir,signal:controller.signal,onLog:log=>{job.stage=log;},onTiming:timing=>{
            Object.assign(job.timings,timing);
            console.error(JSON.stringify({timings:{id:job.id,...job.timings}}));
          }});
          if(controller.signal.aborted)return;
        }
        if (!job.content) {
          job.content = job.engine === 'gemini'
            ? job.report.split('## Answer (from Gemini)\n')[1]?.replace(/^\s*_[\s\S]*?_\s*/, '').trim() || job.report
            : job.report;
        }
        if (job.output?.type === 'obsidian' && !job.note) {
          job.stage = 'Saving your note to Obsidian…';
          try {
            job.note = await saveNote(job, job.output.folder, job.output.vault);
            delete job.noteError;
          } catch (error) {
            job.noteError = error.message;
          }
        }
        job.status = 'completed';
        job.stage = job.engine === 'gemini' || ['codex', 'claude'].includes(job.analysis)
          ? 'Your outputs are ready.' : 'Local evidence is ready.';
      }
      job.finishedAt=new Date().toISOString();
    }catch(e){if(!controller.signal.aborted){job.status='failed';job.stage='Processing stopped.';job.error=e.message;job.finishedAt=new Date().toISOString();}}
    finally{if(controller.signal.aborted){job.status='cancelled';job.stage='Cancelled by you.';job.finishedAt=new Date().toISOString();}await persist();const finished=active;active=null;finished?.resolveDone();void pump();}
  }
  const server=http.createServer(async(req,res)=>{
    const json=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
    try{
      // The listener is loopback-only. Reject DNS rebinding and cross-origin mutations.
      const host=req.headers.host||'';
      if(!/^127\.0\.0\.1:\d+$/.test(host))return json(403,{error:'Invalid local host.'});
      const url=new URL(req.url,`http://${host}`);
      res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://i.ytimg.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      if(req.headers.origin&&req.headers.origin!==`http://${host}`)return json(403,{error:'Cross-origin requests are disabled.'});
      if(url.pathname.startsWith('/api/')){
        const provided=String(req.headers['x-watcher-token']||url.searchParams.get('token')||'');
        if(provided.length!==token.length||!timingSafeEqual(Buffer.from(provided),Buffer.from(token)))return json(401,{error:'Reopen YT Watcher to connect this window.'});
        let body={};
        if(['POST','PUT','PATCH'].includes(req.method)){
          if(!req.headers['content-type']?.startsWith('application/json'))return json(415,{error:'Use JSON requests.'});
          const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>MAX_BODY)return json(413,{error:'The request is too large.'});chunks.push(chunk);}try{body=JSON.parse(Buffer.concat(chunks).toString());}catch{return json(400,{error:'Invalid JSON.'});}
        }
        if(req.method==='GET'&&url.pathname==='/api/bootstrap'){
          let status;try{status=await readStatus();}catch(e){status={error:e.message,geminiReady:false,tools:{}};}
          return json(200,{modes:MODES,prompts:settings.prompts,defaultEngine:settings.defaultEngine,defaultAnalysis:settings.defaultAnalysis,obsidian:await obsidianStatus(),providers:await providerStatus(),setup:setupSnapshot(),status,runs:[...jobs.values()].map(publicJob)});
        }
        if(req.method==='GET'&&url.pathname==='/api/setup'){
          let status;try{status=await readStatus();}catch(e){status={error:redact(e.message),local:{ready:false,whisperxReady:false,missingTools:[]}};}
          return json(200,{setup:setupSnapshot(),status,providers:await providerStatus(),obsidian:await obsidianStatus()});
        }
        if(req.method==='POST'&&url.pathname==='/api/setup'){
          if(body.consent!==true)return json(400,{error:'Confirm the package and model downloads before installing WhisperX.'});
          if(setupTask||active||[...jobs.values()].some(j=>j.status==='queued'))return json(409,{error:'Finish or cancel running work before starting setup.'});
          setupState={status:'running',stage:'Starting local video setup…',logs:[]};setupController=new AbortController();
          setupTask=doSetup();return json(202,setupSnapshot());
        }
        if(req.method==='POST'&&url.pathname==='/api/setup/cancel'){
          setupController?.abort();return json(200,setupSnapshot());
        }
        if(req.method==='GET'&&url.pathname==='/api/runs')return json(200,[...jobs.values()].map(publicJob));
        if(req.method==='PUT'&&url.pathname==='/api/settings'){
          if(body.prompts===undefined)body.prompts=settings.prompts;
          if(!Array.isArray(body.prompts)||body.prompts.length!==4||body.prompts.some(p=>!p||typeof p.id!=='string'||typeof p.name!=='string'||!p.name.trim()||p.name.length>120||typeof p.text!=='string'||p.text.length>8000)||new Set(body.prompts.map(p=>p.id)).size!==4||body.prompts.some(p=>!PROMPTS.some(d=>d.id===p.id)))return json(400,{error:'Provide four named prompts, each under 8,000 characters.'});
          if(!['local','gemini'].includes(body.defaultEngine))return json(400,{error:'Invalid default engine.'});
          if(body.defaultAnalysis!==undefined&&!['codex','claude','none'].includes(body.defaultAnalysis))return json(400,{error:'Invalid default analysis provider.'});
          let {obsidianVault=settings.obsidianVault,obsidianFolders=settings.obsidianFolders,obsidianExcluded=settings.obsidianExcluded}=body;
          if(typeof obsidianVault!=='string'||obsidianVault.length>1024||(obsidianVault&&!path.isAbsolute(obsidianVault)))return json(400,{error:'Use the full path to your Obsidian vault folder.'});
          if(obsidianVault&&obsidianVault!==settings.obsidianVault){try{if(!(await fs.stat(obsidianVault)).isDirectory())throw Error();}catch{return json(400,{error:'That Obsidian vault folder does not exist.'});}}
          if(!Array.isArray(obsidianFolders)||obsidianFolders.length>40||obsidianFolders.some(f=>!validFolder(f)))return json(400,{error:'Use folder names inside your vault.'});
          if(!Array.isArray(obsidianExcluded)||obsidianExcluded.length>40||obsidianExcluded.some(f=>!validFolder(f)))return json(400,{error:'Hide up to 40 folders, using their names inside your vault.'});
          settings={prompts:body.prompts.map(({id,name,text})=>({id,name,text})),defaultEngine:body.defaultEngine,defaultAnalysis:body.defaultAnalysis||settings.defaultAnalysis,obsidianVault,obsidianFolders:[...new Set(obsidianFolders.map(f=>f.trim()))],obsidianExcluded:[...new Set(obsidianExcluded.map(f=>f.trim()))]};await atomic('settings.json',settings);return json(200,{...settings,obsidian:await obsidianStatus()});
        }
        if(req.method==='POST'&&url.pathname==='/api/runs'){
          let run;try{run=validateRun(body);}catch(e){return json(400,{error:e.message});}
          if(run.output.type==='obsidian'){
            if(run.engine==='local'&&run.analysis==='none')return json(400,{error:'Choose Codex or Claude to save a finished note to Obsidian.'});
            const destination = await obsidianStatus();
            run.output.vault = destination.vault;
            if(!destination.folders.includes(run.output.folder))return json(400,{error:'Choose an available folder in your Obsidian vault.'});
          }
          if([...jobs.values()].filter(j=>['queued','running'].includes(j.status)).length>=10)return json(429,{error:'The queue is full. Wait for a run to finish.'});
          if(setupTask)return json(409,{error:'Local setup is running. Wait for WhisperX to finish installing.'});
          if(run.engine==='local'&&!runProcess){
            const status=await readStatus();
            if(!status.local?.ready)return json(400,{error:'Install local video tools and WhisperX in Settings before starting a local run.'});
            const error=await connectionError(run.analysis);if(error)return json(400,{error});
          }
          if(run.engine==='gemini'&&!runProcess){const s=await readStatus();if(!s.geminiReady)return json(400,{error:'No Gemini key is configured. Add it to your existing watch configuration first.'});}
          const blocked=queueError();if(blocked)return json(409,{error:blocked});
          const job={...run,id:randomUUID(),createdAt:new Date().toISOString(),status:'queued',stage:'Waiting in queue',title:null,channel:null};await enqueue(job);void fillTitle(job);return json(201,job);
        }
        const match=url.pathname.match(/^\/api\/runs\/([a-f0-9-]+)(?:\/(cancel|export|frame|regenerate|obsidian|skill))?$/);
        if(match){const job=jobs.get(match[1]);if(!job)return json(404,{error:'Run not found.'});
          if(req.method==='GET'&&!match[2]){const skill=extractSkill(job.content);return json(200,{...job,skill:skill&&{name:skill.name,description:skill.description}});}
          if(req.method==='POST'&&match[2]==='obsidian'){
            if(job.status!=='completed'||!job.content||(job.engine==='local'&&!['codex','claude'].includes(job.analysis)))return json(409,{error:'Only finished AI outputs can be saved to Obsidian.'});
            try{job.note=await saveNote(job, body.folder);delete job.noteError;await persist();return json(200,job);}catch(e){return json(400,{error:e.message});}
          }
          // GET shows the exact skill and destination. POST installs it only with the sha256 from that preview.
          if (match[2] === 'skill' && ['GET', 'POST'].includes(req.method)) {
            const skill = extractSkill(job.content);
            if (!skill) return json(404, {error: 'This output has no agent skill. Run it with the Agent skill output selected.'});
            const target = req.method === 'GET' ? url.searchParams.get('target') : body?.target;
            if (!['claude', 'codex'].includes(target)) return json(400, {error: 'Choose Claude Code or Codex.'});
            try {
              if (req.method === 'GET') return json(200, {target, ...await previewSkill(skill, skillRoot(target))});
              return json(200, {installed: true, target, ...await installSkill(skill, skillRoot(target), body)});
            } catch (error) {
              if (!(error instanceof SkillInstallError)) throw error;
              return json(error.status, {error: error.message, ...error.details});
            }
          }
          if(req.method==='POST'&&match[2]==='regenerate'){
            if(job.engine!=='local'||!job.report||['queued','running'].includes(job.status)||
               !(job.evidenceReady||job.status==='completed'||job.stage==='Processing stopped.')){
              return json(409,{error:'This workspace has no completed local evidence to reuse.'});
            }
            if(!['codex','claude'].includes(body.analysis))return json(400,{error:'Choose Codex or Claude Code.'});
            let run;try{run=validateRun({...job,analysis:body.analysis,model:body.model ?? '',effort:body.effort ?? ''});}catch(e){return json(400,{error:e.message});}
            if (run.output.type === 'obsidian') run.output.vault = settings.obsidianVault;
            const unavailable=await connectionError(run.analysis);
            if(unavailable)return json(400,{error:unavailable});
            if(!jobs.has(job.id))return json(404,{error:'The original workspace was deleted.'});
            const blocked=queueError();if(blocked)return json(409,{error:blocked});
            const next={...run,id:randomUUID(),evidenceId:job.evidenceId||job.id,evidenceReady:true,
              report:job.report,title:job.title,channel:job.channel,createdAt:new Date().toISOString(),status:'queued',stage:'Waiting to analyze saved evidence'};
            await enqueue(next);
            return json(201,next);
          }
          if(req.method==='POST'&&match[2]==='cancel'){
            if(['queued','running'].includes(job.status)){if(active?.id===job.id){job.stage='Stopping processing…';active.controller.abort();}else{job.status='cancelled';job.stage='Cancelled by you.';job.finishedAt=new Date().toISOString();}await persist();}return json(200,job);
          }
          if(req.method==='DELETE'&&!match[2]){if(['queued','running'].includes(job.status))return json(409,{error:'Cancel this run before deleting it.'});jobs.delete(job.id);await persist();const evidenceId=job.evidenceId||job.id;if(![...jobs.values()].some(j=>(j.evidenceId||j.id)===evidenceId))await fs.rm(path.join(dataDir,'evidence',evidenceId),{recursive:true,force:true});return json(200,{deleted:true});}
          if(req.method==='GET'&&match[2]==='export'){
            const text=`# ${job.title||`${job.kind==='short-form'?'Short-form video':'YouTube video'} ${job.videoId}`}\n\nSource: ${job.url}${job.channel?`\nChannel: ${job.channel}`:''}\nCreated: ${job.createdAt.slice(0,10)}\n\n${job.prompts?.length ? buildPrompt(job) + '\n\n' : ''}Outputs: ${job.modes.map(modeName).join(', ')}${job.goal?`\nGoal: ${job.goal}`:''}\n\n${job.engine==='local'&&!['codex','claude'].includes(job.analysis)?'Local evidence only. No AI model has processed this video yet.\n\n':''}${linkTimestamps(job.content||job.report||job.error||'No output yet.',job.url)}\n`;
            res.writeHead(200,{'Content-Type':'text/markdown; charset=utf-8','Content-Disposition':`attachment; filename="${noteName(job.title||job.videoId).replace(/[^\x20-\x7e]/g,'_')}.md"`});return res.end(text);
          }
          if(req.method==='GET'&&match[2]==='frame'){
            const n=Number(url.searchParams.get('index'));const frames=[...(job.report||'').matchAll(/- `([^`]+\.(?:jpg|png))` \(t=([^,)]+)/g)];
            if(!Number.isInteger(n)||n<0||n>=frames.length)return json(404,{error:'Frame not found.'});
            const frame=await fs.realpath(frames[n][1]);const base=await fs.realpath(path.join(dataDir,'evidence',job.evidenceId||job.id));
            if(!frame.startsWith(base+path.sep))return json(403,{error:'Frame is outside this run.'});
            res.writeHead(200,{'Content-Type':frame.endsWith('.png')?'image/png':'image/jpeg','Cache-Control':'private, max-age=3600'});return res.end(await fs.readFile(frame));
          }
        }
        return json(404,{error:'Endpoint not found.'});
      }
      if(req.method!=='GET')return json(405,{error:'Method not allowed.'});
      const files={'/':'index.html','/app.js':'app.js','/style.css':'style.css','/icon.svg':'icon.svg'};
      const file=files[url.pathname];if(!file)return json(404,{error:'Not found.'});
      res.setHeader('Content-Type',{'html':'text/html; charset=utf-8','js':'text/javascript; charset=utf-8','css':'text/css; charset=utf-8','svg':'image/svg+xml'}[file.split('.').at(-1)]);res.end(await fs.readFile(path.join(ROOT,'web',file)));
    }catch(e){if(!res.headersSent)json(500,{error:e.message});else res.end();}
  });
  async function listen(port=0){await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});return `http://127.0.0.1:${server.address().port}/#${token}`;}
  async function dispatch(route,method='GET',body,extraHeaders={}) {
    return new Promise((resolve,reject)=>{
      const req=new PassThrough();req.url=route;req.method=method;req.headers={host:'127.0.0.1:1','x-watcher-token':token,'content-type':'application/json',...extraHeaders};
      const chunks=[];const headers={};
      const res=new Writable({write(chunk,encoding,callback){chunks.push(Buffer.from(chunk));callback();}});
      res.statusCode=200;res.headersSent=false;
      res.setHeader=(key,value)=>{headers[key.toLowerCase()]=value;};
      res.writeHead=(status,values={})=>{res.statusCode=status;res.headersSent=true;for(const [key,value] of Object.entries(values))res.setHeader(key,value);return res;};
      res.on('finish',()=>{const data=Buffer.concat(chunks);resolve({status:res.statusCode,headers,data,body:headers['content-type']?.startsWith('application/json')?JSON.parse(data.toString()):data.toString()});});
      res.on('error',reject);server.emit('request',req,res);req.end(body===undefined?'':JSON.stringify(body));
    });
  }
  async function close(){closing=true;setupController?.abort();if(setupTask)await setupTask;const running=active;running?.controller.abort();if(running)await running.done;await persist();if(server.listening)await new Promise(r=>server.close(r));}
  return {server,listen,close,dispatch,dataDir};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const app=await createApp();const url=await app.listen(Number(process.env.PORT||0));
  console.log(JSON.stringify({url}));
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{void app.close().then(()=>process.exit(0));});
}
