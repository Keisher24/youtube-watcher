# Agent rules for YT Watcher

These rules are for every coding agent in this repo: Claude, Orca agents, Codex, Gemini and any other.
`CLAUDE.md` loads this file, so there is one set of rules. `CONTRIBUTING.md` and `RELEASING.md` still apply.

## Git workflow (always)

1. **Never commit to `main`.** Not even a one-line fix.
2. **Before starting any task**, get the latest `main` and make a new branch named after the task:
   ```sh
   git checkout main && git pull origin main
   git checkout -b claude/<task>   # Claude
   git checkout -b orca/<task>     # Orca agents
   ```
   Use a short kebab-case task name, for example `claude/queue-retry` or `orca/library-search`.
3. **Stay inside your task's area** of the app (see the map below). Other agents may be working in parallel.
   If you have to touch a shared file (`package.json`, `RELEASE_NOTES.md`, `src/server.mjs`, `scripts/build-mac.sh`),
   keep the change small and say so in the pull request.
4. **When the work is done**, run `npm test`, push the branch and open a pull request for Enray to review:
   ```sh
   git push -u origin <your-branch>
   ```
   Fill in the PR template: what changed and how you checked it. **Merge only after Enray approves.**

## Building and testing the app

- **Never install into `/Applications`**, never replace or quit the installed YT Watcher, and never run the
  release workflow or publish a release. The installed app updates itself from signed releases after a merge.
- Build a test copy with `npm run build:mac`. It stays in your checkout at `build/YT Watcher.app`.
  Put that path in the PR so Enray can open it to test.
- The test copy uses the same bundle ID and data folder (`~/Library/Application Support/YT Watcher`) as the
  installed app, so say in the PR that Enray should quit the installed YT Watcher before opening it.
- Don't bump the version in `package.json` or edit `RELEASE_NOTES.md` unless Enray asks.

## Never commit

- Downloaded videos, transcripts, frames, generated outputs or history (`.data/`, `output/`).
- Secrets: `.env`, API keys, tokens, provider logins, watch configuration files.
- The update signing key (`.runtime/update-signing/`) or anything else in `.runtime/`.
- Build outputs (`build/`, `dist/`, `node_modules/`).

`.gitignore` covers most of these. Check `git status` before every commit anyway.

## Project overview

YT Watcher is a native Mac app that turns YouTube videos into summaries, lessons, podcast notes, trading
frameworks and playbooks, using the person's own Codex or Claude Code CLI. Transcription (captions, else WhisperX)
runs locally. See `README.md` for features and `INSTALL.md` for setup.

| Area | Path | What it is |
|---|---|---|
| Mac shell | `native/` | Swift app (`Watcher.swift`): window, WebKit view, menus, Sparkle updates (`UpdateKeys.swift`), icon. |
| Backend | `src/` | Node server and provider bridge (`server.mjs`, `runtime.mjs`, `synthesize.mjs`, `provider-security.mjs`), Python runner and local setup. |
| UI | `web/` | The app's interface (`index.html`, `app.js`, `style.css`). |
| Video pipeline | `vendor/watch/` | Vendored transcription and frame extraction (WhisperX, yt-dlp). |
| Scripts | `scripts/` | Build, package, setup and release helpers. |
| Tests | `tests/` | `node --test` suites. Add or update tests with your change. |
| Updates and CI | `updates/`, `.github/` | Update feed config and workflows. Owner-only: don't change without Enray asking. |

Common commands: `npm test`, `npm start` (browser mode), `npm run build:mac` (Apple Silicon only).
