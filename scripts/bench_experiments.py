"""Two experiments that explain the numbers from bench.py. They do not change the pipeline.

  python3 scripts/bench_experiments.py steps --out .data/bench/steps.json
      Times the parts of frame extraction separately on 60-minute videos (ffmpeg only).
  python3 scripts/bench_experiments.py overlap --whisperx --out .data/bench/overlap.json
      Runs frame extraction and WhisperX at the same time on the 5-minute video (local AI model).
"""
import argparse
import json
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from bench import WORK, environment, measure, offline_env, save, spread  # noqa: E402

STEPS = {
    'decode': 'Decode every frame, no filter, no output',
    'scenePass': 'Scene pass (decode, scene filter, JPEG output)',
    'scaleFirst': 'What if: same scene pass, but scaled to 512 px before the scene filter',
    'dedupScene': 'Dedup of the scene candidates',
    'uniformPass': 'Uniform pass (second decode, used when under 8 scenes)',
    'keyframes': 'Keyframe engine used by efficient detail (whole call)',
}


def scale_first(video, out):
    """The scene pass from frames.py with two filters swapped. An experiment, not pipeline code."""
    import frames
    from runtime import run_text
    out.mkdir()
    chain = f"{frames._scale_filter(512)},select='eq(n\\,0)+gt(scene\\,{frames.SCENE_THRESHOLD})',showinfo"
    result = run_text(['ffmpeg', '-hide_banner', '-loglevel', 'info', '-y', '-i', video, '-vf', chain,
                       *frames.sync_args(), '-q:v', '4', str(out / 'frame_%04d.jpg')])
    return frames._emitted_frames(sorted(out.glob('frame_*.jpg')), result.stderr, 0.0, 'scene-change')


def step_child(video):
    """Print seconds per step. Runs in its own process so memory is not shared between repeats."""
    import frames
    from runtime import run_text
    times, counts = {}, {}
    with tempfile.TemporaryDirectory(prefix='steps-', dir=WORK) as folder:
        out = Path(folder)
        def timed(name, work):
            started = time.monotonic()
            result = work()
            times[name] = round(time.monotonic() - started, 3)
            return result
        duration = frames.get_metadata(video)['duration_seconds']
        fps, target = frames.auto_fps(duration, max_frames=100)
        timed('decode', lambda: run_text(['ffmpeg', '-v', 'error', '-i', video, '-map', '0:v', '-f', 'null', '-']))
        found = timed('scenePass', lambda: frames.extract_scene_candidates(video, out / 'scene', max_frames=None))
        counts['scenePass'] = len(found)
        small = timed('scaleFirst', lambda: scale_first(video, out / 'small'))
        times_of = lambda items: {round(item['timestamp_seconds'], 3) for item in items}  # noqa: E731
        counts['scaleFirst'], counts['scaleFirstSameTimes'] = len(small), len(times_of(small) & times_of(found))
        counts['dedupScene'] = len(timed('dedupScene', lambda: frames.dedupe_perceptual(found))[0])
        counts['uniformPass'] = len(timed('uniformPass', lambda: frames.extract(video, out / 'uniform', fps=fps, max_frames=target)))
        counts['keyframes'] = len(timed('keyframes', lambda: frames.extract_keyframes(video, out / 'key'))[0])
    print(json.dumps({'seconds': times, 'frames': counts}))


