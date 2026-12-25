"""Benchmark the real evidence pipeline (src/runner.py) on self-made local videos.

No network and no AI provider. The only replaced part is yt-dlp (scripts/bench_ytdlp.py), so
download times here are NOT real download times. See docs/BENCHMARKS.md.

  python3 scripts/bench.py --list
  python3 scripts/bench.py --out .data/bench/pipeline.json
  python3 scripts/bench.py --whisperx --cases uncaptioned-motion-5 --out .data/bench/whisperx.json
  python3 scripts/bench.py --render benchmarks/results/<file>.json
"""
import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
import time

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent.parent
WORK = ROOT / '.data' / 'bench'
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'vendor' / 'watch'))

SAMPLE_SECONDS = 0.5
MAX_RUN_SECONDS = 600
VIDEO_ID = 'BENCHMARK01'


def case(name, visual, minutes, *, tier='default', captions=True, detail='balanced', kind='youtube',
         start=None, end=None, warm=None):
    """warm: None for a first run, 'same' to repeat an earlier identical run, 'full' when that run covered the whole video."""
    return dict(id=name, visual=visual, minutes=minutes, tier=tier, captions=captions, detail=detail,
                kind=kind, start=start, end=end, warm=warm)


CASES = [
    case('captioned-static-5', 'static', 5),
    case('captioned-motion-5', 'motion', 5),
    case('captioned-static-20', 'static', 20),
    case('captioned-motion-20', 'motion', 20),
    case('captioned-static-60', 'static', 60),
    case('captioned-motion-60', 'motion', 60),
    case('captioned-motion-20-warm', 'motion', 20, warm='same'),
    case('captioned-motion-60-warm', 'motion', 60, warm='same'),
    case('captioned-static-5-focus-1min', 'static', 5, start='2:00', end='3:00'),
    case('captioned-motion-60-focus-5min', 'motion', 60, start='30:00', end='35:00'),
    case('captioned-static-60-efficient', 'static', 60, detail='efficient'),
    case('captioned-motion-60-efficient', 'motion', 60, detail='efficient'),
    case('captioned-motion-60-transcript', 'motion', 60, detail='transcript'),
    case('captioned-short-form-1', 'vertical', 1, kind='short-form'),
    case('uncaptioned-motion-5', 'motion', 5, captions=False, tier='whisperx'),
    case('uncaptioned-motion-5-warm', 'motion', 5, captions=False, tier='whisperx', warm='same'),
    case('uncaptioned-motion-5-warm-focus-1min', 'motion', 5, captions=False, tier='whisperx', start='2:00', end='3:00', warm='full'),
    case('uncaptioned-static-5', 'static', 5, captions=False, tier='long-whisperx'),
    case('uncaptioned-motion-20', 'motion', 20, captions=False, tier='long-whisperx'),
    case('uncaptioned-motion-60', 'motion', 60, captions=False, tier='long-whisperx'),
]


# --- measuring one process tree -------------------------------------------------------------

def parse_ps(text):
    """`ps -o pid=,ppid=,rss=,comm=` rows as (pid, parent, rss_kb, program name)."""
    rows = []
    for line in text.splitlines():
        fields = line.split(None, 3)
        if len(fields) == 4 and all(field.isdigit() for field in fields[:3]):
            rows.append((*map(int, fields[:3]), fields[3].rsplit('/', 1)[-1]))
    return rows


def tree_rss(rows, root):
    """Summed RSS in KB of root and all its descendants, plus the name of the largest process."""
    children = {}
    for row in rows:
        children.setdefault(row[1], []).append(row)
    found, pending = [row for row in rows if row[0] == root], [root]
    while pending:
        for row in children.pop(pending.pop(), []):
            found.append(row)
            pending.append(row[0])
    largest = max(found, key=lambda row: row[2], default=(0, 0, 0, None))
    return sum(row[2] for row in found), largest[3]


