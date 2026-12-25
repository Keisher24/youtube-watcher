# Architecture

YT Watcher runs on one Mac. The interface, queue, transcription and history are local. When Codex, Claude Code or
Gemini is selected, that provider receives the video evidence or link, so those runs are not offline.

```mermaid
flowchart LR
  shell["Mac shell (Swift, WebKit)"] -->|JSON lines over stdio| bridge[bridge.mjs]
  browser[Browser mode] -->|loopback HTTP + token| api
  bridge --> api["API and queue (server.mjs)"]
  api --> store["Storage (storage.mjs)"]
  api --> runner["Video engine (runner.py, vendor/watch)"]
  api --> ai["AI step (synthesize.mjs)"]
  api --> ask["Question evidence (ask.mjs)"] --> ai
  runner --> tools[yt-dlp, FFmpeg, WhisperX]
  runner -->|Gemini mode only| gemini[Gemini]
  ai --> cli[Codex or Claude Code CLI]
  store --> disk[(Data folder)]
```

## How a run moves

One video is processed at a time. Questions about saved videos have their own queue. `status` is what people see. `phase` is the next unfinished step, saved with the run.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> evidence: download, transcribe, choose frames
  evidence --> analyze: evidence saved
  analyze --> export: AI output saved
  export --> done: note saved, if requested
  evidence --> stopped
  analyze --> stopped
  export --> stopped
  stopped --> queued: Resume or Try again
```

`stopped` is one of three statuses: `failed`, `cancelled` (by the person) or `interrupted` (the app closed).

| Rule | Why |
|---|---|
| Each step is saved before the next one starts | Resuming skips finished work |
| The AI step never starts while evidence cannot be saved | A result should not depend on evidence that may be lost |
| AI output is saved before the Obsidian export | An export problem cannot lose it |
| Reopening the app never restarts a run | AI usage needs a deliberate choice |
| If saving fails, the queue pauses and retries (5 s, up to 60 s) | A full disk is usually temporary |
| Text of finished runs is read from disk when needed | Memory does not grow with history |

The Mac window and the backend exchange one JSON message per line. The window joins the incoming bytes before decoding,
because a chunk can end inside a character.

The page asks for changes every 2 seconds while something is running and every 10 seconds otherwise. It sends the version
of the list it already has, and gets the list back only if that changed. It asks at once when the window is shown again.

If the app is killed after the AI answers but before the output is saved, that answer is lost and resuming asks again.
If it is killed between writing an Obsidian note and recording it, resuming writes a second, numbered note.

## Reusing earlier work

Before downloading, transcribing or choosing frames, a local run looks for an earlier run of the same YouTube video.
Each part is reused only if the settings match and the saved files pass their checks.

```mermaid
flowchart TD
  start[New local run] --> media{Saved download intact?}
  media -->|yes| text{Transcript with the same settings?}
  media -->|no| download[Download] --> text
  text -->|yes| frames{Frames with the same settings and range?}
  text -->|no| transcribe[Captions, else WhisperX] --> frames
  frames -->|yes| save[Save evidence record]
  frames -->|no| extract[Extract frames] --> save
```

## What is kept on disk

| Part | Needed for | Removed when |
|---|---|---|
| Downloaded video and audio | Processing the same video again | The person picks it in Settings, or deletes the video |
| Frames, transcript and record | Notes, questions, reruns, checking cited times | The last run that uses them is deleted |
| Notes and history | The library | The run is deleted |
| `runs.json` from build 108 and older | Going back to those builds | The person removes it in Settings |

Nothing is cleaned up automatically. Cleanup waits for a running video, never follows symbolic links, and counts a file
shared by several runs once (`src/disk.mjs`).

The rules are in [ADR 2](adr/0002-evidence-manifest.md). How questions choose their evidence is in
[ADR 3](adr/0003-ask-about-this-video.md), and what has been measured is in [AI evaluation](AI_EVALUATION.md). Storage is described in [ADR 1](adr/0001-file-storage.md).
Trust boundaries and protections are in the [threat model](THREAT_MODEL.md).
Measured times are in [Benchmarks](BENCHMARKS.md).