def overlap_child(video):
    """Run the two real stages at once in threads; both spend their time in child processes."""
    import frames
    from stage_timing import StageRecorder
    from whisper import transcribe_video
    stages, result, errors = StageRecorder(), {}, []
    with tempfile.TemporaryDirectory(prefix='overlap-', dir=WORK) as folder:
        out = Path(folder)
        duration = frames.get_metadata(video)['duration_seconds']
        fps, target = frames.auto_fps(duration, max_frames=100)
        def visual():
            with stages.stage('frameExtraction'):
                found, _ = frames.extract_scene_or_uniform(video, out / 'frames', fps=fps, target_frames=target)
            result['frames'] = len(found)
        def speech():
            segments, _ = transcribe_video(video, out / 'audio.mp3', backend='whisperx', stages=stages)
            result['segments'] = len(segments)
        def guarded(work):
            try:
                work()
            except (Exception, SystemExit) as exc:
                errors.append(str(exc))
        workers = [threading.Thread(target=guarded, args=(work,)) for work in (visual, speech)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join()
    if errors:
        raise SystemExit('; '.join(errors))
    print(json.dumps({'stages': stages.snapshot(), **result}))


def run_child(name, video):
    result = measure([sys.executable, __file__, f'--{name}-child', str(video)], env=offline_env(WORK))
    stdout, stderr = result.pop('stdout'), result.pop('stderr')
    if result.pop('timedOut') or result.pop('code'):
        raise SystemExit(f'{name} run failed or passed the time limit: {stderr[-1500:]}')
    print(f'[bench] {name}: {result["wallSeconds"]}s, {result["peakRssMB"]} MB', file=sys.stderr, flush=True)
    return {**result, **json.loads(stdout)}


def render(document):
    lines = []
    if document['kind'] == 'steps':
        lines += ['| Step | ' + ' | '.join(f'`{entry["id"]}` s' for entry in document['cases']) + ' |',
                  '|---|' + '---|' * len(document['cases'])]
        for step, label in STEPS.items():
            cells = [spread([run['seconds'][step] for run in entry['runs']], 2) for entry in document['cases']]
            lines.append(f'| {label} | ' + ' | '.join(cells) + ' |')
        cells = []
        for entry in document['cases']:
            found = {(run['frames']['scenePass'], run['frames']['scaleFirst'], run['frames']['scaleFirstSameTimes']) for run in entry['runs']}
            cells.append('; '.join(f'{full} now, {small} scaled first, {same} at the same times' for full, small, same in sorted(found)))
        lines.append('| Scene candidates found | ' + ' | '.join(cells) + ' |')
        return '\n'.join(lines)
    lines += ['| Case | Wall s | CPU s | Peak RSS MB | Frames s | Audio s | WhisperX s |', '|---|---|---|---|---|---|---|']
    for entry in document['cases']:
        runs = entry['runs']
        stage = [spread([run['stages']['ms'][name] / 1000 for run in runs], 2) for name in ('frameExtraction', 'audioExtraction', 'transcription')]
        lines.append(f'| `{entry["id"]}` | ' + ' | '.join([
            spread([run['wallSeconds'] for run in runs], 2), spread([run['cpuSeconds'] for run in runs]),
            spread([run['peakRssMB'] for run in runs], 0), *stage]) + ' |')
    return '\n'.join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('experiment', nargs='?', choices=['steps', 'overlap'])
    parser.add_argument('--render', metavar='JSON')
    parser.add_argument('--repeats', type=int, default=3)
    parser.add_argument('--out')
    parser.add_argument('--whisperx', action='store_true', help='required for overlap: runs a local AI model')
    parser.add_argument('--steps-child', help=argparse.SUPPRESS)
    parser.add_argument('--overlap-child', help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.steps_child:
        return step_child(args.steps_child)
    if args.overlap_child:
        return overlap_child(args.overlap_child)
    if args.render:
        return print(render(json.loads(Path(args.render).read_text(encoding='utf-8'))))
    if not args.experiment:
        parser.error('choose steps or overlap')
    if args.experiment == 'overlap' and not args.whisperx:
        raise SystemExit('overlap runs a local AI model. Pass --whisperx to allow it.')
    from bench_fixtures import make_fixture, missing_tools
    if missing_tools():
        raise SystemExit(f'Missing tools: {", ".join(missing_tools())}.')
    fixtures = WORK / 'fixtures'
    fixtures.mkdir(parents=True, exist_ok=True)
    wanted = [('static', 60), ('motion', 60)] if args.experiment == 'steps' else [('motion', 5)]
    document = {'schemaVersion': 1, 'kind': args.experiment, 'repeats': args.repeats,
                'environment': environment(args.experiment == 'overlap'), 'cases': []}
    try:
        for visual, minutes in wanted:
            fixture = make_fixture(fixtures, visual, minutes)
            name = f'{visual}-{minutes}' if args.experiment == 'steps' else f'overlapped-{visual}-{minutes}'
            document['cases'].append({'id': name, 'sourceSeconds': fixture['seconds'],
                                      'runs': [run_child(args.experiment, fixture['video']) for _ in range(args.repeats)]})
            save(args.out or WORK / f'{args.experiment}.json', document)
    finally:
        shutil.rmtree(fixtures, ignore_errors=True)
    print(render(document))


if __name__ == '__main__':
    main()
