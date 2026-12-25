# Testing

## Every change

```sh
npm test                          # all tests
python3 scripts/check-syntax.py   # Python files compile
npm run build:mac                 # Mac only, for changes in native/ or before a release
```

The tests use no network, no AI account and no real history. Each one works in its own temporary folder. A few video tests need
FFmpeg or a Mac and are skipped elsewhere. GitHub runs them on macOS, Windows and Linux for every pull request, and
on a Mac it also builds the app and tests update signatures.

| Area | Files in `tests/` | What stands in for the real thing |
|---|---|---|
| Saving, crashes, damaged files | `storage`, `recovery` | A file system that fails on demand, and processes that are killed |
| Queue, API, cancelling | `server`, `runtime`, `timing` | Small real programs, some of which ignore being stopped |
| Video engine | `media-pipeline`, `evidence`, `runner`, `short-form` | A script in place of yt-dlp, with generated video and captions |
| AI step and questions | `synthesis`, `providers`, `ask`, `codex-errors` | A program that records what it was sent |
| Security | `security`, `skill-install`, `updates` | Hostile titles, paths, links and Markdown |
| Whole flow | `demo`, `bridge` | The demo's stand-in, started as a real program |

## The demo

```sh
npm run demo                    # opens your browser on a Mac, and prints the link everywhere
npm run demo -- --fresh         # start again with an empty library
npm run demo -- --fail-once     # the first AI request fails, to show Try again
```

| Real | Not real |
|---|---|
| The page, API, queue, saving, resuming and cancelling | The video is not on YouTube, and nothing is downloaded |
| Building the request, starting the AI program, reading its reply | The AI: `demo/stand-in.mjs` returns prepared notes, or the matching transcript lines |
| Choosing evidence for questions and checking cited times | The wait: the stand-in pauses for 2.5 seconds, so there is time to press Cancel |
| The transcript and frames, which the real engine made from slides once (`scripts/make_demo.py`) | Speed: nothing in the demo is a measurement |

The stand-in stops with an error if the request reaches it without a transcript. It keeps its data in `.data/demo/`, apart from
your own library.

**To show the real thing**, use the Mac app with your own sign-in, and a short public video that has captions. Run it once
beforehand. This uses your AI allowance, so say so if someone asks why the demo exists.

## In a browser (optional)

- `node scripts/screenshots.mjs` drives the demo in Chrome, retakes the README pictures and fails on any page error.
- `node tests/ui-smoke.mjs` clicks through more of the app. It needs Playwright, which is not part of this project.

## By hand, before a release

These need a person, a Mac window, an account or a second computer.

| Check | Last known result |
|---|---|
| Open the built app on a copy of a real library | Done December 25, 2026 |
| Stop a real Claude run by quitting, then resume it | Done December 24, 2026, with a 19-second video |
| Ask Claude and Codex one real question | Done December 24, 2026, with a 19-second video |
| Install on a completely new Mac, including the first WhisperX download | **Never done** |
| Update from one published build to the next inside the app | Used by the owner, but not written up as a test |
| macOS 13 | **Never done** |
| Full installation on Windows | **Never done** |
| Judge whether notes from a long video are correct | **Never done** |

To try a build without touching your library, copy the data folder and start the app with `YT_WATCHER_DATA` set to the copy.
Quit the installed app first.
