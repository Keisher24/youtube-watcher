# ADR 1: One folder per run, committed by an atomic rename

Status: proposed, December 2026

## Problem

Version 1.3 kept every run, with its full transcript report and AI output, in one `runs.json`. Each status change
rewrote the whole file. These failures were reproduced on `main` at `0bc0c06`:

| Situation | What happened |
|---|---|
| `runs.json` is cut short or damaged | The app showed an empty library, and the next save overwrote the file. History was lost. |
| A write fails while a run is finishing | An unhandled error left the queue blocked, and closing the app hung. |
| A write fails while a run is created | The person saw an error, but the run stayed in the queue and ran anyway. |
| The app quits during a run | The run was recorded as "Cancelled by you". |
| Two copies use the same data folder | Both were allowed, and the last one to save won. |

## Options

Median time to save one status change, with about 370 KB of synthetic text per run (`node scripts/bench-storage.mjs`,
Apple M5, Node 26.13, macOS 26.6, 7 repeats, other work running on the Mac, so treat these as approximate):

| Store | 20 runs | 200 runs | 1,000 runs | Open 1,000 runs |
|---|---|---|---|---|
| One JSON file (v1.3, no fsync) | 5 ms | 49 ms | 254 ms | 272 ms |
| One JSON file with fsync | 9 ms | 54 ms | 260 ms | 281 ms |
| **Folder per run (chosen)** | 8 ms | 8 ms | 8 ms | 37 ms |
| SQLite (WAL, full sync) | 3 ms | 3 ms | 3 ms | 8 ms |

SQLite is the fastest. It was not chosen because `node:sqlite` needs a flag on early Node 22 releases, which this
project supports, and the app has no npm dependencies to fall back on. A few milliseconds do not matter next to steps that take
minutes. Folders also keep one damaged file from affecting other runs, and people can open them without tools.
Reconsider SQLite if the app needs full-text search or queries across runs, or drops support for those Node versions.

At today's size of about 20 runs this change is **not** a speed-up. The reason for it is safety. The speed benefit
appears as history grows.

## Decision

```
store.json                    schema version, and which old runs were imported
settings.json                 preferences
runs/<id>/run.json            small record; replacing it is the commit point
runs/<id>/report.<hash>.md    evidence text
runs/<id>/content.<hash>.md   AI output
owner.lock                    the process using this folder
```

- **Write order.** Large text goes into a file named by its SHA-256 first, then `run.json` is replaced by an atomic
  rename. Files are fsynced. A crash at any point leaves either the old record or the new one.
- **Previous version.** Each JSON file keeps one `.bak`. A damaged record falls back to it and the person is told.
- **Damage is never "empty".** Only a missing file means no data. Damaged runs are hidden, reported and left in place.
- **One owner.** A lock holds the process ID and its start time, so a crash or a reused ID does not block the next start.
- **Newer data is refused**, so an older app cannot damage it.

## Importing old history

The first start copies each run from `runs.json` and reads it back to verify it. **`runs.json` is never changed, and
the app never deletes it by itself.** It is the way back to an older version, which would otherwise see an empty library. If an older version adds
runs later, the next start imports only the new ones. Runs deleted in the new version do not return.

Check a folder without changing it: `node src/storage.mjs --check "<data folder>"`.

## Consequences

- History takes about twice the space until `runs.json` is removed.
- **Deleting an imported run does not remove its text from the old `runs.json`.** The person can remove that file under
  Settings, Storage. This is refused while any run in it is unreadable, not imported, or damaged in the new format. After
  that, build 108 and older show an empty library.
- Changes an older version makes to a run that was already imported are not picked up.
- Two starts taking over the same crashed lock at the same moment as a third could, in theory, both succeed.
