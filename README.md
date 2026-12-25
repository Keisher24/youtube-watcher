# YT Watcher

A native Mac workspace that turns YouTube videos into summaries, beginner lessons, podcast notes, trading frameworks, and practical playbooks. Mix output styles, combine four editable prompts, and keep your results in a personal library.

**Using this on your own Mac? Start with [INSTALL.md](INSTALL.md).** Each person installs local video tools and signs in to their own provider. You do not need the repository owner's watch skill, API keys, or account.

## Install and open

1. Download `YTWatcher-macOS.zip` from [Releases](https://github.com/Keisher24/yt-watcher/releases/latest) after the owner configures release signing and publishes the first updater-enabled build. Until then, use the Apple Silicon artifact from a successful [GitHub Actions run](https://github.com/Keisher24/yt-watcher/actions).
2. Unzip it and run the included `Setup-YT-Watcher.command`. It asks before downloading dependencies and the WhisperX model. Install Homebrew first if needed.
3. Install and sign in to the official Codex CLI, Claude Code CLI, or both. Refresh checks in Settings.
4. Open `YT Watcher.app`, check **Settings → Local video processing**, and select your provider.
5. Paste a video link, choose outputs and prompts, and click **Create workspace**. The answer appears inside YT Watcher.

The full guide covers setup requirements, provider login, Intel vs Apple Silicon, source builds, downloads, and troubleshooting: **[Installation guide](INSTALL.md)**.

## Your provider, your account

| Analysis choice | Connection | Result |
| --- | --- | --- |
| Codex | Official CLI with your own ChatGPT sign-in | Answer inside YT Watcher |
| Claude Code | Your installed, unmodified official Claude Code CLI and its official authentication | Answer inside YT Watcher |
| Evidence only | No model connection | Transcript/report and applied prompts for use with another LLM |

Choose a provider for each video and optionally enter a model name available to that provider/account. Leave the model blank for its default. Provider installation detection does not prove authentication, account eligibility, model access, or available usage.

YT Watcher does not implement its own Claude Pro or ChatGPT login and does not collect subscription tokens. The official CLI handles authentication and provider billing. This app does not intermediate paid usage on friends' behalf.

Choose Codex or Claude Code before generating. From a saved result, regenerate with either provider using the same transcript and frames. Both sign-ins stay connected, and each answer remains in your library.

## Local video processing

Native captions are tried first. When captions are missing, **WhisperX runs locally**. Local runs explicitly select the WhisperX backend and never automatically switch to cloud transcription or Gemini. The bundled installer provisions a separate managed Python 3.12 environment and warms the local model caches.

On first launch, the setup screen checks FFmpeg, FFprobe, yt-dlp, and WhisperX readiness. Missing local prerequisites block local runs until setup succeeds. Installation starts only after the person confirms the package/model download. Progress, failures, and cancellation are visible in Settings.

Allow about 1.5 GB of initial downloads, at least 3 GB free disk, and 8 GB RAM. Long videos require more resources. Node.js 22+, Python 3.10+, FFmpeg/FFprobe, yt-dlp, uv, and Deno are covered by the Mac setup helper.

**Transcription stays local.** The selected provider receives the transcript and sampled frames and uses your own account.

## Features

- Summary, Teach me, Podcast notes, Trading analysis, and Build a playbook, individually or combined.
- Four editable reusable prompts, any combination, plus custom instructions.
- Optional model selection and focus start/end times.
- Repeat runs of the same YouTube video reuse the saved download, transcript and frames when the settings still match.
- Ask About This Video: follow-up questions answered from the saved transcript and frames, with cited times. Each question uses your chosen AI once.
- Persistent run queue, cancellation, personal history, search, and saved prompt snapshots.
- Generated output, source frames, raw evidence, copy, Markdown export, and setup reuse.
- Native Mac window, clipboard, menus, and Save dialog; no localhost server is needed by the Mac app.

Podcast notes are written notes, not generated audio. Trading output is an analysis of source claims, not live market data or personalized advice.

## Platform support

| Platform | Current experience |
| --- | --- |
| Apple Silicon Mac | Native app built and UI-checked on the development Mac. Clean-machine installation still requires validation. |
| Intel Mac | Unsupported in this release. WhisperX 3.8.6 requires PyTorch 2.8, which has no Intel macOS wheel. Setup/build reject Intel before installation. |
| Windows | Experimental browser mode and setup helper. No native Windows executable is included. |

See [INSTALL.md](INSTALL.md) for exact support limits. The native Mac builds are ad hoc signed, not Apple-notarized public releases.

## Development

Application code has no npm runtime dependencies. The Node/Python application uses their standard libraries; video tools, WhisperX, the provider CLI, and the Mac compiler are separate prerequisites.

```sh
npm run doctor         # Check local video dependencies without downloads
npm run setup:local    # Explicitly install local tools/WhisperX
npm test
npm run build:mac
npm run package:mac
```

Mac source builds require Apple's Command Line Tools. The packaged Mac ZIP contains the app, a first-time setup helper, and installation instructions.

Optional browser mode:

```sh
npm start
```

Open the printed loopback URL, which contains a per-launch access token. Keep the token private. The native app uses a private stdin/stdout bridge instead of an HTTP listener.

## Data and configuration

The native Mac app stores runs and prompts under `~/Library/Application Support/YT Watcher/`. Browser mode defaults to `.data/` in the project. Each computer owns its own history. Runtime data, credentials, logs, generated media, and builds are ignored by Git.

The bundled video installer uses the existing watch config location `~/.config/watch/.env` and its managed cache. Installation explicitly selects the local/WhisperX configuration while preserving existing keys. Normal runs force the local WhisperX fallback without editing provider credentials. The app never copies the owner's configuration to another computer.

Executable overrides: `YT_WATCHER_NODE` (native Mac host), `YT_WATCHER_PYTHON`, `YT_WATCHER_CODEX`, and `YT_WATCHER_CLAUDE`. Use absolute executable paths. `YT_WATCHER_DATA` selects another data directory. Provider discovery checks normal PATH, Homebrew paths, and each user's `.local/bin`.

## Architecture and checks

- `native/Watcher.swift`: native Mac host, menus, setup entry, clipboard, and private bridge.
- `web/`: responsive UI and explicit first-time setup.
- `src/server.mjs`: shared API, setup lifecycle, queue, persistence, validation, and exports.
- `src/runner.py`, `src/local_setup.py`: structured local video adapter and opt-in WhisperX setup.
- `src/synthesize.mjs`: provider registry, Codex/Claude Code adapters, vision inputs, model selection, and evidence grounding.
- `src/runtime.mjs`: executable discovery, bounded subprocess execution, cancellation, and credential redaction.
- `vendor/watch/`: bundled video-processing snapshot, v0.3.2, with license notice.
- `tests/`: source validation, persistence, queue, explicit installation consent, readiness gating, setup cancellation/retry, provider arguments, frame attachments, and error handling.

Automated tests cover provider restrictions, error handling, regeneration, and shared evidence cleanup. See the PR checks for build and signing results.

Provider adapters are tested with controlled subprocess substitutes, not fabricated live model results. A complete fresh-computer install, actual Claude generation, live YouTube-to-provider generation and Windows operation still need end-to-end validation. Failed analysis preserves the extraction report and frames.

GitHub Actions runs tests on Linux, Windows, and Apple Silicon macOS. It resolves the Apple Silicon WhisperX dependency stack and packages only the Apple Silicon Mac app. These checks do not install a full WhisperX model or sign in to any provider, and should not be presented as proving a clean installation or live generation. Check the Actions page for the current hosted results.

## Contributions

Fork the repository and propose changes through a pull request. @Keisher24 owns all code and configuration and controls acceptance into `main`. See [CONTRIBUTING.md](CONTRIBUTING.md). Never include account credentials, watch settings, transcripts, downloaded personal media, or runtime data in a contribution.

## Review fixes and verification

This release targets Apple Silicon only. CI resolves the real WhisperX dependency stack before building the native artifact; it does not download model weights or validate a fresh installation.

Cancellation and timeouts use a graceful stop, then force termination of the process group. Runs remain stopping until the child closes, before the next queued run starts or its analysis directory is removed. Real subprocess regression tests cover children that ignore termination and, on Unix, a stubborn descendant.

Codex and Claude are launched with restricted tool settings and a minimal environment. See INSTALL.md for security controls and sign-in requirements.

Before distributing a release, manually validate installation from the downloaded ZIP on a fresh Apple Silicon Mac, captionless-video transcription, authenticated Claude text/image input, expired login, cancellation, and Gatekeeper handling. Local tests and CI builds are not evidence that these manual checks passed. Builds remain ad hoc signed and unnotarized.

## In-app updates

Updater-enabled builds check daily for signed releases. Choose **YT Watcher → Check for Updates…**, review the release notes, then choose Install. The app downloads the replacement itself; user history, prompts, local dependencies, and provider sign-in stay separate. Automatic installation is disabled, and background checks can be toggled in the app menu.

Install this updater-enabled version manually once. Earlier builds cannot acquire an updater just because source code was merged. For the owner, merging reviewed code into `main` starts the signed release workflow after the one-time signing-secret setup. See [RELEASING.md](RELEASING.md). No unsigned release is published when the signing secret is absent.