def measure(command, *, stdin='', env=None, timeout=MAX_RUN_SECONDS):
    """Run a command and report wall time, CPU time and sampled peak memory of its whole tree."""
    if not hasattr(os, 'wait4'):
        raise SystemExit('Benchmarks need macOS or Linux (process accounting is unavailable here).')
    with tempfile.TemporaryFile('w+') as given, tempfile.TemporaryFile('w+') as out, tempfile.TemporaryFile('w+') as err:
        given.write(stdin)
        given.seek(0)
        load = os.getloadavg()[0]
        started = time.monotonic()
        process = subprocess.Popen(command, stdin=given, stdout=out, stderr=err, env=env, cwd=ROOT, start_new_session=True)
        done = threading.Event()
        peak = {'kb': 0, 'program': None, 'at': 0.0, 'samples': 0, 'timed_out': False}

        def sample():
            while True:
                listing = subprocess.run(['ps', '-axo', 'pid=,ppid=,rss=,comm='], capture_output=True, encoding='utf-8', errors='replace').stdout
                if done.is_set():
                    return
                kb, program = tree_rss(parse_ps(listing), process.pid)
                peak['samples'] += 1
                if kb > peak['kb']:
                    peak.update(kb=kb, program=program, at=time.monotonic() - started)
                if time.monotonic() - started > timeout:
                    peak['timed_out'] = True
                    os.killpg(process.pid, signal.SIGKILL)
                    return
                if done.wait(SAMPLE_SECONDS):
                    return
        sampler = threading.Thread(target=sample, daemon=True)
        sampler.start()
        try:
            # wait4 reports CPU used by this child and every descendant it waited for.
            _, status, usage = os.wait4(process.pid, 0)
        except BaseException:
            os.killpg(process.pid, signal.SIGKILL)
            raise
        wall = time.monotonic() - started
        process.returncode = os.waitstatus_to_exitcode(status)
        done.set()
        sampler.join()
        out.seek(0)
        err.seek(0)
        return {'code': process.returncode, 'stdout': out.read(), 'stderr': err.read(), 'timedOut': peak['timed_out'],
                'wallSeconds': round(wall, 3), 'cpuSeconds': round(usage.ru_utime + usage.ru_stime, 3),
                'peakRssMB': round(peak['kb'] / 1024, 1), 'peakRssProgram': peak['program'],
                'peakRssAtSeconds': round(peak['at'], 1), 'rssSamples': peak['samples'], 'loadBefore': round(load, 2)}


# --- driving the pipeline -------------------------------------------------------------------

def whisperx_config():
    from config import get_config
    from local_whisperx import executable_path, settings
    cfg = settings(get_config(backend_override='whisperx'))
    return cfg, executable_path(cfg)


def offline_env(folder):
    """Block network use and ignore personal cookie or language settings; keep the installed model caches."""
    dead = 'http://127.0.0.1:9'
    env = {key: value for key, value in os.environ.items() if not key.endswith('_API_KEY')}
    env.update(PATH=f'{folder}{os.pathsep}{os.environ["PATH"]}', PYTHONDONTWRITEBYTECODE='1', PYTHONUNBUFFERED='1',
               HTTP_PROXY=dead, HTTPS_PROXY=dead, http_proxy=dead, https_proxy=dead, NO_PROXY='', no_proxy='',
               HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1',
               WATCH_COOKIES_FILE='', WATCH_COOKIES_FROM_BROWSER='', WATCH_SUB_LANG='auto')
    return env


