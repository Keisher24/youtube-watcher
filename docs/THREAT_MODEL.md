# Threat model

This describes what YT Watcher protects, what it does not trust, and the test behind each protection. It covers the
source in this repository. It is a review by the project's own contributors, not an outside audit.

## Assets

| Asset | Where it lives |
|---|---|
| Claude Code and Codex sign-ins | The provider CLIs' own stores. The app never reads them. |
| Assistant skills, which steer what an assistant does later | `~/.claude/skills`, `~/.codex/skills` |
| Obsidian notes | The vault chosen in Settings |
| History, transcripts, frames and settings | The app's data folder |
| The installed app | Replaced only by signed updates |

## Trust boundaries

1. **Video to app.** Titles, captions, speech and on-screen text are written by strangers.
2. **App to AI provider.** The transcript and sampled frames leave this Mac for the provider the user chose. The model's
   answer comes back untrusted, because a video can try to steer it (prompt injection).
3. **Page to backend.** The interface calls the API through the native bridge, or loopback HTTP in browser mode.
4. **App to disk.** Notes, exports and skills are written outside the data folder, but only when the user asks.
5. **Release to installed app.** Updates arrive over the network.

Out of scope: an attacker who already runs code as the same macOS user. They can edit the skills folder, the vault and
the app's data directly.

## Threats and mitigations

| Threat | Mitigation | Proved by |
|---|---|---|
| A video plants instructions in a generated skill | Nothing installs without a preview of the full text, and the approved SHA-256 must match (`src/skill-install.mjs`, dialog in `web/app.js`) | `tests/skill-install.test.mjs`: "install needs the hash…", "the API installs a skill only after a preview…" |
| Hidden or risky text goes unnoticed in the preview | Hints for shell commands, links, credentials, extra options and auto-run commands; invisible characters are shown as `U+XXXX` | "review hints…", "the preview marks exactly…" |
| A skill install writes outside the skills folder | Strict names, no symlinks below the skills root, exclusive no-follow temporary file with a random name, atomic rename | "unsafe names…", "symlinked skill folders…", "a planted temporary file…" |
| An install destroys an existing skill | Separate confirmation, backup beside the new file, cleanup on failure | "replacing needs confirmation…", "a failed write…" |
| A website calls the local API, including by DNS rebinding | Loopback listener, exact host and origin checks, random 256-bit token, JSON-only bodies (`src/server.mjs`) | `tests/security.test.mjs`: "every API method needs…" |
| A path trick reads other files | Fixed static file list; frames are resolved and must be inside the run's evidence folder | "static files come from…", "the frame route serves only…"; `tests/synthesis.test.mjs`: "rejects evidence paths…" |
| A title or caption imitates a frame entry to pick a file or stop the analysis | Frames come from a checked manifest, or for older runs only from the report's Frames section (`src/evidence.mjs`). Titles are written on one line without backticks | `tests/evidence.test.mjs`: "frames come from the manifest…", "a title cannot add lines…" |
| Video text pretends to end the evidence and give instructions | Video text sits between markers with a random code for each request, and the AI has no tools (`src/ask.mjs`) | `tests/ask.test.mjs`: "the prompt says what is missing…" |
| An answer cites a time or image that does not exist | Times without nearby evidence are listed, and only frames that were sent can be shown | "cited times are checked…", "an image number means…" |
| Saved evidence is changed or damaged before it is reused | Frames must match their recorded SHA-256, and the video its size and sampled hash. Otherwise that part is made again (`vendor/watch/evidence.py`) | "damaged, missing or foreign…" |
| Cleanup deletes something it should not | Only recognised media files inside the app's own evidence folders, chosen by the person. Links are not followed, and unused folders stay while any saved run is damaged (`src/disk.mjs`) | `tests/disk.test.mjs`: "links to other places…", "unused files are removed only…", "the old history file stays…" |
| A diagnostics report reveals what someone watches | Built from settings, counts and errors. Titles, links, goals, questions and paths are also removed from errors, and the person reads it before saving (`src/diagnostics.mjs`) | "the diagnostics report has no titles…" |
| A malformed native message reaches something else | The bridge accepts only `/api/` routes; the Mac shell accepts only its own main frame (`src/bridge.mjs`, `native/Watcher.swift`) | "the native bridge rejects…", "the Mac shell opens only…" (source check) |
| Model output runs as HTML or script | `web/app.js` escapes text before formatting, links only `http(s)`, and never loads remote images from notes | "hostile Markdown cannot create…" (fixed payloads and 20,000 generated inputs) |
| A link opens a dangerous scheme | Only `http`, `https` and `obsidian://open` leave the Mac app | "the Mac shell opens only…" (source check) |
| A video makes the provider CLI act on this Mac | Tools, MCP, hooks, plugins, user configuration and web search are off, in an empty working folder with a minimal environment (`src/provider-security.mjs`, `src/synthesize.mjs`) | "provider restrictions stay complete", "provider subprocesses receive only…"; `tests/providers.test.mjs`, `tests/synthesis.test.mjs` |
| A credential shows up in an error or log | `redact` in `src/runtime.mjs`; `redactForDiagnostics` also hides account names in paths | "redaction covers…", "redaction keeps…", "diagnostics redaction…" |
| A forged or older update is installed | Signed feed and archive checked before extraction, pinned key, increasing build numbers | `tests/updates.test.mjs` |

## Residual risks

- **An approved skill is trusted.** The hints are text matches. They miss things and do not judge whether advice is
  safe. The user's reading is the control.
- **Race with another local program.** Node has no directory-relative file calls, so a program running as the same user
  could swap a folder between the check and the write. That program could already edit the skills folder.
- **The Mac app's page has no Content-Security-Policy.** Browser mode sends one. The native page is served without
  response headers, so escaping is its only barrier against script injection.
- **Notes and exports keep the model's Markdown as written.** Obsidian and other readers may load remote images or HTML
  that this app would not.
- **Prompt injection can still change an answer.** The provider restrictions limit what it can do, not what it can say.
- **Redaction works on known shapes.** An unfamiliar credential format can pass through.
- **Provider flags depend on the installed CLI version.** The tests check the arguments that are sent, not how each CLI
  release enforces them.
