import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

// These run the real Python modules. Only yt-dlp, ffmpeg and WhisperX are replaced, unless a test says otherwise.
const python = process.env.YT_WATCHER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const hasFfmpeg = ['ffmpeg', 'ffprobe'].every(tool => spawnSync(tool, ['-version']).status === 0);

function runPython(source) {
  const result = spawnSync(python, ['-B', '-c', source], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
}

async function runRunner(t, request, env = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-media-'));
  t.after(() => fs.rm(home, {recursive: true, force: true}));
  // An empty home keeps the person's own watch configuration out of the test.
  const result = spawnSync(python, ['-B', 'src/runner.py', 'run'], {
    encoding: 'utf8', env: {...process.env, HOME: home, USERPROFILE: home, ...env},
    input: JSON.stringify({engine: 'local', detail: 'balanced', question: 'Explain', outDir: path.join(home, 'out'), ...request})
  });
  return {...result, home};
}

test('caption parsing recovers from malformed cues, missing separators and duplicates', () => runPython(String.raw`
import sys, tempfile
from pathlib import Path
sys.path.insert(0, 'vendor/watch')
from transcribe import parse_vtt

def parse(text):
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder, 'a.vtt')
        path.write_text(text, encoding='utf-8')
        return [(s['start'], s['end'], s['text']) for s in parse_vtt(str(path))]

# A bad timestamp, a cue that ends before it starts and an empty cue are dropped; neighbours survive.
assert parse('''WEBVTT

00:00:0x.000 --> 00:00:02.000
bad time

00:00:09.000 --> 00:00:08.000
backwards

00:00:03.000 --> 00:00:04.000

00:00:05.000 --> 00:00:06.000 align:start
<c.yellow>Good</c> &amp; clean
''') == [(5.0, 6.0, 'Good & clean')]
# No blank line between cues, and a file cut off after its last timing line.
assert parse('WEBVTT\n\n00:01.000 --> 00:02.000\nOne\n00:03.000 --> 00:04.000\nTwo\n00:05.000 --> 00:06.000') == [
    (1.0, 2.0, 'One'), (3.0, 4.0, 'Two')]
# A growing overlapped line collapses; speech that is really repeated later is kept.
assert parse('''WEBVTT

00:01.000 --> 00:04.000
Hello

00:02.000 --> 00:05.000
Hello there

00:08.000 --> 00:09.000
Hello there
''') == [(1.0, 5.0, 'Hello there'), (8.0, 9.0, 'Hello there')]
# Comments and styles are not speech, comma decimals and a BOM are accepted.
assert parse('\ufeffWEBVTT\n\nNOTE 00:00:01.000 --> 00:00:02.000\nprivate\n\nSTYLE\n::cue {}\n\n01:00:01,500 --> 01:00:02,000\nLate') == [
    (3601.5, 3602.0, 'Late')]
assert parse('') == [] and parse('not captions at all') == []
`));

test('scrolling captions keep each line once, and speech that really repeats stays', () => runPython(String.raw`
import sys, tempfile
from pathlib import Path
sys.path.insert(0, 'vendor/watch')
from transcribe import parse_vtt

def parse(*cues):
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder, 'a.vtt')
        path.write_text('WEBVTT\n\n' + '\n\n'.join(f'00:{a:06.3f} --> 00:{b:06.3f}\n{text}' for a, b, text in cues), encoding='utf-8')
        return [(s['start'], s['text']) for s in parse_vtt(str(path))]

def new(line):
    first, *rest = line.split(' ')
    return first + ''.join(f'<00:00:01.000><c> {word}</c>' for word in rest)

# The layout of YouTube's automatic captions: old line above new line, then the finished line alone for 10 ms.
assert parse((0, 2, ' \n' + new('we start small')), (2, 2.01, 'we start small\n '), (2.01, 4, 'we start small\n' + new('and then scale')),
             (4, 4.01, 'and then scale\n '), (4.01, 6, 'and then scale\nOkay.'), (6, 6.01, 'Okay.\n '), (6.01, 8, 'Okay.\n' + new('next one'))) == [
    (0, 'we start small'), (2.01, 'and then scale'), (4.01, 'Okay.'), (6.01, 'next one')]
# A chorus: the same words are spoken again, so the second line has its own word times.
assert parse((0, 2, new('give you up')), (2, 2.01, 'give you up'), (2.01, 4, 'give you up\n' + new('give you up')), (4, 4.01, 'give you up'),
             (4.01, 6, 'give you up\n' + new('let you down'))) == [(0, 'give you up'), (2.01, 'give you up'), (4.01, 'let you down')]
# Captions written by a person have no word times and are left exactly as they are.
assert parse((0, 2, 'No way'), (2, 4, 'No way'), (4, 6, 'No way\nReally')) == [(0, 'No way'), (2, 'No way'), (4, 'No way Really')]
`));

test('range filtering keeps every cue that overlaps or touches the focus range', () => runPython(String.raw`
import sys
sys.path.insert(0, 'vendor/watch')
from transcribe import filter_range
cues = [{'start': a, 'end': b, 'text': f'{a}-{b}'} for a, b in ((0, 5), (5, 10), (9, 21), (12, 14), (20, 25), (25, 30))]
def kept(start, end):
    return [cue['text'] for cue in filter_range(cues, start, end)]
assert kept(10, 20) == ['5-10', '9-21', '12-14', '20-25']   # both edges are inclusive
assert kept(10.001, 19.999) == ['9-21', '12-14']
assert kept(None, 5) == ['0-5', '5-10']
assert kept(25, None) == ['20-25', '25-30']
assert kept(None, None) == [cue['text'] for cue in cues]
assert kept(100, 200) == []
`));

test('focus controls reject reversed or unreadable times and clamp the end to the video', () => runPython(String.raw`
import sys
sys.path.insert(0, 'vendor/watch')
from frames import parse_time, validate_controls
assert (parse_time('1:02:03'), parse_time('02:03.5'), parse_time('90'), parse_time(' ')) == (3723, 123.5, 90, None)
for bad in ('1:60', '-1', 'nan', '1:2:3:4', '1.5:00', 'abc'):
    try:
        parse_time(bad)
    except SystemExit:
        continue
    raise AssertionError(bad)
for start, end in ((5, 5), (9, 3)):
    try:
        validate_controls(512, 100, start, end)
    except SystemExit:
        continue
    raise AssertionError((start, end))
`));

test('stage times use the injected clock, add up, survive failures and mark unused stages', () => runPython(String.raw`
import sys
sys.path.insert(0, 'vendor/watch')
from stage_timing import STAGES, StageRecorder
now = [100.0]
stages = StageRecorder(clock=lambda: now[0])
with stages.stage('probe'):
    now[0] += 0.25
for _ in range(2):
    with stages.stage('frameExtraction'):
        now[0] += 1.5
try:
    with stages.stage('transcription'):
        now[0] += 2
        raise SystemExit('stopped')
except SystemExit:
    pass
end = stages.begin('reportRendering')
now[0] -= 5   # A clock that steps back must not produce negative time.
end()
now[0] += 6
end()         # Ending twice counts once.
stages.note(engine='local')
result = stages.snapshot()
assert result['schemaVersion'] == 1 and result['engine'] == 'local' and result['totalMs'] == 6250
assert tuple(result['ms']) == STAGES
assert result['ms'] == {'metadataCaptions': None, 'mediaReuse': None, 'download': None, 'probe': 250,
                        'frameExtraction': 3000, 'audioExtraction': None, 'transcription': 2000, 'reportRendering': 0}
try:
    stages.begin('guess')
except ValueError:
    pass
else:
    raise AssertionError('unknown stages must be rejected')
`));

// Runs watch.main() on a stubbed video and returns the report and stages to the assertions that follow.
const harness = String.raw`
import contextlib, io, sys, tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, 'vendor/watch')
import config, watch
from stage_timing import StageRecorder
from transcribe import Segments

URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
CUES = 'WEBVTT\n\n00:10.000 --> 00:20.000\nInside\n\n01:10.000 --> 01:20.000\nLater\n'
META = {'duration_seconds': 120.0, 'has_video': True, 'has_audio': True, 'width': 640, 'height': 360, 'codec': 'h264'}
FRAME = {'index': 0, 'timestamp_seconds': 1.0, 'path': 'frame_0001.jpg', 'reason': 'first-frame'}
FACTS = {'engine': 'scene', 'candidate_count': 12, 'deduped_count': 4, 'selected_count': 1, 'fallback': False}

def run(*flags, cues=CUES, meta=META, frames=([FRAME], FACTS), speech=None, media=True):
    """speech is the WhisperX result, or an exception. Without it, calling WhisperX fails the test."""
    with tempfile.TemporaryDirectory() as folder:
        caption = None
        if cues is not None:
            caption = Path(folder, 'video.en.vtt')
            caption.write_text(cues, encoding='utf-8')
        fetched = {'subtitle_path': caption and str(caption), 'info': {'title': 'Clip', 'duration': 120}, 'errors': [],
                   'caption_track': caption and {'language': 'en', 'kind': 'manual', 'provenance': 'original'}}
        def answer(value):
            return {'side_effect': value} if isinstance(value, BaseException) else {'return_value': value}
        stages, out = StageRecorder(), io.StringIO()
        argv = ['watch', URL, '--engine', 'local', '--whisper', 'whisperx', '--detail', 'balanced', '--out-dir', folder, *flags]
        with (patch.object(sys, 'argv', argv), patch.object(config, 'CONFIG_FILE', Path(folder, 'none')),
              patch.object(watch, 'fetch_captions', return_value=fetched),
              patch.object(watch, 'download', **answer({'video_path': 'video.mp4'} if media else SystemExit('blocked'))),
              patch.object(watch, 'get_metadata', **answer(meta)),
              patch.object(watch, 'extract_scene_or_uniform', **answer(frames)),
              patch.object(watch, 'transcribe_video', **answer(speech or AssertionError('WhisperX must not run'))),
              contextlib.redirect_stdout(out)):
            code = watch.main(stages=stages)
        return code, out.getvalue(), stages.snapshot()
`;

test('a captioned run records where the transcript and frames came from', () => runPython(harness + String.raw`
code, report, stages = run()
assert code == 0 and 'Inside' in report and 'Later' in report
assert stages['transcript'] == {'source': 'captions', 'status': 'available', 'segments': 2, 'segmentsInRange': 2,
                                'captions': {'language': 'en', 'kind': 'manual', 'provenance': 'original'}}
assert stages['frames'] == {'engine': 'scene', 'fallback': False, 'candidates': 12, 'duplicatesDropped': 4,
                            'afterDedup': 8, 'selected': 1, 'cues': 0}
assert stages['media'] == {'source': 'download', 'durationSeconds': 120.0}
assert stages['whisperx'] is None
ms = stages['ms']
assert ms['audioExtraction'] is None and ms['transcription'] is None and ms['mediaReuse'] is None
assert all(ms[name] is not None for name in ('metadataCaptions', 'download', 'probe', 'frameExtraction', 'reportRendering'))
`));

test('a focus range past the last cue reports silence without starting WhisperX', () => runPython(harness + String.raw`
code, report, stages = run('--start', '0:30', '--end', '1:00')
assert code == 0 and 'no speech in selected range' in report.lower()
assert stages['range'] == {'focused': True, 'startSeconds': 30.0, 'endSeconds': 60.0}
assert (stages['transcript']['segments'], stages['transcript']['segmentsInRange']) == (2, 0)
_, _, clamped = run('--start', '1:00', '--end', '9:00')
assert clamped['range']['endSeconds'] == 120.0
try:
    run('--start', '2:00')
except SystemExit as error:
    assert 'past end of video' in str(error)
else:
    raise AssertionError('a start at the end of the video must be rejected')
`));

test('no speech, missing audio and missing video are reported as what they are', () => runPython(harness + String.raw`
code, report, stages = run(cues=None, speech=(Segments(no_speech=True), 'whisperx'))
assert code == 0 and '_No speech._' in report
assert stages['transcript']['source'] == 'whisperx' and stages['transcript']['segments'] == 0
assert stages['whisperx'] == {'model': 'small', 'device': 'cpu', 'computeType': 'int8', 'batchSize': 8, 'language': 'auto'}

code, report, stages = run(cues=None, meta={**META, 'has_audio': False})
assert code == 0 and 'no audio stream' in report.lower() and stages['transcript']['source'] == 'none'

code, report, stages = run(meta={**META, 'has_video': False, 'width': None, 'height': None})
assert code == 0 and 'No video stream' in report and 'Inside' in report
assert stages['ms']['frameExtraction'] is None and stages['frames']['engine'] == 'none'
`));

test('one failed stage keeps the evidence from the others and its elapsed time', () => runPython(harness + String.raw`
code, report, stages = run(frames=SystemExit('ffmpeg stopped early'))
assert code == 0 and 'partial evidence' in report and 'ffmpeg stopped early' in report and 'Inside' in report
assert stages['ms']['frameExtraction'] is not None and stages['frames']['selected'] == 0

code, report, stages = run(cues=None, speech=SystemExit('WhisperX failed'))
assert code == 0 and 'frame_0001.jpg' in report and 'Transcription failed: WhisperX failed' in report
assert stages['transcript'] == {'source': 'none', 'status': 'failed', 'segments': 0, 'segmentsInRange': 0, 'captions': None}

code, report, stages = run(cues=None, media=False)
assert code == 1 and 'unavailable evidence' in report and stages['media']['source'] == 'none'
`));

test('keyframes from an ffmpeg run that failed partway are refused, not presented as complete', () => runPython(String.raw`
import subprocess, sys, tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, 'vendor/watch')
import frames
with tempfile.TemporaryDirectory() as folder:
    out = Path(folder)
    def broken(cmd, **kwargs):
        (out / 'frame_0001.jpg').write_bytes(b'x')
        return subprocess.CompletedProcess(cmd, 1, '', 'pts_time:0 then disk full')
    with (patch.object(frames, 'run_text', broken), patch.object(frames, 'sync_args', lambda: ()),
          patch.object(frames.shutil, 'which', lambda name: name)):
        try:
            frames.extract_keyframes('video.mp4', out)
        except SystemExit as error:
            assert 'after partial output' in str(error)
        else:
            raise AssertionError('partial output was accepted')
    # An image without a timestamp must not be given a guessed one.
    try:
        frames._emitted_frames([out / 'a.jpg', out / 'b.jpg'], 'pts_time:1.0', 0, 'keyframe')
    except SystemExit:
        pass
    else:
        raise AssertionError('missing timestamp was accepted')
`));

test('the runner always prints one JSON document, with stages only on a finished run', async t => {
  const missing = await runRunner(t, {url: 'no-such-video.mp4'});
  assert.equal(missing.status, 0, missing.stderr);
  const finished = JSON.parse(missing.stdout);
  assert.deepEqual(Object.keys(finished).sort(), ['code', 'manifest', 'report', 'stages']);
  assert.equal(finished.code, 1);
  assert.match(finished.report, /Unavailable evidence/);
  assert.equal(finished.stages.schemaVersion, 1);
  assert.equal(finished.stages.media.source, 'none');
  assert.equal(finished.stages.ms.frameExtraction, null);
  assert.match(missing.stderr, /\[watch\] Using local file/);

  const reversed = await runRunner(t, {url: 'no-such-video.mp4', start: '9', end: '3'});
  assert.equal(reversed.status, 1);
  assert.deepEqual(JSON.parse(reversed.stdout), {error: '--end must be greater than --start'});
});

test('a real silent clip runs through the runner', {skip: !hasFfmpeg && 'ffmpeg is not installed'}, async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'watcher-clip-'));
  t.after(() => fs.rm(folder, {recursive: true, force: true}));
  const clip = path.join(folder, 'clip.mp4');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=4', '-pix_fmt', 'yuv420p', clip], {encoding: 'utf8'});
  assert.equal(made.status, 0, made.stderr);
  const result = await runRunner(t, {url: clip, start: '1', end: '3'});
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const {code, report, stages} = JSON.parse(result.stdout);
  assert.equal(code, 0, report);
  assert.equal(stages.media.source, 'local');
  assert.equal(stages.ms.download, null);
  assert.equal(stages.transcript.status, 'no audio stream');
  assert.ok(stages.ms.frameExtraction > 0 && stages.ms.probe > 0);
  assert.equal(stages.frames.selected, report.match(/^- `.*\(t=/gm).length);
  // Every frame time is an absolute source time inside the focus range.
  for (const [, seconds] of report.matchAll(/\(t=00:(\d\d), reason/g)) assert.ok(Number(seconds) >= 1 && Number(seconds) <= 3, seconds);
});
