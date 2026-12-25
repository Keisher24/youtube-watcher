import fs from 'node:fs/promises';
import path from 'node:path';
import {prepareSynthesis} from './synthesize.mjs';

// Only numbered references to the same evidence that went to the model are valid.
export async function prepareNoteImages(job, dataDir, directory) {
  if (job.engine !== 'local' || !job.content.includes('<!--frame:') ||
      !job.modes.some(mode => ['playbook', 'trading'].includes(mode))) {
    return {content: job.content};
  }
  const {frames} = await prepareSynthesis(job, {dataDir});
  const selected = new Map();
  let count = 0;
  let fence;
  const lines = job.content.split('\n').map(line => {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = null;
      return line;
    }
    if (fence) return line;
    if (/^#{1,6}\s/.test(line)) count = 0;
    const match = line.match(/^\s*<!--frame:(\d+)-->\s*$/);
    if (!match) return line;
    const number = Number(match[1]);
    const frame = frames.find(item => item.number === number);
    if (!frame || selected.has(number) || count >= 2) return '';
    count++;
    selected.set(number, frame);
    return number;
  });
  if (!selected.size) return {content: lines.join('\n')};

  const assets = await fs.mkdtemp(path.join(directory, 'yt-frames-'));
  try {
    for (const [number, frame] of selected) {
      const name = 'frame-' + number + path.extname(frame.file);
      await fs.copyFile(frame.file, path.join(assets, name));
      selected.set(number, `![Video frame at ${frame.time}](./${path.basename(assets)}/${name})`);
    }
    return {assets, content: lines.map(line => selected.get(line) ?? line).join('\n')};
  } catch (error) {
    await fs.rm(assets, {recursive: true, force: true});
    throw error;
  }
}
