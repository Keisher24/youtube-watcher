# YT Watcher

A Mac app that turns YouTube videos into notes you can check. It collects the transcript and frames on your Mac, asks
your own Codex or Claude Code to write the notes, and lets you click a cited time to see the words and picture behind it.

![Notes from a video, with cited times and a frame beside the step it explains](docs/images/notes.png)

*Pictures in this file come from the [demo](#try-it-without-an-account): a sample video made for this project, and answers
written in advance.*

## What it does

- **Six kinds of notes**, alone or combined: summary, lesson, playbook, agent skill, podcast notes, trading rules.
- **Ask about a video.** Follow-up questions are answered from the saved transcript and frames.
- **Check any cited time.** Click a time to see what was said and shown there. Times with no evidence nearby are listed.
- **Nothing is done twice.** Repeat runs reuse the download, transcript and frames when the settings still match.
- **Stopped runs continue** from the last finished step. Reopening the app never starts AI work by itself.
- Reels and TikTok lessons, Obsidian notes with pictures, Markdown export, and signed in-app updates.

| Check a cited time | Ask about the video |
|---|---|
| ![The saved words and frame at 01:28](docs/images/check-a-time.png) | ![An answer with cited times and a frame](docs/images/ask.png) |

## Try it without an account

You need [Node.js](https://nodejs.org) 22 or newer. Nothing else is installed or downloaded.

```sh
git clone https://github.com/Keisher24/youtube-watcher.git
cd youtube-watcher
npm run demo
```

The demo is the real app with a two-minute sample video and a stand-in program in place of the AI. **It uses no AI, account
or network.** Every answer says so. What it does and does not show is in [Testing](docs/TESTING.md#the-demo).

## Install the Mac app

Needs an Apple Silicon Mac with macOS 13 or newer, and your own Codex or Claude Code sign-in.

1. Download `YTWatcher-macOS.zip` from the [latest release](https://github.com/Keisher24/youtube-watcher/releases/latest).
2. Unzip it and run `Setup-YT-Watcher.command`. It asks before downloading about 1.5 GB of video tools.
3. Install and sign in to [Codex](https://developers.openai.com/codex/cli/) or [Claude Code](https://code.claude.com/docs/en/overview).
4. Open the app, paste a link, choose your notes, and press **Analyze video**.

The app is not notarized by Apple, so macOS may block the first opening. The [installation guide](INSTALL.md) covers this,
building from source, and problems.

| Platform | State |
|---|---|
| Apple Silicon Mac | Supported. A first installation on a completely new Mac has not been tested |
| Windows | Experimental, in a browser. Automated tests run on Windows, but nobody has tried a full installation |
| Intel Mac | Not supported, because a required part (PyTorch 2.8) is not published for it |

## What leaves your Mac

| Choice | What is sent, and to whom |
|---|---|
| Codex or Claude | The transcript, sampled frames and your goal go to that provider, through its official program and your own account |
| No AI | Nothing about the video goes to an AI provider |
| Gemini (optional, your own key) | The video link and your goal go to Google |

The app also contacts the video's site for the video, its title and its picture, and GitHub for updates. Videos without
captions are transcribed on your Mac with WhisperX. The app never switches to a cloud service by itself, never reads your
Codex or Claude sign-in, and has no tracking. See the [threat model](docs/THREAT_MODEL.md).

## How it works

```mermaid
flowchart LR
  window["Mac window (Swift, WebKit)"] <-->|JSON lines| api["Queue and API (Node.js)"]
  api --> engine["Video engine (Python): yt-dlp, FFmpeg, WhisperX"]
  api --> cli["Your Codex or Claude Code"]
  api --> disk[("One folder per run")]
```

The app has no npm dependencies. The page is plain JavaScript, and the video engine uses Python's standard library.

- [Architecture](docs/ARCHITECTURE.md): how a run moves, and what is kept on disk
- Design decisions: [storage](docs/adr/0001-file-storage.md), [evidence and reuse](docs/adr/0002-evidence-manifest.md),
  [questions](docs/adr/0003-ask-about-this-video.md)
- [Implementation status](docs/IMPLEMENTATION_STATUS.md): what is done, and what is not

## Measured results

| What | Before | After |
|---|---|---|
| Preparing the same video again, for 5 to 60 minute videos | 12 to 39 s | about 0.1 s |
| New time range on a 5 minute video without captions | 25 s | 0.9 s |
| Transcript text sent to the AI, 10 saved runs with automatic captions | 6.3M characters | 2.3M characters |

The times are medians of three runs on an Apple M5 with generated videos. They leave out downloading and the AI, and
**first runs did not get faster**. Methods and raw results are in [Benchmarks](docs/BENCHMARKS.md) and
[AI evaluation](docs/AI_EVALUATION.md). Whether the notes are correct has not been measured.

## Development

```sh
npm test             # every test, about 10 seconds, no network or AI
npm run demo         # the app with sample data
npm start            # the app in a browser, with your own tools and accounts
npm run build:mac    # build/YT Watcher.app (needs Apple's Command Line Tools)
```

Tests run on macOS, Windows and Linux for every pull request. [Testing](docs/TESTING.md) also lists the checks a person has to
do. To contribute, read [CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through [SECURITY.md](SECURITY.md).

The app keeps its data in `~/Library/Application Support/YT Watcher/`, or in `.data/` when it runs in a browser. The video
engine in `vendor/watch/` started as version 0.3.2 of the MIT-licensed *watch* skill and has been extended here.
