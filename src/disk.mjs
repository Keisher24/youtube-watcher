import fs from 'node:fs/promises';
import path from 'node:path';

// What YT Watcher keeps on disk, and the parts a person can choose to remove. Nothing here runs by itself.
//
// Downloaded video and audio files are the only large part. Notes, questions and reruns use the transcript and
// frames, so those files can go. Repeat runs share one file through hard links: it is counted once, and every
// link must be removed before the space is free. Links to other places are never followed.

const FOLDER = /^[a-f0-9-]{36}$/;
const MEDIA = /^watch-[^/]+\/(?:audio|download\/.+)\.(?:mp4|m4v|mov|mkv|webm|m4a|mp3|aac|opus|ogg|wav|flac|ytdl|part(?:-Frag\d+)?)$/i;

/** The same video across runs. Clips use other sites' IDs, so they are kept apart from YouTube's. */
export const videoKey = job => `${job.kind === 'short-form' ? 'clip' : 'youtube'}:${job.videoId}`;

async function walk(root, inside = '') {
  const found = [];
  for (const entry of await fs.readdir(path.join(root, inside), {withFileTypes: true}).catch(() => [])) {
    const name = inside ? `${inside}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await walk(root, name));
    else if (entry.isFile()) found.push(name);
  }
  return found;
}

/** Size of the downloaded video and audio still saved for one run. */
export async function savedMedia(job, dataDir) {
  const root = path.join(dataDir, 'evidence', job.evidenceId || job.id);
  let bytes = 0;
  for (const name of await walk(root)) if (MEDIA.test(name)) bytes += await fs.lstat(path.join(root, name)).then(s => s.size, () => 0);
  return bytes;
}

/** Measure the data folder. `complete` is false when damaged runs are hidden, so nothing can be called unused. */
export async function measure(dataDir, jobs, {complete = true} = {}) {
  const seen = new Set(), videos = new Map(), leftovers = [], size = {media: 0, frames: 0, text: 0, leftovers: 0};
  const count = async file => {
    const stat = await fs.lstat(file, {bigint: true}).catch(() => null), id = stat && `${stat.dev}:${stat.ino}`;
    if (!stat || seen.has(id)) return 0;
    seen.add(id);
    return Number(stat.size);
  };
  const owners = new Map();
  for (const job of jobs) {
    const id = job.evidenceId || job.id;
    if (!owners.has(id) || job.kind !== 'question') owners.set(id, job);
  }
  const root = path.join(dataDir, 'evidence');
  const folders = (await fs.readdir(root, {withFileTypes: true}).catch(() => [])).filter(e => e.isDirectory() && FOLDER.test(e.name)).map(e => e.name);
  // Folders in use come first, so a file shared with an unused folder counts towards the video that needs it.
  for (const folder of folders.sort((a, b) => owners.has(b) - owners.has(a))) {
    const job = owners.get(folder), names = await walk(path.join(root, folder));
    if (!job) leftovers.push(folder);
    for (const name of names) {
      const file = path.join(root, folder, name), bytes = await count(file);
      if (!job) { size.leftovers += bytes; continue; }
      if (!MEDIA.test(name)) { size[/^watch-[^/]+\/frames\//.test(name) ? 'frames' : 'text'] += bytes; continue; }
      const key = videoKey(job), video = videos.get(key) || {key, title: null, videoId: job.videoId, bytes: 0, files: []};
      video.title ||= job.title;
      video.bytes += bytes;
      video.files.push(file);
      videos.set(key, video);
      size.media += bytes;
    }
  }
  for (const name of await walk(path.join(dataDir, 'runs'))) size.text += await count(path.join(dataDir, 'runs', name));
  return {size, videos: [...videos.values()].sort((a, b) => b.bytes - a.bytes), leftovers, leftoversRemovable: complete};
}

/** Remove the downloaded files of the chosen videos. Transcripts, frames and notes are not touched. */
export async function removeMedia(report, keys) {
  const wanted = new Set(keys), failed = [];
  for (const video of report.videos) if (wanted.has(video.key)) {
    for (const file of video.files) await fs.rm(file, {force: true}).catch(error => failed.push(error.code || 'unknown'));
  }
  return failed;
}

/** Remove evidence folders that no saved run refers to. */
export async function removeLeftovers(dataDir, report) {
  const failed = [];
  if (report.leftoversRemovable) for (const folder of report.leftovers) {
    await fs.rm(path.join(dataDir, 'evidence', folder), {recursive: true, force: true}).catch(error => failed.push(error.code || 'unknown'));
  }
  return failed;
}
