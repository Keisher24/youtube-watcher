"""Make the evidence behind `npm run demo` again: draw the slides, then run the real video pipeline on them once.

The slides and the narration below were written for this repository. Nothing is downloaded.
Needs FFmpeg and Google Chrome. The result in demo/evidence/ is committed, so the demo itself needs neither.
"""
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / 'scripts'), str(ROOT / 'vendor' / 'watch')]
from bench import prepare_standin  # noqa: E402
from bench_fixtures import build_vtt, ffmpeg  # noqa: E402

CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
VIDEO_ID = 'YTWatchDemo'
FOLDER_MARK = '{{EVIDENCE}}'
SECONDS = 120
TARGET = ROOT / 'demo' / 'evidence'

# Each slide: when it appears, and what it shows.
SLIDES = [
    (0, '<small>A two-minute guide</small><h1>The 3-2-1 backup rule</h1><p>Keep your photos and files, even when something breaks.</p>'),
    (14, '<small>Rule 1</small><h1><b>3</b> copies</h1><ul><li>The original</li><li>Backup one</li><li>Backup two</li></ul>'),
    (32, '<small>Rule 2</small><h1><b>2</b> kinds of storage</h1><ul><li>An external drive</li><li>A cloud service</li></ul>'),
    (50, '<small>Rule 3</small><h1><b>1</b> copy somewhere else</h1><p>Fire, theft and floods reach everything in one room.</p>'),
    (68, '<small>Test it</small><h1>Restore test</h1><table><tr><td>Files restored</td><td>412</td></tr><tr><td>Files missing</td><td>0</td></tr><tr><td>Time needed</td><td>6 min</td></tr></table>'),
    (88, '<small>Common mistake</small><h1>Syncing is not a backup</h1><p>Delete a file here, and it is deleted there too.</p>'),
    (104, '<small>Checklist</small><h1>Start today</h1><ul><li>Plug in a drive</li><li>Turn on automatic backups</li><li>Set a monthly reminder</li></ul>'),
]
# Each line of narration and when it starts. A line lasts until just before the next one.
NARRATION = [
    (0, 'Most people think about backups on the day a computer stops working.'),
    (5, 'This rule takes two minutes to learn, and it is easy to remember: three, two, one.'),
    (14, 'Three means three copies of anything you would hate to lose.'),
    (19, 'The file you work on is the first copy, and you add two backups.'),
    (25, 'With only one backup, a single bad drive can still take everything.'),
    (32, 'Two means two different kinds of storage.'),
    (36, 'An external drive is fast and cheap, but it can be dropped.'),
    (42, 'A cloud service survives the drop, but it is slower to restore from.'),
    (50, 'One means one copy that lives somewhere else.'),
    (54, 'If a fire or a thief reaches your desk, a drive in the same drawer is gone as well.'),
    (61, 'The cloud copy counts, and so does a drive at a friend\'s house.'),
    (68, 'A backup you have never restored is only a hope.'),
    (72, 'Pick one folder, restore it to a new place, and open a few files.'),
    (79, 'Here is what my last test looked like.'),
    (83, 'Do this on the first Sunday of every month.'),
    (88, 'One warning: syncing is not a backup.'),
    (92, 'If you delete a photo by mistake, a synced folder deletes it everywhere.'),
    (98, 'A real backup keeps older versions, so you can go back.'),
    (104, 'So start today, with the drive you already own.'),
    (109, 'Turn on automatic backups, because a plan you must remember will be forgotten.'),
    (116, 'Then add the cloud copy this weekend.'),
]
PAGE = '''<meta charset="utf-8"><style>
body{margin:0;width:1280px;height:720px;box-sizing:border-box;padding:84px 100px;background:#fff6f2;color:#3a1526;
font-family:"Avenir Next",Helvetica,Arial,sans-serif;border-left:28px solid #e8604c}
small{font-size:34px;color:#b8402e;font-weight:600}h1{font-size:88px;margin:18px 0 40px;line-height:1.05}b{color:#e8604c;font-size:150px}
p,li,td{font-size:46px;line-height:1.5}p,ul{margin:0}td{padding:8px 70px 8px 0;border-bottom:3px solid #f0cfc5}td+td{font-weight:700}</style>'''


