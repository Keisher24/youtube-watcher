"""The checked record of what one local run produced, saved beside its files as manifest.json.

It lists the frames and the full transcript, with the settings that made them, so that programs never have
to read them back out of the Markdown report, and so a later run of the same video can reuse them.

Everything in a manifest came from a video or a file on disk. Treat it as untrusted: load() checks the shape,
and reused frames are checked against their recorded size and SHA-256.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import tempfile
from pathlib import Path

from transcribe import Segments, normalize_segments

SCHEMA_VERSION = 1
# Raise this whenever a change to frame selection or transcript handling could give a different result for the
# same settings. Older evidence stays readable but is no longer reused.
PIPELINE_VERSION = 1
MANIFEST = 'manifest.json'
MAX_BYTES = 64_000_000
# Raise CAPTIONS_VERSION instead when only the reading of captions changes, so frames and WhisperX text stay reusable.
CAPTIONS_VERSION = 2  # 2: lines of scrolling captions are kept once.
FINISHED = ('not_live', 'was_live')
_FRAME_PATH = re.compile(r'frames/[A-Za-z0-9_-]+\.(?:jpg|png)')
_SAMPLE = 1 << 20


def caption_settings(sub_lang: str) -> dict:
    return {'kind': 'captions', 'subLang': sub_lang, 'version': CAPTIONS_VERSION}


def one_line(value: object, limit: int = 300) -> str | None:
    """Untrusted metadata as one line that cannot imitate report structure or a file reference."""
    if not isinstance(value, str):
        return None
    return ' '.join(re.sub(r'[\x00-\x1f\x7f\u0085\u2028\u2029]', ' ', value).replace('`', "'").split())[:limit] or None


def fingerprint(path) -> dict:
    """Identify a media file by its size and three samples. Hashing gigabytes on every run would be slow."""
    size = os.path.getsize(path)
    digest = hashlib.sha256()
    with open(path, 'rb') as stream:
        for offset in sorted({0, max(0, size // 2 - _SAMPLE // 2), max(0, size - _SAMPLE)}):
            stream.seek(offset)
            digest.update(stream.read(_SAMPLE))
    return {'bytes': size, 'sampleSha256': digest.hexdigest()}


def link_or_copy(source: Path, target: Path) -> None:
    """Give target its own name for the same bytes. Copy when the disk does not support hard links."""
    try:
        target.hardlink_to(source)
    except FileExistsError:
        raise
    except (OSError, NotImplementedError):
        shutil.copy2(source, target)


def describe_frames(work: Path, frames: list[dict], format_time) -> list[dict]:
    items = []
    for frame in frames:
        path = Path(frame['path'])
        data = path.read_bytes()
        if not data:
            raise ValueError('a frame file is empty')
        items.append({'path': path.relative_to(work).as_posix(), 'seconds': frame['timestamp_seconds'],
                      'time': format_time(frame['timestamp_seconds']), 'reason': frame.get('reason', 'selected'),
                      'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
    return items


def save(work: Path, manifest: dict) -> None:
    """Replace the manifest in one step, so a crash leaves the previous version or the new one."""
    document = _check({'schemaVersion': SCHEMA_VERSION, 'pipelineVersion': PIPELINE_VERSION, **manifest})
    handle, temporary = tempfile.mkstemp(prefix='.manifest-', dir=work)
    try:
        with os.fdopen(handle, 'w', encoding='utf-8') as stream:
            json.dump(document, stream, ensure_ascii=False, allow_nan=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, work / MANIFEST)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


def _number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


def _check(value) -> dict:
    """Raise ValueError unless every part that readers rely on has the expected shape."""
    def need(condition):
        if not condition:
            raise ValueError('invalid evidence manifest')
    need(isinstance(value, dict) and value.get('schemaVersion') == SCHEMA_VERSION)
    need(isinstance(value.get('source'), dict) and isinstance(value.get('media'), dict))
    frames, transcript = value.get('frames'), value.get('transcript')
    need(isinstance(frames, dict) and isinstance(frames.get('items'), list) and isinstance(frames.get('facts'), dict))
    for item in frames['items']:
        need(isinstance(item, dict) and isinstance(item.get('path'), str) and _FRAME_PATH.fullmatch(item['path']))
        need(_number(item.get('seconds')) and _number(item.get('bytes')) and isinstance(item.get('reason'), str)
             and isinstance(item.get('time'), str) and isinstance(item.get('sha256'), str))
    need(len({item['path'] for item in frames['items']}) == len(frames['items']))
    if transcript is not None:
        need(isinstance(transcript, dict) and isinstance(transcript.get('gaps'), list)
             and isinstance(transcript.get('label'), str))
        normalize_segments(transcript)
    return value


def load(work: Path) -> dict | None:
    """Read a manifest, or None when it is missing, damaged, or from a different version."""
    try:
        path = work / MANIFEST
        if path.is_symlink() or path.stat().st_size > MAX_BYTES:
            return None
        value = _check(json.loads(path.read_text(encoding='utf-8')))
        return value if value.get('pipelineVersion') == PIPELINE_VERSION else None
    except (OSError, ValueError, RecursionError):
        return None


def saved_runs(sources, video_id: str) -> list[tuple[Path, dict]]:
    """Every readable manifest for this finished video, in the order the sources were given."""
    found = []
    for source in sources:
        root = Path(source).resolve()
        for work in sorted(root.glob('watch-*'), key=lambda path: path.name):
            if not work.resolve().is_relative_to(root):
                continue
            manifest = load(work)
            # A live stream is still growing, so what was saved during it may be incomplete.
            if manifest and manifest['source'].get('videoId') == video_id and manifest['source'].get('liveStatus') in FINISHED:
                found.append((work, manifest))
    return found


def find_transcript(saved, *, sub_lang: str, whisperx: dict | None) -> tuple[dict, dict] | None:
    """The full transcript and its source from an earlier run with the same settings. Captions come first."""
    wanted = [caption_settings(sub_lang)]
    if whisperx:
        wanted.append({'kind': 'whisperx', **whisperx})
    for settings in wanted:
        for _, manifest in saved:
            transcript = manifest['transcript']
            if transcript and transcript.get('settings') == settings and not transcript['gaps']:
                return transcript, manifest['source']
    return None


def segments_of(transcript: dict) -> Segments:
    return normalize_segments(transcript)


def reuse_frames(saved, settings: dict, media: dict, out_dir: Path) -> tuple[list[dict], dict] | None:
    """Link the frames of an earlier run that used the same video file and exactly the same settings."""
    for work, manifest in saved:
        record = manifest['frames']
        if not record['items'] or record.get('settings') != settings or manifest['media'].get('fingerprint') != media:
            continue
        try:
            out_dir.mkdir(parents=True, exist_ok=True)
            frames = []
            for index, item in enumerate(record['items']):
                source = (work / item['path']).resolve()
                if not source.is_relative_to(work.resolve()):
                    raise ValueError('frame outside its run')
                target = out_dir / source.name
                link_or_copy(source, target)
                data = target.read_bytes()
                if len(data) != item['bytes'] or hashlib.sha256(data).hexdigest() != item['sha256']:
                    raise ValueError('frame changed since it was saved')
                frames.append({'index': index, 'timestamp_seconds': item['seconds'], 'path': str(target), 'reason': item['reason']})
            return frames, dict(record['facts'])
        except (OSError, ValueError):
            # Missing, damaged, or being deleted right now: try another run, else extract them again.
            shutil.rmtree(out_dir, ignore_errors=True)
    return None
