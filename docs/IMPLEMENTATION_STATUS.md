# Implementation status

What the December 2026 engineering work set out to do, and where each part stands. "Done" means merged with tests.

| Goal | State | Pull request | Evidence |
|---|---|---|---|
| History survives crashes, full disks and damaged files | Done | #14 | [ADR 1](adr/0001-file-storage.md), `tests/storage.test.mjs`, `tests/recovery.test.mjs` |
| Stopped runs continue from the last finished step | Done | #14 | `tests/recovery.test.mjs` |
| Threat model, safer skill installs, credential hiding | Done | #15 | [Threat model](THREAT_MODEL.md), `tests/security.test.mjs` |
| Repeatable speed measurements | Done | #16 | [Benchmarks](BENCHMARKS.md) |
| Reuse transcripts and frames only when settings match | Done | #17 | [ADR 2](adr/0002-evidence-manifest.md), [before and after](BENCHMARKS.md#repeating-a-video-before-and-after) |
| Follow-up questions with checked times | Done | #19 | [ADR 3](adr/0003-ask-about-this-video.md), [AI evaluation](AI_EVALUATION.md) |
| Storage cleanup, source view, diagnostics, less polling | Done | #20 | `tests/disk.test.mjs` |
| Repeated captions removed | Done | #21 | [AI evaluation](AI_EVALUATION.md#how-much-of-a-transcript-is-repeated-text) |
| Demo without an account, and project documents | In review | This change | `tests/demo.test.mjs`, [Testing](TESTING.md) |

## Not done, and why

| Item | Reason |
|---|---|
| Measuring whether notes are correct | Needs real AI requests and a person who knows the video. The most useful next step |
| Running frames and transcription at the same time | Saved about 2 of 28 seconds in the [measurement](BENCHMARKS.md#changes-considered-and-not-made), and makes stopping harder |
| Search by meaning for questions | Needs a model download. Reworded questions about very long videos can miss the right passage |
| Splitting very long videos into several AI requests | A full analysis still sends the whole transcript, so a very long video can exceed what a model accepts |
| A model that runs on this Mac | Not started |
| Notarization by Apple | Needs a paid Apple Developer account |
| Intel Macs | A required part is not published for them |

## Known problems

- The Mac window has no Content-Security-Policy. Browser mode does. See the [threat model](THREAT_MODEL.md#residual-risks).
- Log lines are cleaned of credentials piece by piece, so one split across two pieces could be missed. Final errors are
  cleaned as a whole.
- Copies kept when a skill is replaced are never removed automatically.
- The update feed and release scripts still use the repository's old name. GitHub redirects it, so updates work. **Do not
  create a new repository called `yt-watcher`, because that would break the redirect.**
- The repository has no license file. Until the owner picks one, others have no permission to reuse the code.
