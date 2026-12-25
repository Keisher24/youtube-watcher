import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {redactForDiagnostics} from './runtime.mjs';

// A plain-text report for asking for help. It is made on this Mac and shown to the person before they save or
// copy it. It holds settings, counts, sizes, timings and errors. Titles, links, goals, questions, transcripts
// and notes are left out, and are also removed from error messages.

export async function appVersion(root) {
  try { // The Mac app keeps its version in Info.plist, next to Resources.
    const plist = await fs.readFile(path.join(root, '../Info.plist'), 'utf8');
    const value = key => plist.match(new RegExp(`<key>${key}</key>\\s*<string>([\\w.-]{1,20})</string>`))?.[1];
    if (value('CFBundleShortVersionString')) return `${value('CFBundleShortVersionString')} (build ${value('CFBundleVersion') || 'unknown'})`;
  } catch {}
  try { return `${JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).version} (from source)`; } catch { return 'unknown'; }
}

function safeError(text, jobs, vault, home) {
  let safe = String(text);
  const personal = [...(vault ? [[vault, '[vault]']] : []), ...jobs.flatMap(job => [[job.title, '[title]'], [job.channel, '[channel]'], [job.goal, '[goal]'],
    [job.question, '[question]'], [job.note?.path, '[note]'], [job.output?.folder, '[folder]'], [job.videoId, '[video]']])];
  safe = safe.replace(/\b[a-z][a-z\d+.-]*:\/\/\S+/gi, '[link]');
  // Longest first, so a short value inside a longer one cannot leave the rest of it readable.
  for (const [value, name] of personal.filter(([value]) => typeof value === 'string' && value.trim().length > 2).sort((a, b) => b[0].length - a[0].length)) {
    safe = safe.replaceAll(value, name);
  }
  return redactForDiagnostics(safe, home).replace(/\s+/g, ' ').trim().slice(0, 400);
}

const mb = bytes => `${(bytes / 1e6).toFixed(1)} MB`;

export function diagnosticsText({version, status = {}, providers = [], disk, legacyBytes = 0, storageError, notices = 0, jobs, vault, home = os.homedir(), now = new Date()}) {
  const counts = {}, line = [];
  for (const job of jobs) { const name = `${job.kind === 'question' ? 'questions' : 'videos'} ${job.status}`; counts[name] = (counts[name] || 0) + 1; }
  const recent = [...jobs].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 10);
  const clean = text => safeError(text, jobs, vault, home);
  line.push('YT Watcher diagnostics', `Made ${now.toISOString()}`,
    'Not included: titles, links, goals, questions, transcripts, notes and sign-in details.', '',
    `App: ${version}`, `System: ${os.type()} ${os.release()}, ${os.arch()}, ${Math.round(os.totalmem() / 2 ** 30)} GB memory, Node ${process.version}`,
    `Local tools: ${Object.entries(status.tools || {}).map(([name, ok]) => `${name} ${ok ? 'yes' : 'missing'}`).join(', ') || 'unknown'}`,
    `WhisperX: ${status.local?.whisperxReady ? 'ready' : 'not installed'}`,
    `AI accounts: ${providers.filter(p => p.id !== 'none').map(p => `${p.id} ${p.connection || (p.available ? 'available' : 'unavailable')}`).join(', ') || 'unknown'}`, '',
    `Saving: ${storageError ? clean(storageError) : 'working'}`, `Storage notices: ${notices}`,
    `Disk: downloaded videos ${mb(disk.size.media)}, frames ${mb(disk.size.frames)}, text ${mb(disk.size.text)}, unused ${mb(disk.size.leftovers)}, old history file ${mb(legacyBytes)}`,
    `Saved: ${Object.entries(counts).map(([name, n]) => `${name} ${n}`).join(', ') || 'nothing yet'}`, '', 'Last 10 items, newest first:');
  recent.forEach((job, i) => {
    const t = job.timings || {}, stages = Object.entries(t.stages?.ms || {}).filter(([, ms]) => Number.isFinite(ms)).map(([name, ms]) => `${name} ${Math.round(ms)}`);
    line.push(`${i + 1}. ${job.kind || 'video'}: ${job.status}, phase ${job.phase || 'unknown'}, ${job.engine}, ${job.detail || 'no detail level'}, ${job.analysis || 'no AI'} ${job.model || ''} ${job.effort || ''}`.trimEnd());
    const times = [t.evidenceReused ? 'evidence reused' : Number.isFinite(t.evidenceMs) && `evidence ${t.evidenceMs}`, Number.isFinite(t.cliMs) && `AI ${t.cliMs}`, ...stages].filter(Boolean);
    if (times.length) line.push(`   ms: ${times.join(', ')}`);
    for (const error of [job.error, job.noteError]) if (error) line.push(`   error: ${clean(error)}`);
  });
  return line.join('\n') + '\n';
}
