# Security policy

## Supported version

Only the latest release of YT Watcher gets security fixes. Choose **YT Watcher > Check for Updates…** before reporting.

## Report a vulnerability

Please report it privately, not in a public issue:

1. Open the repository's **Security** tab on GitHub.
2. Choose **Advisories**, then **Report a vulnerability**.

Say which version you used, the steps to reproduce it, and what an attacker could do. Use made-up data: leave out real
credentials, transcripts and personal notes. If the private form is unavailable, open an issue that asks for a private
contact and gives no details.

This is a personal project, so there is no guaranteed response time and no bug bounty.

## Scope

In scope:

- The Mac app, the local backend, the interface, and the setup and release scripts in this repository.
- A video, or an AI answer about it, that makes the app run code, read or write files it should not, or install a skill
  without approval.
- Ways around the local API token, the native bridge, the AI provider restrictions or update signing.

Out of scope:

- Problems in Codex, Claude Code, Obsidian, yt-dlp, FFmpeg or WhisperX themselves. Report those to their projects.
- Attacks that need code already running as your macOS user.
- An AI answer that is wrong but does nothing unsafe.

[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) lists the current protections and known limits.