def prepare_standin(folder, chosen, fixture):
    """Put a `yt-dlp` that only knows this fixture first on PATH."""
    folder.mkdir(parents=True, exist_ok=True)
    tool = folder / 'yt-dlp'
    tool.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{ROOT / "scripts" / "bench_ytdlp.py"}" "$@"\n')
    tool.chmod(0o755)
    details = folder / 'fixture.json'
    details.write_text(json.dumps({
        'id': VIDEO_ID, 'extractor': 'Instagram' if chosen['kind'] == 'short-form' else 'Youtube',
        'captions': chosen['captions'], 'seconds': fixture['seconds'],
        'vtt': str(fixture['vtt']), 'video': str(fixture['video'])}))
    return {**offline_env(folder), 'YTW_BENCH_FIXTURE': str(details)}


def run_once(chosen, env, out_dir, sources=()):
    short = chosen['kind'] == 'short-form'
    request = {'url': f'https://www.instagram.com/reel/{VIDEO_ID}/' if short else f'https://www.youtube.com/watch?v={VIDEO_ID}',
               'videoId': VIDEO_ID, 'engine': 'local', 'detail': chosen['detail'], 'question': 'benchmark',
               'kind': chosen['kind'], 'outDir': str(out_dir), 'mediaSources': [str(path) for path in sources]}
    request.update({key: chosen[key] for key in ('start', 'end') if chosen[key]})
    result = measure([sys.executable, str(ROOT / 'src' / 'runner.py'), 'run'], stdin=json.dumps(request), env=env)
    stdout, stderr = result.pop('stdout'), result.pop('stderr')
    if result.pop('timedOut'):
        raise SystemExit(f'{chosen["id"]} passed the {MAX_RUN_SECONDS}s limit and was stopped.')
    if result.pop('code'):
        raise SystemExit(f'{chosen["id"]} failed: {stdout[-1000:]}{stderr[-1000:]}')
    value = json.loads(stdout)
    if value['code'] or '## Unavailable evidence' in value['report']:
        raise SystemExit(f'{chosen["id"]} returned incomplete evidence: {value["report"][-800:]}')
    expected = 'captions' if chosen['captions'] else 'whisperx'
    if value['stages']['transcript']['source'] != expected:
        raise SystemExit(f'{chosen["id"]} used {value["stages"]["transcript"]["source"]}, expected {expected}.')
    analysed = analysed_seconds(chosen)
    return {**result, 'realTimeFactor': round(result['wallSeconds'] / analysed, 5),
            'outputFrames': len(list(out_dir.glob('watch-*/frames/*.jpg'))),
            'reportBytes': len(value['report'].encode()), 'stages': value['stages']}


def analysed_seconds(chosen):
    from frames import parse_time
    if chosen['start']:
        return parse_time(chosen['end']) - parse_time(chosen['start'])
    return chosen['minutes'] * 60


def run_case(chosen, repeats):
    from bench_fixtures import make_fixture
    fixtures = WORK / 'fixtures'
    fixtures.mkdir(parents=True, exist_ok=True)
    fixture = make_fixture(fixtures, chosen['visual'], chosen['minutes'])
    with tempfile.TemporaryDirectory(prefix='run-', dir=WORK) as folder:
        folder = Path(folder)
        env = prepare_standin(folder / 'bin', chosen, fixture)
        sources = []
        if chosen['warm']:  # One unmeasured run supplies the saved work that warm runs can reuse.
            sources = [folder / 'earlier']
            run_once({**chosen, 'start': None, 'end': None} if chosen['warm'] == 'full' else chosen, env, sources[0])
        runs = []
        for index in range(repeats):
            out_dir = folder / f'out-{index}'
            runs.append(run_once(chosen, env, out_dir, sources))
            shutil.rmtree(out_dir)
            print(f'[bench] {chosen["id"]} {index + 1}/{repeats}: {runs[-1]["wallSeconds"]}s, '
                  f'{runs[-1]["peakRssMB"]} MB', file=sys.stderr, flush=True)
    return {**chosen, 'sourceSeconds': fixture['seconds'], 'sourceBytes': fixture['video'].stat().st_size,
            'analysedSeconds': analysed_seconds(chosen), 'runs': runs}


