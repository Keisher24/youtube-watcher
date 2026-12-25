import fs from 'node:fs/promises';
import path from 'node:path';

// The frames that belong to a run. This is the only place that decides which image files a run may use, so
// the AI step, the frame viewer and saved notes always agree on the numbering.
//
// New runs have a manifest.json written by vendor/watch/evidence.py. Older runs only have their report, so
// its Frames section is read instead. Titles, captions and transcripts are never searched for file paths.

const MANIFEST = /^watch-\w+\/manifest\.json$/;
const FRAME = /^frames\/[\w-]+\.(?:jpg|png)$/;
const TIME = /^\d+(?::\d\d){1,2}$/;
const REPORT_FRAME = /^- `([^`]+\.(?:jpg|png))` \(t=([^,)]+)/;

const folderOf = (job, dataDir) => path.join(dataDir, 'evidence', job.evidenceId || job.id);
export const isManifestPath = value => typeof value === 'string' && MANIFEST.test(value);

/** The run's manifest, or null when there is none, it is damaged, or a newer version wrote it. */
export async function readManifest(job, dataDir) {
  if (!isManifestPath(job.manifest)) return null;
  try {
    const value = JSON.parse(await fs.readFile(path.join(folderOf(job, dataDir), job.manifest), 'utf8'));
    const items = value?.frames?.items;
    const valid = value?.schemaVersion === 1 && Array.isArray(items) &&
      items.every(item => FRAME.test(item?.path) && TIME.test(item?.time));
    return valid ? value : null;
  } catch {
    return null;
  }
}

// Older reports hold absolute paths. Only the part inside this run's own evidence folder is used, so they
// still work after the data folder moves. A path that was never in that folder stays listed but unusable.
function reportFrames(job) {
  const lines = String(job.report || '').split('\n');
  const start = lines.indexOf('## Frames');
  if (start < 0) return [];
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  const marker = `/evidence/${job.evidenceId || job.id}/`;
  return lines.slice(start, end < 0 ? undefined : end).flatMap(line => {
    const match = line.match(REPORT_FRAME);
    if (!match) return [];
    const file = match[1].replaceAll('\\', '/'), at = file.lastIndexOf(marker);
    return [{path: at < 0 ? null : file.slice(at + marker.length), time: match[2]}];
  });
}

/** Frames in source order, as {path, time}. `path` is relative to the evidence folder, or null if unusable. */
export async function listFrames(job, dataDir) {
  if (job.engine === 'gemini') return []; // Gemini runs have no frames, and their report is the model's own text.
  const manifest = await readManifest(job, dataDir);
  if (!manifest) return reportFrames(job);
  const run = path.posix.dirname(job.manifest);
  return manifest.frames.items.map(item => ({path: `${run}/${item.path}`, time: item.time}));
}

/** The real path of one frame. Throws OUTSIDE or MISSING instead of returning a file from anywhere else. */
export async function frameFile(job, dataDir, frame) {
  const outside = () => Object.assign(Error('A frame was outside this workspace.'), {code: 'OUTSIDE'});
  if (!frame.path) throw outside();
  let base, file;
  try {
    base = await fs.realpath(folderOf(job, dataDir));
    file = await fs.realpath(path.join(base, frame.path));
  } catch {
    throw Object.assign(Error('A saved frame for this video is missing. Start a new run to extract the frames again.'), {code: 'MISSING'});
  }
  if (!file.startsWith(base + path.sep)) throw outside();
  return file;
}
