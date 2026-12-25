import {clock, secondsOf, speechOf} from './ask.mjs';
import {savedMedia} from './disk.mjs';
import {listFrames, readManifest} from './evidence.mjs';

// What was saved for a video, and what was said and shown at one moment of it.

const AROUND = 10, FRAME_REACH = 60, MAX_LINES = 80; // Seconds, seconds, transcript lines.

/** What the saved evidence covers, so the page can say plainly what is missing. Null when nothing was saved. */
export async function evidenceSummary(job, dataDir) {
  if (job.engine !== 'local') return null;
  const manifest = await readManifest(job, dataDir), speech = speechOf(manifest, job.report);
  const frames = (await listFrames(job, dataDir)).length, mediaBytes = await savedMedia(job, dataDir);
  if (!job.report && !frames && !mediaBytes) return null;
  const label = String(manifest?.transcript?.label || '');
  return {
    lines: speech.length, frames, mediaBytes,
    from: speech.length ? clock(speech[0].start) : null,
    to: speech.length ? clock(Math.max(speech[0].end, speech.at(-1).end)) : null,
    source: /^whisper/.test(label) ? 'whisperx' : label ? 'captions' : null,
    noSpeech: Boolean(manifest?.transcript?.noSpeech),
    gaps: (manifest?.transcript?.gaps || []).filter(gap => Number.isFinite(gap?.start) && Number.isFinite(gap.end))
      .slice(0, 20).map(gap => [clock(gap.start), clock(gap.end)])
  };
}

/** The transcript lines and the closest frame for one cited time or range. */
export async function sourceAt(job, dataDir, {at, to = at}) {
  const speech = speechOf(await readManifest(job, dataDir), job.report);
  const lines = speech.filter(s => s.end >= at - AROUND && s.start <= to + AROUND);
  let frame = null;
  for (const [index, item] of (await listFrames(job, dataDir)).entries()) {
    if (!item.path) continue;
    const seconds = secondsOf(item.time), away = Math.max(at - seconds, seconds - to, 0);
    // Frames inside a range all have distance 0. The first one is closest to where the reader starts.
    if (away <= FRAME_REACH && (!frame || away < frame.away)) frame = {index, time: item.time, away, before: seconds < at};
  }
  return {
    lines: lines.slice(0, MAX_LINES).map(s => ({time: clock(s.start), text: s.text, cited: s.end >= at && Math.floor(s.start) <= to})),
    more: lines.length > MAX_LINES, frame, hasTranscript: speech.length > 0
  };
}