def environment(with_whisperx=False):
    def text(*command):
        try:
            return subprocess.run(command, capture_output=True, encoding='utf-8', cwd=ROOT).stdout.strip()
        except OSError:
            return ''
    def sysctl(name):
        return text('sysctl', '-n', name) if sys.platform == 'darwin' else ''
    info = {
        'date': time.strftime('%Y-%m-%d'), 'commit': text('git', 'rev-parse', 'HEAD'),
        'uncommittedChanges': bool(text('git', 'status', '--porcelain', '--', 'src', 'vendor', 'scripts')),
        'chip': sysctl('machdep.cpu.brand_string') or platform.processor() or 'unknown', 'logicalCpus': os.cpu_count(),
        'memoryGB': round(os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_PHYS_PAGES') / 2 ** 30),
        'os': f'macOS {platform.mac_ver()[0]}' if sys.platform == 'darwin' else platform.platform(),
        'power': 'battery' if 'Battery Power' in (text('pmset', '-g', 'batt') if sys.platform == 'darwin' else '') else 'AC or unknown',
        'python': platform.python_version(), 'node': text('node', '--version').lstrip('v') or 'not found',
        'ffmpeg': (text('ffmpeg', '-version').split() + ['', '', 'not found'])[2],
        'rssSampleSeconds': SAMPLE_SECONDS, 'whisperx': None}
    if with_whisperx:
        cfg, executable = whisperx_config()
        package = next(executable.parent.parent.glob('lib/python*/site-packages/whisperx-*.dist-info'), None)
        info['whisperx'] = {'version': package.name.split('-')[1].removesuffix('.dist') if package else 'unknown',
                            'model': cfg['whisperx_model'], 'device': cfg['whisperx_device'],
                            'computeType': cfg['whisperx_compute_type'], 'batchSize': cfg['whisperx_batch_size'],
                            'language': cfg['whisperx_language'] or 'auto'}
    return info


def save(path, document):
    text = json.dumps(document, indent=1, ensure_ascii=False) + '\n'
    if str(Path.home()) in text:
        raise SystemExit('Refusing to write results that contain a personal path.')
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')


# --- reporting ------------------------------------------------------------------------------

def spread(values, digits=1):
    """Median with the full min-max range, or 'not measured' when any value is missing."""
    if not values or any(value is None for value in values):
        return 'not measured'
    middle, low, high = (f'{value:.{digits}f}' for value in (statistics.median(values), min(values), max(values)))
    return f'{middle} ({low}-{high})'


def seconds_of(runs, stage):
    values = [run['stages']['ms'][stage] for run in runs]
    return [None if value is None else value / 1000 for value in values]


def render(document):
    """The Markdown tables for docs/BENCHMARKS.md, built only from the raw results."""
    head = ['Case', 'Wall s', 'CPU s', 'Peak RSS MB', 'Real-time factor', 'Frames s', 'Audio s', 'WhisperX s', 'Candidates / after dedup / kept', 'Report KB']
    lines = ['| ' + ' | '.join(head) + ' |', '|' + '---|' * len(head)]
    for entry in document['cases']:
        runs = entry['runs']
        def stage(name):
            values = seconds_of(runs, name)
            return 'did not run' if all(value is None for value in values) else spread(values, 2)
        # Memory is sampled every half second, so a very short run has no meaningful peak.
        memory = spread([r['peakRssMB'] for r in runs], 0) if min(r['rssSamples'] for r in runs) >= 3 else 'too short to sample'
        counts = sorted({(f['candidates'], f['afterDedup'], run['outputFrames']) for run in runs for f in [run['stages']['frames']]})
        lines.append('| ' + ' | '.join([
            f'`{entry["id"]}`', spread([r['wallSeconds'] for r in runs], 2), spread([r['cpuSeconds'] for r in runs]),
            memory, spread([r['realTimeFactor'] for r in runs], 4),
            stage('frameExtraction'), stage('audioExtraction'), stage('transcription'),
            '; '.join(' / '.join(map(str, c)) for c in counts), spread([r['reportBytes'] / 1000 for r in runs])]) + ' |')
    return '\n'.join(lines)


def compare(before, after):
    """One row per case measured in both files. Nothing is estimated for a case missing from either."""
    old = {entry['id']: entry for entry in before['cases']}
    lines = ['| Case | Before s | After s | Reused | Frames before / after |', '|---|---|---|---|---|']
    for entry in after['cases']:
        earlier = old.get(entry['id'])
        if not earlier:
            continue
        reused = sorted({name for run in entry['runs'] for name, used in run['stages'].get('reused', {}).items() if used})
        kept = [' or '.join(sorted({str(run['outputFrames']) for run in case['runs']})) for case in (earlier, entry)]
        lines.append(f"| `{entry['id']}` | {spread([r['wallSeconds'] for r in earlier['runs']], 2)} | "
                     f"{spread([r['wallSeconds'] for r in entry['runs']], 2)} | {', '.join(reused) or 'nothing'} | {' / '.join(kept)} |")
    return '\n'.join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--list', action='store_true', help='show the cases and exit')
    parser.add_argument('--render', metavar='JSON', help='print the Markdown table for saved results and exit')
    parser.add_argument('--compare', nargs=2, metavar=('BEFORE', 'AFTER'), help='print a before and after table and exit')
    parser.add_argument('--cases', help='comma-separated case ids (default: every ffmpeg-only case)')
    parser.add_argument('--repeats', type=int, default=3)
    parser.add_argument('--out', default=str(WORK / 'pipeline.json'))
    parser.add_argument('--whisperx', action='store_true', help='allow the 5-minute WhisperX case (heavy, local AI model)')
    parser.add_argument('--allow-long-transcription', action='store_true',
                        help='allow the remaining WhisperX cases, up to 60 minutes of speech. Ask the owner of the Mac first')
    parser.add_argument('--keep-fixtures', action='store_true', help='leave generated videos in .data/bench')
    args = parser.parse_args()
    if args.list:
        for chosen in CASES:
            print(f'{chosen["tier"]:14} {chosen["id"]}')
        return
    if args.render:
        print(render(json.loads(Path(args.render).read_text(encoding='utf-8'))))
        return
    if args.compare:
        print(compare(*(json.loads(Path(path).read_text(encoding='utf-8')) for path in args.compare)))
        return
    allowed = {'default'} | ({'whisperx'} if args.whisperx else set()) | ({'long-whisperx'} if args.allow_long_transcription else set())
    wanted = args.cases.split(',') if args.cases else [chosen['id'] for chosen in CASES if chosen['tier'] in allowed]
    known = {chosen['id']: chosen for chosen in CASES}
    for name in wanted:
        if name not in known:
            raise SystemExit(f'Unknown case {name}. Use --list.')
        if known[name]['tier'] not in allowed:
            flag = '--whisperx' if known[name]['tier'] == 'whisperx' else '--allow-long-transcription'
            raise SystemExit(f'{name} runs a local AI model. Pass {flag} to allow it.')
    if args.repeats < 1:
        raise SystemExit('--repeats must be at least 1.')
    from bench_fixtures import missing_tools
    if missing_tools():
        raise SystemExit(f'Missing tools: {", ".join(missing_tools())}. Fixtures need ffmpeg and macOS speech.')
    document = {'schemaVersion': 1, 'kind': 'pipeline', 'repeats': args.repeats,
                'environment': environment(any(known[name]['tier'] != 'default' for name in wanted)), 'cases': []}
    try:
        for name in wanted:
            document['cases'].append(run_case(known[name], args.repeats))
            save(args.out, document)
    finally:
        if not args.keep_fixtures:
            shutil.rmtree(WORK / 'fixtures', ignore_errors=True)
    print(render(document))


if __name__ == '__main__':
    main()