def main():
    if not shutil.which('ffmpeg') or not Path(CHROME).exists():
        raise SystemExit('This needs FFmpeg and Google Chrome.')
    with tempfile.TemporaryDirectory() as name:
        work = Path(name).resolve()
        listing = []
        for index, (start, body) in enumerate(SLIDES):
            page, image = work / f'slide-{index}.html', work / f'slide-{index}.png'
            page.write_text(PAGE + body, encoding='utf-8')
            subprocess.run([CHROME, '--headless=new', f'--user-data-dir={work / "chrome"}', '--no-first-run', '--hide-scrollbars',
                            '--window-size=1280,720', f'--screenshot={image}', page.as_uri()], check=True, capture_output=True, timeout=60)
            end = SLIDES[index + 1][0] if index + 1 < len(SLIDES) else SECONDS
            listing += [f"file '{image}'", f'duration {end - start}']
        (work / 'slides.txt').write_text('\n'.join([*listing, listing[-2]]) + '\n', encoding='utf-8')
        ffmpeg('-f', 'concat', '-safe', '0', '-i', work / 'slides.txt', '-vf', 'fps=30,format=yuv420p', '-c:v', 'libx264',
               '-g', '150', '-t', SECONDS, work / 'video.mp4')
        ends = [start for start, _ in NARRATION[1:]] + [SECONDS]
        (work / 'video.vtt').write_text(build_vtt([(start, end - .2, text) for (start, text), end in zip(NARRATION, ends)]), encoding='utf-8')

        env = prepare_standin(work / 'tools', {'kind': 'youtube', 'captions': True}, {'seconds': SECONDS, 'vtt': work / 'video.vtt', 'video': work / 'video.mp4'})
        details = Path(env['YTW_BENCH_FIXTURE'])
        details.write_text(json.dumps({**json.loads(details.read_text()), 'id': VIDEO_ID, 'title': 'The 3-2-1 backup rule', 'uploader': 'YT Watcher sample video'}))
        request = {'url': f'https://www.youtube.com/watch?v={VIDEO_ID}', 'videoId': VIDEO_ID, 'engine': 'local', 'detail': 'balanced',
                   'question': 'demo', 'kind': 'youtube', 'outDir': str(work / 'out'), 'mediaSources': []}
        done = subprocess.run([sys.executable, str(ROOT / 'src' / 'runner.py'), 'run'], input=json.dumps(request), env=env, capture_output=True, text=True)
        value = json.loads(done.stdout)
        if value.get('error') or value['code']:
            raise SystemExit(value.get('error') or value['report'])

        made = (work / 'out' / value['manifest']).parent
        shutil.rmtree(TARGET, ignore_errors=True)
        (TARGET / 'frames').mkdir(parents=True)
        manifest = json.loads((made / 'manifest.json').read_text(encoding='utf-8'))
        for item in manifest['frames']['items']:
            shutil.copyfile(made / item['path'], TARGET / item['path'])
        # The video itself is not shipped, so nothing may claim that it can be reused.
        manifest['media'] = None
        (TARGET / 'manifest.json').write_text(json.dumps(manifest, indent=1, ensure_ascii=False) + '\n', encoding='utf-8')
        report = re.sub(r'- \*\*Local media:.*\n', '', value['report'])
        (TARGET / 'report.md').write_text(report.replace(str(made), FOLDER_MARK), encoding='utf-8')
        print(f'{len(manifest["frames"]["items"])} frames, {sum(f.stat().st_size for f in TARGET.rglob("*") if f.is_file()) // 1000} KB in {TARGET.relative_to(ROOT)}')


if __name__ == '__main__':
    main()
