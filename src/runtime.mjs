import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';

export function runtimeEnv(env=process.env){
  const home=env.HOME||os.homedir();
  const extra=[path.join(home,'.local/bin'),path.join(home,'.npm-global/bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin'];
  return {...env,PATH:[...new Set([...(env.PATH||'').split(path.delimiter),...extra].filter(Boolean))].join(path.delimiter),PYTHONUNBUFFERED:'1',PYTHONDONTWRITEBYTECODE:'1'};
}
export async function findExecutable(name,{env=process.env,access=fs.access}={}){
  const override=env[`YT_WATCHER_${name.toUpperCase()}`];
  if(override){if(!path.isAbsolute(override))return null;try{await access(override,1);return override;}catch{return null;}}
  for(const dir of runtimeEnv(env).PATH.split(path.delimiter)){
    if(!path.isAbsolute(dir))continue;
    const names=process.platform==='win32'?[name+'.exe',name+'.cmd',name]:[name];
    for(const file of names){const candidate=path.join(dir,file);try{await access(candidate,1);return candidate;}catch{}}
  }
  if(name==='claude')return bundledClaude({env,access});
  return null;
}
// The Claude desktop app ships the official Claude Code CLI and keeps it updated.
// Use it when no standalone `claude` is on PATH, so a signed-in desktop user can connect without a separate install.
export async function bundledClaude({env=process.env,access=fs.access,readdir=fs.readdir,platform=process.platform}={}){
  if(platform!=='darwin')return null;
  const root=path.join(env.HOME||os.homedir(),'Library/Application Support/Claude/claude-code');
  const version=v=>v.split('.').map(n=>Number.parseInt(n,10)||0);
  const newer=(a,b)=>{const x=version(a),y=version(b);for(let i=0;i<Math.max(x.length,y.length);i++){if((x[i]||0)!==(y[i]||0))return (y[i]||0)-(x[i]||0);}return 0;};
  let versions;try{versions=(await readdir(root)).filter(v=>/^\d+(?:\.\d+)*$/.test(v)).sort(newer);}catch{return null;}
  for(const v of versions){
    let builds;try{builds=await readdir(path.join(root,v));}catch{continue;}
    for(const build of builds){
      const candidate=path.join(root,v,build,'claude.app/Contents/MacOS/claude');
      try{await access(candidate,1);return candidate;}catch{}
    }
  }
  return null;
}
// Credential shapes that are recognisable on their own, wherever they appear.
const CREDENTIALS = new RegExp([
  '-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)',
  'AIza[\\w-]{25,}', 'ya29\\.[\\w-]{20,}', 'GOCSPX-[\\w-]{20,}',           // Google
  'sk-(?=[\\w-]{0,200}\\d|\\w{20})[\\w-]{20,}',                              // OpenAI, Anthropic
  'gh[pousr]_\\w{20,}', 'github_pat_\\w{20,}',                              // GitHub
  '\\b(?:AKIA|ASIA)[A-Z0-9]{16}\\b',                                         // AWS access key ID
  'hf_[A-Za-z0-9]{20,}', 'gsk_[A-Za-z0-9]{20,}', 'xox[abeoprs]-[\\w-]{10,}', // Hugging Face, Groq, Slack
  'eyJ[\\w-]{10,}\\.eyJ[\\w-]{10,}\\.[\\w-]*'                                // JWT, used by CLI sign-ins
].join('|'), 'g');
// Values recognisable only from the name in front of them. The name stays readable. A value without a
// digit is kept, so messages such as "Bearer authentication_error" or "api_key: not_configured" survive.
const SECRET_VALUE = '(?=[^\\s"\',;&]{0,200}\\d)[^\\s"\',;&]{12,}';
const NAMED_SECRETS = [
  /((?:set-)?cookie\\?["']?\s*[:=]\s*\\?["']?)[^\s=;,"']+=[^\s;,"']*(?:;\s*[^\s=;,"']+(?:=[^\s;,"']*)?)*/gi,
  /(authorization\\?["']?\s*[:=]\s*\\?["']?(?:basic|digest|negotiate|token)\s+)[^\s"',;]+/gi,
  new RegExp(`(authorization\\\\?["']?\\s*[:=]\\s*\\\\?["']?)${SECRET_VALUE}`, 'gi'),
  new RegExp(`(\\bbearer\\s+)${SECRET_VALUE}`, 'gi'),
  new RegExp(`((?:api[_-]?key|(?:access|refresh|session|id|auth)[_-]?token|secret[_-]?(?:access[_-]?)?key|client[_-]?secret)\\\\?["']?\\s*[:=]\\s*\\\\?["']?)${SECRET_VALUE}`, 'gi'),
  new RegExp(`([?&](?:token|key|sig|signature)=)${SECRET_VALUE}`, 'gi'),
  /(:\/\/[^\s:/@]{1,200}:)[^\s/@]+(?=@)/g
];
// Hides credentials in errors and logs. File paths stay, because error messages need them.
export function redact(text) {
  let safe = String(text).replace(CREDENTIALS, '[redacted credential]');
  for (const pattern of NAMED_SECRETS) safe = safe.replace(pattern, '$1[redacted credential]');
  return safe;
}
// For text that leaves this Mac, such as a diagnostics export: also hides the account name in home paths.
export function redactForDiagnostics(text, home = os.homedir()) {
  let safe = redact(text);
  if (home && home !== path.parse(home).root) for (const slash of ['/', '\\']) safe = safe.replaceAll(home + slash, '~' + slash);
  return safe.replace(/(\/Users\/|\/home\/|\b[A-Z]:\\+Users\\+)(?!Shared\b)[^\s/\\"'`:]+/g, '$1[user]');
}
export async function runChild(executable,args,{cwd,env=runtimeEnv(),input='',signal,onStdout,onLog,timeoutMs=20*60*1000,killGraceMs=1500,maxOutput=12_000_000,spawnProcess=spawn,label='Process'}={}){
  if(process.platform==='win32'&&/\.cmd$/i.test(executable)){
    const command=path.basename(executable,'.cmd').toLowerCase();
    const relative=command==='codex'?'node_modules/@openai/codex/bin/codex.js':command==='claude'?'node_modules/@anthropic-ai/claude-code/cli.js':null;
    if(!relative)throw Error('Install the native CLI executable or set its YT_WATCHER override to an executable path.');
    const script=path.join(path.dirname(executable),relative);await fs.access(script);
    executable=process.execPath;args=[script,...args];
  }
  return new Promise((resolve,reject)=>{
    if(signal?.aborted)return reject(Error('Cancelled.'));
    let proc,stdout='',stderr='',settled=false,timer,killTimer,stopError;
    const signalTree=(force=false)=>{
      if(!proc?.pid)return;
      try{
        if(process.platform==='win32'){
          const killer=spawn('taskkill.exe',['/PID',String(proc.pid),'/T',...(force?['/F']:[])],{stdio:'ignore',windowsHide:true});
          killer.on('error',()=>{try{proc.kill(force?'SIGKILL':'SIGTERM');}catch{}});
        }else process.kill(-proc.pid,force?'SIGKILL':'SIGTERM');
      }catch{}
    };
    const finish=(error,result)=>{if(settled)return;settled=true;clearTimeout(timer);clearTimeout(killTimer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(result);};
    // Do not release the queue or delete the analysis directory until close confirms exit.
    const stop=error=>{
      if(stopError||settled)return;
      stopError=error;clearTimeout(timer);signalTree();
      killTimer=setTimeout(()=>signalTree(true),killGraceMs);
    };
    const abort=()=>stop(Error('Cancelled.'));
    try{proc=spawnProcess(executable,args,{cwd,env,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe']});}catch(e){return finish(Error(`${label} could not start: ${e.message}`));}
    timer=setTimeout(()=>stop(Error(`${label} timed out. Your saved evidence is preserved.`)),timeoutMs);
    signal?.addEventListener('abort',abort,{once:true});
    proc.on('error',e=>finish(Error(`${label} could not start: ${e.message}`)));
    proc.stdout.on('data',chunk=>{if(stopError)return;stdout+=chunk;if(stdout.length>maxOutput)return stop(Error(`${label} output exceeded the size limit.`));onStdout?.(String(chunk));});
    proc.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-12000);onLog?.(redact(String(chunk)));});
    // Redact before the final cut, so half a credential is never left behind.
    proc.on('close',code=>{if(stopError)signalTree(true);finish(stopError,{code,stdout,stderr:redact(stderr).slice(-6000)});});
    proc.stdin.on('error',()=>{});proc.stdin.end(input);
    if(signal?.aborted)abort();
  });
}
