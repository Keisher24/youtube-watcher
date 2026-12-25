import {SHORT_FORM_MODE} from './short-form.mjs';
import {prepareNoteImages} from './note-images.mjs';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {PassThrough, Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {synthesize as synthesizeProvider,prepareQuestion,PROVIDERS} from './synthesize.mjs';
import {checkCitations,speechOf} from './ask.mjs';
import {probeProvider} from './provider-security.mjs';
import {frameFile,isManifestPath,listFrames,readManifest} from './evidence.mjs';
import {openStore,describeStorageError,StorageError} from './storage.mjs';
import {measure,removeLeftovers,removeMedia} from './disk.mjs';
import {evidenceSummary,sourceAt} from './source-view.mjs';
import {appVersion,diagnosticsText} from './diagnostics.mjs';
import {findExecutable,runtimeEnv,redact,runChild} from './runtime.mjs';
import {SkillInstallError,installSkill,previewSkill} from './skill-install.mjs';
import {MODES,PROMPTS,validateRun,buildPrompt,extractSkill,noteName,reportMetadata,linkTimestamps} from './domain.mjs';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const MAX_BODY=80000;
const modeName=id=>MODES.find(m=>m.id===id)?.name||(id===SHORT_FORM_MODE.id?SHORT_FORM_MODE.name:id);
const TERMINAL=new Set(['completed','failed','cancelled','interrupted']);
// A question about a saved video is stored and queued like a run, but it only appears on that video's page.
const isQuestion=job=>job.kind==='question';
const usesAI=job=>job.engine==='local'&&['codex','claude'].includes(job.analysis);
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
export async function createApp({dataDir=process.env.YT_WATCHER_DATA||path.join(ROOT,'.data'),python=process.env.YT_WATCHER_PYTHON||null,runProcess,synthesize=synthesizeProvider,getStatus,setupProcess,lookupTitle,homeDir=os.homedir(),storage={},demo=null}={}) {
  python=python||await findExecutable(process.platform==='win32'?'python':'python3')||'python3';
  // Throws when the data folder is unusable. Starting with an empty history instead would risk losing the real one.
  const store=await openStore(dataDir,storage);
  const token=randomBytes(32).toString('hex'), jobs=new Map();
  // One video at a time, because that work is heavy for the Mac. Questions only wait for other questions.
  const active={video:null,question:null},activeRun=id=>Object.values(active).find(run=>run?.id===id);
  let closing=false,cleaning=false,setupTask=null,setupController=null;
  let setupState={status:'idle',stage:'',logs:[]};
  let settings={prompts:PROMPTS,defaultEngine:'local',defaultAnalysis:'claude',obsidianVault:'',obsidianFolders:[]};
  settings={...settings,...store.settings};
  if(!settings.obsidianVault&&!runProcess)settings.obsidianVault=await detectVault(homeDir);
  const findTitle=lookupTitle===undefined?(runProcess?null:youtubeMetadata):lookupTitle;
  for(const job of store.runs){
    if(!TERMINAL.has(job.status)){job.status='interrupted';job.stage='App closed before this run finished.';}
    if(!job.title||PLACEHOLDER_TITLE.test(job.title)){const meta=reportMetadata((await store.payload(job.id)).report);job.title=meta.title;job.channel=job.channel||meta.channel;}
    job.goal??='';job.output??={type:'chat'};
    // The next step this run still needs. Runs from older versions did not record it.
    job.phase??=job.status==='completed'?'done':job.evidenceReady||job.evidenceId?'analyze':'queued';
    jobs.set(job.id,job);
  }

  // Saving. A failed write never stops the queue or loses a result: the run stays in memory, new work
  // pauses, and the write is retried until the disk recovers.
  const dirty=new Set(),unsaved=new Set(),removing=new Set();
  const firstRetryMs=storage.retryMs??5000;
  let storageError=null,retryTimer=null,retryMs=firstRetryMs;
  async function persist(job){
    if(removing.has(job.id)||!jobs.has(job.id))return true;
    try{await store.save(job);}
    catch(error){
      dirty.add(job.id);
      storageError=describeStorageError(error);
      console.error(JSON.stringify({storage:{id:job.id,code:error.code,message:error.message}}));
      if(!retryTimer&&!closing){retryTimer=setTimeout(retrySaves,retryMs);retryTimer.unref();retryMs=Math.min(retryMs*2,60000);}
      return false;
    }
    saved(job.id);
    release(job);
    return true;
  }
  function saved(id){
    dirty.delete(id);
    if(dirty.size||!storageError)return;
    storageError=null;retryMs=firstRetryMs;clearTimeout(retryTimer);retryTimer=null;
    void pump();
  }
  async function retrySaves(){
    retryTimer=null;
    for(const id of [...dirty]){if(!jobs.has(id))saved(id);else if(!await persist(jobs.get(id)))return;}
  }
  // Finished runs keep only their small record in memory. full() reads the large text back when it is needed.
  function release(job){
    if(TERMINAL.has(job.status)&&!activeRun(job.id)&&!dirty.has(job.id)&&!unsaved.has(job.id)){delete job.report;delete job.content;}
  }
  async function full(job){
    const now={...job},{damaged,...text}=await store.payload(job.id,name=>now[name]===undefined);
    return {...text,...now,...(damaged.length?{damaged}:{})};
  }
  // What the interface shows for one run. `frames` lists the times; images are requested by position.
  async function detail(job){
    const view=await full(job);
    // Only the frames the AI received may be shown in its answer.
    const frames=(await listFrames(view,dataDir)).map(({time},i)=>({time,...(job.framesSent&&!job.framesSent.includes(i+1)?{sent:false}:{})}));
    return {...view,frames,...(isQuestion(job)?{questions:[]}:{questions:await questionsOf(job),evidence:await evidenceSummary(view,dataDir)})};
  }
  const questionJobs=job=>[...jobs.values()].filter(j=>isQuestion(j)&&j.parentId===job.id).sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
  async function questionsOf(job){
    return Promise.all(questionJobs(job).map(async question=>{
      const {id,question:text,status,stage,error,content,analysis,model,effort,createdAt,citations,framesSent,selection}=await full(question);
      return {id,question:text,status,stage,error,content,analysis,model,effort,createdAt,citations,framesSent,selection};
    }));
  }
  async function fillTitle(job){
    if(job.kind==='short-form'||job.title||!findTitle)return;
    try{const meta=await findTitle(job.url);if(meta?.title&&!job.title){job.title=meta.title;job.channel=job.channel||meta.channel;for(const other of jobs.values())if((other.evidenceId||other.id)===(job.evidenceId||job.id)&&!other.title){other.title=job.title;other.channel=job.channel;void persist(other);}await persist(job);}}catch{}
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
  const libraryRuns=()=>[...jobs.values()].filter(job=>!isQuestion(job)).map(publicJob);
  // Disk use for Settings. File paths stay in the backend.
  const diskUse=()=>measure(dataDir,[...jobs.values()],{complete:!store.unreadable.length});
  async function storageView(){
    const disk=await diskUse();
    return {size:disk.size,videos:disk.videos.map(({files,...video})=>video),leftovers:{folders:disk.leftovers.length,removable:disk.leftoversRemovable},oldHistory:await store.legacyState()};
  }
  // Removes only what the person picked. No video runs meanwhile, because a run may be reusing these files.
  async function cleanStorage({videos,leftovers,oldHistory}){
    if(cleaning||active.video||setupTask)return {status:409,error:'Wait for the current video to finish, then try again.'};
    cleaning=true;
    try{
      const before=await diskUse(),total=({size})=>Object.values(size).reduce((sum,n)=>sum+n,0);
      let failed=[],freed=0;
      if(oldHistory){const old=await store.legacyState();await store.removeLegacy();freed=old?.bytes||0;}
      else{failed=leftovers?await removeLeftovers(dataDir,before):await removeMedia(before,videos);freed=total(before)-total(await diskUse());}
      if(failed.length)return {status:500,error:`${failed.length} ${failed.length===1?'file':'files'} could not be removed (${[...new Set(failed)].join(', ')}). Everything else is unchanged.`};
      return {status:200,freed,...await storageView()};
    }catch(error){if(error.code==='KEEP')return {status:409,error:error.message};throw error;}
    finally{cleaning=false;void pump();}
  }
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
    if(demo)return PROVIDERS.map(p=>({...p,available:true,connection:'connected'}));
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
  // A run is accepted only once it is safely saved, so a failed write never leaves a half-created run behind.
  async function enqueue(job){
    job.queuedAt=new Date().toISOString();
    jobs.set(job.id,job);unsaved.add(job.id);
    try{await store.save(job);}
    catch(error){
      jobs.delete(job.id);
      await store.remove(job.id).catch(()=>{});
      throw new StorageError('WRITE',`${describeStorageError(error)} This run was not started.`,error);
    }finally{unsaved.delete(job.id);}
    void pump();
  }
  // Checks shared by new and resumed runs. Returns the problem, or null when the run can be queued.
  async function preflight(run,{needsEvidence=true,needsProvider=true}={}){
    if([...jobs.values()].filter(j=>['queued','running'].includes(j.status)).length>=10)return {status:429,error:'The queue is full. Wait for a run to finish.'};
    if(setupTask)return {status:409,error:'Local setup is running. Wait for WhisperX to finish installing.'};
    if(run.engine==='local'&&!runProcess){
      if(needsEvidence){const status=await readStatus();if(!status.local?.ready)return {status:400,error:'Install local video tools and WhisperX in Settings before starting a local run.'};}
      const error=needsProvider&&await connectionError(run.analysis);if(error)return {status:400,error};
    }
    if(run.engine==='gemini'&&!runProcess&&needsEvidence){const s=await readStatus();if(!s.geminiReady)return {status:400,error:'No Gemini key is configured. Add it to your existing watch configuration first.'};}
    const blocked=queueError();return blocked?{status:409,error:blocked}:null;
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
        // This includes the run itself, so a resumed run reuses a download it already finished.
        if (previous.engine !== 'local' ||
            previous.kind === 'short-form' || isQuestion(previous) || previous.videoId !== job.videoId) continue;
        const id = previous.evidenceId || previous.id;
        if (/^[a-f0-9-]{36}$/.test(id)) mediaSources.add(path.join(evidence, id));
      }
    }
    return startPython(['run'], {...ctx, input: {
      ...job, question: buildPrompt(job), outDir: path.join(evidence, job.id),
      mediaSources: [...mediaSources]
    }});
  });
  async function pump(){await Promise.all([pumpLane('video'),pumpLane('question')]);}
  async function pumpLane(lane){
    if(active[lane]||closing||setupTask||storageError||(cleaning&&lane==='video'))return;
    const waiting=[...jobs.values()].filter(j=>j.status==='queued'&&!unsaved.has(j.id)&&isQuestion(j)===(lane==='question'));
    const job=waiting.sort((a,b)=>String(a.queuedAt||a.createdAt).localeCompare(String(b.queuedAt||b.createdAt)))[0];
    if(!job)return;
    const controller=new AbortController();let resolveDone;const done=new Promise(r=>{resolveDone=r;});
    // `stop` records why a run was aborted: 'cancel' by the person, or 'shutdown' when the app closes.
    const run=active[lane]={id:job.id,controller,done,stop:null};
    try{await (isQuestion(job)?processQuestion:processJob)(job,controller.signal);}
    catch(e){if(!controller.signal.aborted){job.status='failed';job.stage='Processing stopped.';job.error=e.message;job.finishedAt=new Date().toISOString();}}
    finally{
      if(run.stop&&!['completed','failed'].includes(job.status)){
        job.status=run.stop==='shutdown'?'interrupted':'cancelled';
        job.stage=run.stop==='shutdown'?'App closed before this run finished.':'Cancelled by you.';
        job.finishedAt=new Date().toISOString();
      }
      await persist(job);
      active[lane]=null;release(job);resolveDone();void pump();
    }
  }
  // One run, as a series of saved steps: evidence -> analyze -> export -> done. `job.phase` names the next
  // step, so a resumed run skips the ones already saved and never repeats a finished AI request.
  async function processJob(job,signal){
    job.status='running';delete job.error;delete job.finishedAt;
    const stored=await full(job);
    if(stored.report!==undefined)job.report=stored.report;
    if(stored.content!==undefined)job.content=stored.content;
    const reuse=['analyze','export'].includes(job.phase)&&Boolean(job.report);
    if(!reuse){
      if(job.evidenceId)throw Error('The saved transcript for this video is missing or damaged. Start a new run instead.');
      job.phase='evidence';delete job.content;delete job.manifest;
    }
    job.stage=reuse?'Reusing saved transcript and frames…':job.engine==='gemini'?'Watching with Gemini…':'Extracting local video evidence…';
    // Stage timings for this run, so slow steps can be found. Kept with the job in history.
    const started=performance.now();
    job.timings={evidenceReused:reuse};
    if(!await persist(job))return pause(job);
    if(signal.aborted)return;
    const result=reuse?{code:0,report:job.report}:await processRun(job,{signal,onLog:log=>{const lines=log.split('\n').filter(Boolean);if(lines.length){job.stage=lines.at(-1).replace(/^\[watch\]\s*/,'').slice(0,300);}}});
    if(signal.aborted)return;
    job.timings.evidenceMs=Math.round(performance.now()-started);
    if(result.stages)job.timings.stages=result.stages;
    job.report=result.report||'';
    if(isManifestPath(result.manifest))job.manifest=result.manifest;
    const source=(await readManifest(job,dataDir))?.source;
    const meta=source?.title?{title:source.title,channel:source.uploader}:reportMetadata(job.report);if(meta.title){job.title=meta.title;job.channel=meta.channel||job.channel;}
    if(result.code!==0){
      job.status='failed';job.phase='queued';job.stage='The video engine could not finish.';
      job.error=job.report.split('## Unavailable evidence').at(-1).trim().slice(0,3000)||'No usable evidence was returned.';
      job.finishedAt=new Date().toISOString();return;
    }
    if(job.engine==='local')job.evidenceReady=Boolean(job.report);
    if(usesAI(job)&&!(job.phase==='export'&&job.content)){
      job.phase='analyze';job.stage='Local extraction complete. Preparing your outputs with your selected provider…';
      // Never spend an AI request while the evidence behind it cannot be saved.
      if(!await persist(job))return pause(job);
      if(signal.aborted)return;
      job.content=await synthesize(job,providerContext(job,signal));
      await checkTimes(job,job,job.content);
    }
    if(!job.content){
      job.content=job.engine==='gemini'
        ?job.report.split('## Answer (from Gemini)\n')[1]?.replace(/^\s*_[\s\S]*?_\s*/,'').trim()||job.report
        :job.report;
    }
    // Save the finished output before anything else can fail. If this write fails it is kept and retried.
    job.phase='export';await persist(job);
    if(signal.aborted)return;
    if(job.output?.type==='obsidian'&&!job.note){
      job.stage='Saving your note to Obsidian…';
      try{job.note=await saveNote(job,job.output.folder,job.output.vault);delete job.noteError;}
      catch(error){job.noteError=error.message;}
    }
    job.status='completed';job.phase='done';
    job.stage=job.engine==='gemini'||usesAI(job)?'Your outputs are ready.':'Local evidence is ready.';
    job.finishedAt=new Date().toISOString();
  }
  function providerContext(job,signal){
    return {dataDir,signal,onLog:log=>{job.stage=log;},onTiming:timing=>{
      Object.assign(job.timings,timing);
      console.error(JSON.stringify({timings:{id:job.id,...job.timings}}));
    },onFrames:({sent,total})=>{if(isQuestion(job)||sent.length<total)job.framesSent=sent;else delete job.framesSent;}};
  }
  // Note which cited times have no saved evidence near them. A failed check never costs the finished answer.
  async function checkTimes(job,video,content){
    try{
      const speech=speechOf(await readManifest(video,dataDir),video.report),frames=await listFrames(video,dataDir);
      job.citations=checkCitations(content,{speech,frames})||undefined;
    }catch(error){console.error(JSON.stringify({citations:{id:job.id,message:error.message}}));}
  }
  // One question about a saved video. It reads the saved evidence and makes one AI request.
  async function processQuestion(job,signal){
    job.status='running';delete job.error;delete job.finishedAt;job.stage='Finding the relevant parts of the video…';job.timings={};
    if(!await persist(job))return pause(job);
    if(signal.aborted)return;
    const parent=jobs.get(job.parentId);if(!parent)throw Error('This video was deleted.');
    const video=await full(parent);
    const previous=(await questionsOf(parent)).filter(q=>q.createdAt<job.createdAt&&q.status==='completed'&&q.content);
    const request=await prepareQuestion(video,{question:job.question,previous,dataDir});
    if(signal.aborted)return;
    job.selection=request.selection;
    const content=await synthesize(job,{...providerContext(job,signal),request});
    if(signal.aborted)return;
    job.content=content;
    await checkTimes(job,video,content);
    job.status='completed';job.phase='done';job.stage='Answered.';job.finishedAt=new Date().toISOString();
  }
  function pause(job){job.status='queued';job.stage=`Paused. ${storageError} YT Watcher will keep trying.`;}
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
        const given=Buffer.from(provided),expected=Buffer.from(token);
        if(given.length!==expected.length||!timingSafeEqual(given,expected))return json(401,{error:'Reopen YT Watcher to connect this window.'});
        let body={};
        if(['POST','PUT','PATCH'].includes(req.method)){
          if(!req.headers['content-type']?.startsWith('application/json'))return json(415,{error:'Use JSON requests.'});
          const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>MAX_BODY)return json(413,{error:'The request is too large.'});chunks.push(chunk);}try{body=JSON.parse(Buffer.concat(chunks).toString());}catch{return json(400,{error:'Invalid JSON.'});}
        }
        if(req.method==='GET'&&url.pathname==='/api/bootstrap'){
          let status;try{status=await readStatus();}catch(e){status={error:e.message,geminiReady:false,tools:{}};}
          return json(200,{...(demo?{demo}:{}),modes:MODES,prompts:settings.prompts,defaultEngine:settings.defaultEngine,defaultAnalysis:settings.defaultAnalysis,obsidian:await obsidianStatus(),providers:await providerStatus(),setup:setupSnapshot(),status,storage:{notices:store.notices,error:storageError},runs:libraryRuns()});
        }
        if(req.method==='GET'&&url.pathname==='/api/setup'){
          let status;try{status=await readStatus();}catch(e){status={error:redact(e.message),local:{ready:false,whisperxReady:false,missingTools:[]}};}
          return json(200,{setup:setupSnapshot(),status,providers:await providerStatus(),obsidian:await obsidianStatus()});
        }
        if(req.method==='POST'&&url.pathname==='/api/setup'){
          if(body.consent!==true)return json(400,{error:'Confirm the package and model downloads before installing WhisperX.'});
          if(setupTask||cleaning||active.video||active.question||[...jobs.values()].some(j=>j.status==='queued'))return json(409,{error:'Finish or cancel running work before starting setup.'});
          setupState={status:'running',stage:'Starting local video setup…',logs:[]};setupController=new AbortController();
          setupTask=doSetup();return json(202,setupSnapshot());
        }
        if(req.method==='POST'&&url.pathname==='/api/setup/cancel'){
          setupController?.abort();return json(200,setupSnapshot());
        }
        if(req.method==='GET'&&url.pathname==='/api/runs'){
          // With ?known=<version> the list is only sent when it changed. Without it, the plain list as before.
          const runs=libraryRuns(),known=url.searchParams.get('known');if(known===null)return json(200,runs);
          const version=createHash('sha256').update(JSON.stringify(runs)).digest('hex').slice(0,16);
          return json(200,known===version?{version}:{version,runs});
        }
        if(req.method==='GET'&&url.pathname==='/api/storage')return json(200,await storageView());
        if(req.method==='POST'&&url.pathname==='/api/storage/clean'){
          const {videos,leftovers,oldHistory}=body||{},list=Array.isArray(videos)&&videos.length>0&&videos.length<=1000&&videos.every(key=>typeof key==='string');
          if([list,leftovers===true,oldHistory===true].filter(Boolean).length!==1)return json(400,{error:'Choose what to remove.'});
          const {status,...result}=await cleanStorage({videos,leftovers:leftovers===true,oldHistory:oldHistory===true});return json(status,result);
        }
        if(req.method==='GET'&&url.pathname==='/api/diagnostics'){
          const [version,status,providers,disk,old]=await Promise.all([appVersion(ROOT),readStatus().catch(()=>({})),providerStatus(),diskUse(),store.legacyState().catch(()=>null)]);
          return json(200,{text:diagnosticsText({version,status,providers,disk,legacyBytes:old?.bytes,storageError,notices:store.notices.length,jobs:[...jobs.values()],vault:settings.obsidianVault,home:homeDir})});
        }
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
          const next={prompts:body.prompts.map(({id,name,text})=>({id,name,text})),defaultEngine:body.defaultEngine,defaultAnalysis:body.defaultAnalysis||settings.defaultAnalysis,obsidianVault,obsidianFolders:[...new Set(obsidianFolders.map(f=>f.trim()))],obsidianExcluded:[...new Set(obsidianExcluded.map(f=>f.trim()))]};
          try{await store.saveSettings(next);}catch(error){throw new StorageError('WRITE',`${describeStorageError(error)} Your settings were not changed.`,error);}
          settings=next;return json(200,{...settings,obsidian:await obsidianStatus()});
        }
        if(req.method==='POST'&&url.pathname==='/api/runs'){
          let run;try{run=validateRun(body);}catch(e){return json(400,{error:e.message});}
          if(run.output.type==='obsidian'){
            if(run.engine==='local'&&run.analysis==='none')return json(400,{error:'Choose Codex or Claude to save a finished note to Obsidian.'});
            const destination = await obsidianStatus();
            run.output.vault = destination.vault;
            if(!destination.folders.includes(run.output.folder))return json(400,{error:'Choose an available folder in your Obsidian vault.'});
          }
          const problem=await preflight(run);if(problem)return json(problem.status,{error:problem.error});
          const job={...run,id:randomUUID(),createdAt:new Date().toISOString(),status:'queued',phase:'queued',stage:'Waiting in queue',title:null,channel:null};await enqueue(job);void fillTitle(job);return json(201,await detail(job));
        }
        const match=url.pathname.match(/^\/api\/runs\/([a-f0-9-]+)(?:\/(cancel|export|frame|source|regenerate|resume|obsidian|skill|ask))?$/);
        if(match){const job=jobs.get(match[1]);if(!job||removing.has(job.id))return json(404,{error:'Run not found.'});
          if(isQuestion(job)&&!['cancel','resume',undefined].includes(match[2]))return json(404,{error:'Open the video to use this.'});
          if(req.method==='GET'&&!match[2]){const view=await detail(job),skill=extractSkill(view.content);return json(200,{...view,skill:skill&&{name:skill.name,description:skill.description}});}
          if(req.method==='POST'&&match[2]==='obsidian'){
            const view=await full(job);
            if(job.status!=='completed'||!view.content||(job.engine==='local'&&!['codex','claude'].includes(job.analysis)))return json(409,{error:'Only finished AI outputs can be saved to Obsidian.'});
            try{job.note=await saveNote(view, body.folder);delete job.noteError;await persist(job);return json(200,await detail(job));}catch(e){return json(400,{error:e.message});}
          }
          // GET shows the exact skill and destination. POST installs it only with the sha256 from that preview.
          if (match[2] === 'skill' && ['GET', 'POST'].includes(req.method)) {
            const skill = extractSkill((await full(job)).content);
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
            const {report}=await full(job);
            if(job.engine!=='local'||!report||['queued','running'].includes(job.status)||
               !(job.evidenceReady||job.status==='completed'||job.stage==='Processing stopped.')){
              return json(409,{error:'This workspace has no completed local evidence to reuse.'});
            }
            if(!['codex','claude'].includes(body.analysis))return json(400,{error:'Choose Codex or Claude Code.'});
            let run;try{run=validateRun({...job,analysis:body.analysis,model:body.model ?? '',effort:body.effort ?? ''});}catch(e){return json(400,{error:e.message});}
            if (run.output.type === 'obsidian') run.output.vault = settings.obsidianVault;
            const unavailable=await connectionError(run.analysis);
            if(unavailable)return json(400,{error:unavailable});
            if(!jobs.has(job.id)||removing.has(job.id))return json(404,{error:'The original workspace was deleted.'});
            const blocked=queueError();if(blocked)return json(409,{error:blocked});
            const next={...run,id:randomUUID(),evidenceId:job.evidenceId||job.id,...(job.manifest?{manifest:job.manifest}:{}),evidenceReady:true,
              phase:'analyze',report,title:job.title,channel:job.channel,createdAt:new Date().toISOString(),status:'queued',stage:'Waiting to analyze saved evidence'};
            await enqueue(next);
            return json(201,await detail(next));
          }
          if(req.method==='POST'&&match[2]==='ask'){
            const {report}=await full(job);
            if(job.engine!=='local'||!report||['queued','running'].includes(job.status)||!(job.evidenceReady||job.status==='completed'))
              return json(409,{error:'You can ask about a video once its transcript or frames are saved.'});
            const question=typeof body.question==='string'?body.question.trim():'';
            if(!question||question.length>2000)return json(400,{error:'Type a question of up to 2,000 characters.'});
            if(!['codex','claude'].includes(body.analysis))return json(400,{error:'Choose Codex or Claude Code.'});
            let choice;try{choice=validateRun({...job,analysis:body.analysis,model:body.model??'',effort:body.effort??''});}catch(e){return json(400,{error:e.message});}
            const problem=await preflight({...choice,engine:'local'},{needsEvidence:false});if(problem)return json(problem.status,{error:problem.error});
            if(!jobs.has(job.id)||removing.has(job.id))return json(404,{error:'This video was deleted.'});
            await enqueue({id:randomUUID(),kind:'question',parentId:job.id,question,url:job.url,videoId:job.videoId,title:job.title,channel:job.channel,
              engine:'local',analysis:choice.analysis,model:choice.model,effort:choice.effort,modes:[],prompts:[],output:{type:'chat'},goal:'',
              evidenceId:job.evidenceId||job.id,phase:'analyze',createdAt:new Date().toISOString(),status:'queued',stage:'Waiting for the previous question'});
            return json(201,await detail(job));
          }
          if(req.method==='POST'&&match[2]==='resume'){
            const resumable=()=>['interrupted','failed','cancelled'].includes(job.status)&&jobs.has(job.id)&&!removing.has(job.id);
            if(!resumable())return json(409,{error:'Only a run that stopped before finishing can be resumed.'});
            const view=await full(job),reuse=isQuestion(job)||['analyze','export'].includes(job.phase)&&Boolean(view.report);
            const problem=await preflight(job,{needsEvidence:!reuse,needsProvider:!(job.phase==='export'&&view.content)});
            if(problem)return json(problem.status,{error:problem.error});
            if(!resumable())return json(409,{error:'This run has already been resumed or deleted.'});
            job.status='queued';job.stage='Waiting in queue';job.queuedAt=new Date().toISOString();delete job.error;delete job.finishedAt;
            await persist(job);void pump();return json(202,await detail(job));
          }
          if(req.method==='POST'&&match[2]==='cancel'){
            if(['queued','running'].includes(job.status)){const running=activeRun(job.id);if(running){job.stage='Stopping processing…';running.stop??='cancel';running.controller.abort();}else{job.status='cancelled';job.stage='Cancelled by you.';job.finishedAt=new Date().toISOString();}await persist(job);}return json(200,await detail(job));
          }
          if(req.method==='DELETE'&&!match[2]){
            if(['queued','running'].includes(job.status))return json(409,{error:'Cancel this run before deleting it.'});
            await activeRun(job.id)?.done; // Finished, but its last save is still being written.
            if(!jobs.has(job.id)||removing.has(job.id)||['queued','running'].includes(job.status))return json(409,{error:'This run changed. Try again.'});
            // A video's questions are only reachable from its page, so they are deleted with it.
            const questions=questionJobs(job);
            if(questions.some(q=>['queued','running'].includes(q.status)))return json(409,{error:'Cancel the unfinished question before deleting this video.'});
            const all=[...questions,job];
            for(const item of all)removing.add(item.id);
            try{for(const item of all){await activeRun(item.id)?.done;await store.remove(item.id);jobs.delete(item.id);saved(item.id);}}
            catch(error){throw new StorageError('WRITE',`${describeStorageError(error)} This run was not deleted.`,error);}
            finally{for(const item of all)removing.delete(item.id);}
            // Several runs can share one set of evidence. Damaged runs may refer to it too, so keep it if there are any.
            const evidenceId=job.evidenceId||job.id;
            if(!store.unreadable.length&&![...jobs.values()].some(j=>(j.evidenceId||j.id)===evidenceId))await fs.rm(path.join(dataDir,'evidence',evidenceId),{recursive:true,force:true});
            return json(200,{deleted:true});
          }
          if(req.method==='GET'&&match[2]==='export'){
            const view=await full(job);if(view.damaged)return json(409,{error:'The saved text for this run is missing or damaged, so it cannot be exported.'});
            const asked=(await questionsOf(job)).filter(q=>q.content).map((q,i)=>`${i?'':'\n## Questions and answers\n'}\n### ${q.question.replace(/\s+/g,' ')}\n\n${linkTimestamps(q.content.replace(/^\s*<!--frame:\d+-->\s*$/gm,'').trim(),job.url)}\n`).join('');
            const text=`# ${job.title||`${job.kind==='short-form'?'Short-form video':'YouTube video'} ${job.videoId}`}\n\nSource: ${job.url}${job.channel?`\nChannel: ${job.channel}`:''}\nCreated: ${job.createdAt.slice(0,10)}\n\n${job.prompts?.length ? buildPrompt(job) + '\n\n' : ''}Outputs: ${job.modes.map(modeName).join(', ')}${job.goal?`\nGoal: ${job.goal}`:''}\n\n${job.engine==='local'&&!['codex','claude'].includes(job.analysis)?'Local evidence only. No AI model has processed this video yet.\n\n':''}${linkTimestamps(view.content||view.report||job.error||'No output yet.',job.url)}\n${asked}`;
            res.writeHead(200,{'Content-Type':'text/markdown; charset=utf-8','Content-Disposition':`attachment; filename="${noteName(job.title||job.videoId).replace(/[^\x20-\x7e]/g,'_')}.md"`});return res.end(text);
          }
          if(req.method==='GET'&&match[2]==='source'){
            const at=Number(url.searchParams.get('at')||NaN),to=Number(url.searchParams.get('to')??at);
            if(!Number.isFinite(at)||at<0||!Number.isFinite(to))return json(400,{error:'Choose a time in the video.'});
            return json(200,await sourceAt(await full(job),dataDir,{at,to:Math.max(at,to)}));
          }
          if(req.method==='GET'&&match[2]==='frame'){
            const n=Number(url.searchParams.get('index')),view=await full(job),frames=await listFrames(view,dataDir);
            if(!Number.isInteger(n)||n<0||n>=frames.length)return json(404,{error:'Frame not found.'});
            let frame;try{frame=await frameFile(view,dataDir,frames[n]);}
            catch(error){return error.code==='OUTSIDE'?json(403,{error:'Frame is outside this run.'}):json(404,{error:'Frame not found.'});}
            res.writeHead(200,{'Content-Type':frame.endsWith('.png')?'image/png':'image/jpeg','Cache-Control':'private, max-age=3600'});return res.end(await fs.readFile(frame));
          }
        }
        return json(404,{error:'Endpoint not found.'});
      }
      if(req.method!=='GET')return json(405,{error:'Method not allowed.'});
      const files={'/':'index.html','/app.js':'app.js','/style.css':'style.css','/icon.svg':'icon.svg'};
      const file=files[url.pathname];if(!file)return json(404,{error:'Not found.'});
      res.setHeader('Content-Type',{'html':'text/html; charset=utf-8','js':'text/javascript; charset=utf-8','css':'text/css; charset=utf-8','svg':'image/svg+xml'}[file.split('.').at(-1)]);res.end(await fs.readFile(path.join(ROOT,'web',file)));
    }catch(e){if(!res.headersSent)json(e instanceof StorageError?503:500,{error:e.message});else res.end();}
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
  async function close(){closing=true;setupController?.abort();if(setupTask)await setupTask;
    clearTimeout(retryTimer);
    const stopping=Object.values(active).filter(Boolean);
    for(const running of stopping){running.stop??='shutdown';running.controller.abort();}
    await Promise.all(stopping.map(running=>running.done));
    // One last try for anything not yet on disk. A failing disk must not stop the app from closing.
    for(const id of [...dirty])if(jobs.has(id))await persist(jobs.get(id));
    await store.close();
    if(server.listening)await new Promise(r=>server.close(r));}
  return {server,listen,close,dispatch,dataDir};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const app=await createApp().catch(error=>{console.error(error.message);process.exit(1);});const url=await app.listen(Number(process.env.PORT||0));
  console.log(JSON.stringify({url}));
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{void app.close().then(()=>process.exit(0));});
}
