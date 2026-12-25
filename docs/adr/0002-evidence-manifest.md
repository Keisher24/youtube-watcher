# ADR 2: A checked evidence record, and reuse only when everything matches

Status: proposed, December 2026

## Problem

The video engine described its frames and transcript only in a Markdown report. The app found image files by searching
that whole report for lines that look like a frame entry.

| Situation | What happened |
|---|---|
| A video title looks like a frame entry | The AI step tried to open that path and the run failed. A containment check stopped files outside the run from being used |
| The data folder is moved | Every saved frame stopped working, because reports hold absolute paths |
| The same video is analysed again | Only the download was reused. Frames were extracted again, and WhisperX ran again |
| Only the time range changes on a video without captions | WhisperX transcribed the whole video again |

## Decision

Each local run writes `evidence/<run>/watch-*/manifest.json`. It holds the source, the media fingerprint, every frame
(relative path, time, reason, size, SHA-256), the full transcript, and the settings that produced them. The Markdown
report is still written, but only for people and the AI prompt to read.

**Which files a run may use** is decided in one place, `src/evidence.mjs`. The AI step, the frame viewer and saved notes
all use it. A path must be inside that run's own evidence folder, also after following links.

**Reuse** happens part by part, and only from earlier runs of the same YouTube video in this app:

| Part | Reused when |
|---|---|
| Download | Same video, not a live stream, and the file still matches its fingerprint |
| Captions | Same caption language setting |
| WhisperX transcript | Same WhisperX version, model, device, precision, batch size and language. The full transcript is kept, so any time range works |
| Frames | Same video file and exactly the same range, detail, size, limits and duplicate setting. Each image must match its SHA-256 |

Anything missing, damaged or different is a miss, and that part is made again. Each run gets its own names for reused
files (hard links, or copies on disks without them), so deleting one run never affects another.

The manifest is replaced by an atomic rename after the frames are done and again at the end. A run stopped during a long
transcription therefore keeps its frames.

## Older runs

They have no manifest and are not rewritten. Their frames are read from the report's Frames section only, using the part
of each path inside the run's own evidence folder. Their downloads and captions are reused as before. Their frames and
WhisperX transcripts are not, because the settings behind them were not recorded.

`CAPTIONS_VERSION` is part of the caption settings. Raising it makes the app read saved caption files again, while frames and
WhisperX transcripts stay reusable. Version 2 keeps each line of scrolling captions once.

## Considered and not chosen

- **A shared cache folder.** It needs its own size limit, cleanup and reference counting. Reusing from the runs in the
  library means that deleting runs is the cleanup.
- **Hashing the whole video.** That reads gigabytes on every run. The fingerprint is the size plus three 1 MB samples,
  which catches cut-short and replaced files but not a small change elsewhere in the file.
- **Reusing frames from a wider range.** A focused range samples more densely, so the wider set would give less detail.

## Limits

- Captions or a transcript that change on YouTube later are not noticed. Delete the earlier runs of that video to fetch
  them again.
- Short-form videos, Gemini runs and cloud transcription are never reused.
- AI answers are never reused. Asking again always makes a new request.
