import os from 'node:os';
import {findExecutable, redact, runChild, runtimeEnv} from './runtime.mjs';

// Preserve the provider's own credential store while dropping inherited API keys,
// loader overrides, cloud routing, hooks, and other application credentials.
export function providerEnv(provider, source=process.env) {
  const {PATH}=runtimeEnv(source);
  const env={PATH, HOME:source.HOME || os.homedir()};
  // USER/LOGNAME let Claude Code find its macOS Keychain sign-in; without them it reports signed out.
  for(const key of ['USER','LOGNAME','USERPROFILE','SystemRoot','TEMP','TMP','TMPDIR','LANG','LC_ALL']) {
    if(source[key]) env[key]=source[key];
  }
  const configHome=provider==='codex'?'CODEX_HOME':'CLAUDE_CONFIG_DIR';
  if(source[configHome]) env[configHome]=source[configHome];
  return env;
}

export const codexPolicy=[
  '-c','default_permissions="watcher"',
  '-c','permissions.watcher.filesystem={":minimal"="read"}',
  '-c','permissions.watcher.network.enabled=false',
  '-c','approval_policy="never"',
  '-c','shell_environment_policy.inherit="none"',
  '-c','project_doc_max_bytes=0',
  '-c','allow_login_shell=false',
  '-c','mcp_servers={}',
  '-c','plugins={}',
  '-c','web_search="disabled"',
  ...['shell_tool','view_image','apps','plugins','hooks','multi_agent','multi_agent_v2','remote_control','code_mode','tool_suggest']
    .flatMap(feature=>['--disable',feature])
];

const loginCommand={codex:'codex login',claude:'claude auth login'};
export async function probeProvider(id) {
  const executable=await findExecutable(id);
  if(!executable) return {available:false,connection:'missing'};
  const bundled=id==='claude'&&executable.includes('/Library/Application Support/Claude/claude-code/');
  const info={bundled,command:bundled?`"${executable}"`:id};
  const status=await probeStatus(id,executable);
  return {...status,...info};
}
async function probeStatus(id,executable){
  try {
    const commands=id==='codex'?['login','status']:['--safe-mode','auth','status'];
    const result=await runChild(executable,commands,{env:providerEnv(id),timeoutMs:8000,maxOutput:65536});
    if(id==='codex') {
      if(result.code===0 && /logged in using chatgpt/i.test(result.stdout+' '+result.stderr))
        return {available:true,connection:'connected'};
      return result.code===1 || result.code===0
        ? {available:false,connection:'sign-in',message:'Run codex login and choose Sign in with ChatGPT.'}
        : {available:true,connection:'unknown'};
    }
    const status=JSON.parse(result.stdout);
    const expires=typeof status.loginExpiresAt==='number'?status.loginExpiresAt:Date.parse(status.loginExpiresAt);
    const expired=Number.isFinite(expires)&&expires<=Date.now();
    if(expired || status.loggedIn===false)
      return {available:false,connection:expired?'expired':'sign-in',message:'Run claude auth login, then refresh checks.'};
    if(result.code===0 && status.loggedIn===true) return {available:true,connection:'connected'};
  } catch {}
  return {available:true,connection:'unknown',message:'Check or update the CLI, then refresh checks.'};
}

export function providerError(provider,message) {
  const safe=redact(message);
  if(/\b401\b|authentication_error|not logged in|unauthenticated|sign.in (?:again|required|first)|(?:token|session|login).{0,30}expir|invalid (?:api key|oauth)/i.test(safe))
    return `Authentication expired or unavailable. Run ${loginCommand[provider]} and retry with saved evidence.`;
  if(/\b429\b|rate.limit|usage limit|quota/i.test(safe))
    return `Provider usage limit reached. Wait for your limit to reset or regenerate with the other provider. ${safe}`;
  if(/unknown (?:option|argument|feature)|unexpected argument|invalid configuration/i.test(safe))
    return `Update the official ${provider==='codex'?'Codex':'Claude Code'} CLI to use the required security controls. ${safe}`;
  return safe;
}
