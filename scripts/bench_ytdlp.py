"""Offline stand-in for yt-dlp, used by scripts/bench.py and scripts/make_demo.py. It never opens a connection.

It answers the three calls download.py makes (metadata, captions, media) from local fixture
files, so everything after the network boundary is the real pipeline.
"""
import json
import os
from pathlib import Path
import sys


def main(argv, fixture):
    output = next(argv[i + 1] for i, arg in enumerate(argv) if arg == '-o' and ':' not in argv[i + 1][:12])
    run = Path(output.replace('%%', '%')).parent
    if '--skip-download' in argv and '--write-info-json' in argv:
        tracks = {'en': [{'ext': 'vtt'}]} if fixture['captions'] else {}
        info = {'id': fixture['id'], 'extractor_key': fixture['extractor'], 'live_status': 'not_live',
                'vcodec': 'h264', 'title': fixture.get('title', 'Synthetic benchmark clip'),
                'uploader': fixture.get('uploader', 'YT Watcher benchmark'),
                'duration': fixture['seconds'], 'language': 'en', 'subtitles': tracks,
                'description': 'A generated clip. No real footage or person.'}
        (run / 'video.info.json').write_text(json.dumps(info), encoding='utf-8')
    elif '--skip-download' in argv:
        (run / 'video.en.vtt').write_bytes(Path(fixture['vtt']).read_bytes())
    else:
        video = run / 'video.mp4'
        video.hardlink_to(fixture['video'])
        record = Path(argv[argv.index('--print-to-file') + 2].replace('%%', '%'))
        record.write_text(json.dumps(str(video)) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main(sys.argv[1:], json.loads(Path(os.environ['YTW_BENCH_FIXTURE']).read_text(encoding='utf-8')))
