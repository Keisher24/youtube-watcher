import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
const python=process.env.YT_WATCHER_PYTHON||(process.platform==='win32'?'python':'python3');
test('local runner explicitly selects WhisperX, never auto or a cloud fallback',()=>{const source=`import json, sys, types\nsys.path.insert(0, 'src')\nimport runner\nwatch=types.ModuleType('watch')\ndef main(**kwargs):\n    print('ARGV='+json.dumps(sys.argv))\n    return 0\nwatch.main=main\nsys.modules['watch']=watch\nsys.argv=['runner','run']\nrunner.main()\n`;const result=spawnSync(python,['-c',source],{input:JSON.stringify({url:'https://youtu.be/dQw4w9WgXcQ',engine:'local',detail:'balanced',question:'Explain',outDir:'unused'}),encoding:'utf8'});assert.equal(result.status,0,result.stderr);const report=JSON.parse(result.stdout).report;const args=JSON.parse(report.split('ARGV=')[1]);assert.equal(args[args.indexOf('--whisper')+1],'whisperx');assert.equal(args[args.indexOf('--engine')+1],'local');});

test('a later time range reuses a completed YouTube download and selects new evidence', () => {
  const source = String.raw`
import contextlib, io, json, shutil, sys, tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, 'vendor/watch')
import watch
from download import reuse_youtube_media

video_id = 'dQw4w9WgXcQ'
url = 'https://www.youtube.com/watch?v=' + video_id
with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    original = root / 'original'
    prior = original / 'watch-old/download/run-old'
    prior.mkdir(parents=True)
    media = prior / 'video.mp4'
    media.write_bytes(b'fixture')
    metadata = {'id': video_id, 'extractor_key': 'Youtube', 'live_status': 'not_live',
                'vcodec': 'av1', 'title': 'Course', 'language': 'en', 'duration': 72000,
                'subtitles': {'en': [{'ext': 'vtt'}]}}
    (prior / 'video.info.json').write_text(json.dumps(metadata))
    (prior / 'video.en.vtt').write_text(
        'WEBVTT\n\n03:15:00.000 --> 03:15:02.000\nEarlier chapter\n\n'
        '03:17:00.000 --> 03:17:02.000\nNext chapter\n')
    record = prior / 'final-path.jsonl'
    assert reuse_youtube_media(url, video_id, [str(original)], root / 'unused', sub_lang='auto') is None
    record.write_text(json.dumps(str(media)))
    assert reuse_youtube_media(url, 'different', [str(original)], root / 'unused', sub_lang='auto') is None

    later = root / 'later'
    argv = ['watch', url, '--engine', 'local', '--start', '03:16:33', '--end', '06:00:00',
            '--detail', 'balanced', '--out-dir', str(later)]
    out = io.StringIO()
    with (patch.object(sys, 'argv', argv),
          patch.object(watch, 'fetch_captions', side_effect=AssertionError('fetched captions again')),
          patch.object(watch, 'download', side_effect=AssertionError('downloaded media again')),
          patch.object(watch, 'get_metadata', return_value={'duration_seconds': 72000, 'has_video': True, 'width': 720, 'height': 405}),
          patch.object(watch, 'extract_scene_or_uniform', return_value=([], {})) as frames,
          contextlib.redirect_stdout(out)):
        assert watch.main(media_sources=[str(original)], video_id=video_id) == 0
        assert frames.call_args.kwargs['start_seconds'] == 11793
        assert frames.call_args.kwargs['end_seconds'] == 21600
    assert 'Next chapter' in out.getvalue() and 'Earlier chapter' not in out.getvalue()
    reused = next(later.glob('watch-*/download/run-*/video.mp4'))
    assert reused.samefile(media)
    shutil.rmtree(original)
    assert reused.read_bytes() == b'fixture'
    third = reuse_youtube_media(url, video_id, [str(later)], root / 'third', sub_lang='auto')
    assert Path(third['video_path']).samefile(reused)
    next(later.glob('watch-*/download/run-*/video.en.vtt')).unlink()
    fourth = reuse_youtube_media(url, video_id, [str(later)], root / 'fourth', sub_lang='auto')
    assert Path(fourth['video_path']).samefile(reused) and fourth['subtitle_path'] is None
`;
  const result = spawnSync(python, ['-B', '-c', source], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
});

test('download progress distinguishes the current stream and handles unavailable estimates', () => {
  const source = String.raw`
import sys
sys.path.insert(0, 'vendor/watch')
from download import _progress_message
prefix = 'watch-download-progress:'
assert _progress_message(prefix + '7200\t"av1"\t"none"\t20\t40\tNA\t75') == (
    'Downloading video · 2:00:00 source · 50% of video stream · ~2 min left for this stream')
assert _progress_message(prefix + '7200\t"none"\t"opus"\t5\tNA\t20\t35') == (
    'Downloading audio · 2:00:00 source · 25% of audio stream · <1 min left for this stream')
assert _progress_message(prefix + 'NA\t"av1"\t"opus"\t5\tNA\tNA\tNA') == 'Downloading media'
assert _progress_message('unrelated text') is None
`;
  const result = spawnSync(python, ['-B', '-c', source], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
});
