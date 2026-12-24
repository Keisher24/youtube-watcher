"""Stable JSON boundary around the bundled watch engine. Never returns credentials."""
import contextlib
import io
import json
import os
from pathlib import Path
import sys
sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'vendor' / 'watch'))

def main():
    from config import get_config, load_gemini_key
    if sys.argv[1] == 'status':
        import shutil
        c = get_config()
        from local_setup import check
        local = check()
        print(json.dumps({'engine': c['engine'], 'geminiReady': bool(load_gemini_key()),
                          'model': c['gemini_model'], 'backend': 'whisperx', 'local': local,
                          'tools': {x: bool(shutil.which(x)) for x in ('ffmpeg', 'ffprobe', 'yt-dlp')}}))
        return
    if sys.argv[1] == 'setup':
        import subprocess
        from local_setup import check
        code = subprocess.run([sys.executable, str(ROOT / 'src' / 'local_setup.py'), '--install'], stdout=sys.stderr, stderr=sys.stderr).returncode
        print(json.dumps({'code': code, 'local': check()}))
        return
    request = json.load(sys.stdin)
    import watch
    from stage_timing import StageRecorder
    argv = ['watch', request['url'], '--engine', request['engine'], '--question', request['question'], '--out-dir', request['outDir']]
    if request['engine'] == 'local':
        argv.extend(['--detail', request['detail'], '--whisper', 'whisperx'])
    if request.get('kind') == 'short-form':
        argv.extend(['--include-description', '--resolution', '720', '--max-frames', '36'])
    for flag in ('start', 'end'):
        if request.get(flag): argv.extend(['--' + flag, request[flag]])
    sys.argv = argv
    report = io.StringIO()
    stages = StageRecorder()
    result = {}
    with contextlib.redirect_stdout(report):
        code = watch.main(media_sources=request.get('mediaSources', []), video_id=request.get('videoId'), stages=stages, result=result)
    print(json.dumps({'code': code, 'report': report.getvalue(), 'stages': stages.snapshot(), 'manifest': result.get('manifest')}))

if __name__ == '__main__':
    try:
        main()
    except (Exception, SystemExit) as exc:
        print(json.dumps({'error': str(exc) or 'Video processing failed.'}))
        sys.exit(1)
