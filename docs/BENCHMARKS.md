# Benchmarks

How long the local part of a run takes, where the time goes, and what reusing saved work changes.

## Repeating a video: before and after

Since [ADR 2](adr/0002-evidence-manifest.md), a repeat run of the same video reuses the saved transcript and frames as well
as the download. Before is commit `203f1d3`, after is `307c0c5`.

<!-- scripts/bench.py --compare benchmarks/results/2026-12-24-m5-reuse-before.json benchmarks/results/2026-12-24-m5-reuse-after.json -->
| Case | Before s | After s | Reused | Frames before / after |
|---|---|---|---|---|
| `captioned-motion-20-one-after-the-other` | 11.94 (11.85-12.05) | 14.14 (14.03-14.48) | nothing | 100 / 100 |
| `captioned-motion-20-warm` | 12.25 (12.14-12.33) | 0.11 (0.11-0.11) | frames, media, transcript | 100 / 100 |
| `captioned-motion-60-warm` | 38.80 (38.34-39.01) | 0.12 (0.12-0.13) | frames, media, transcript | 100 / 100 |
| `uncaptioned-motion-5-warm` | 28.52 (28.21-28.64) | 0.11 (0.11-0.13) | frames, media, transcript | 96 / 96 |
| `uncaptioned-motion-5-warm-focus-1min` | 25.35 (25.34-25.39) | 0.87 (0.79-0.94) | media, transcript | 21 / 21 |
| `captioned-motion-20` | 15.59 (14.03-16.48) | 15.72 (14.76-15.94) | nothing | 100 / 100 |
<!-- end -->

- `warm` repeats an identical run. It took 12 to 39 seconds and now takes about 0.1 seconds.
- `focus-1min` picks a new time range on a video without captions. The transcript is reused and new frames are made, so it
  went from 25 seconds to under 1.
- **First runs did not get faster.** The two `captioned-motion-20` rows are first runs. Measured one after the other, the
  new version looked 2 seconds slower. Alternating old and new showed the old version slowing down equally: this Mac, on
  battery, was slower after several minutes of heavy work. Differences of a few seconds here are noise.
- These times leave out downloading, which was already reused, and the AI step, which always runs again.

The rest of this page is the baseline, measured before that change.

## Main findings

- **With captions, choosing frames is almost all of the local work**: 28 s of 28 s for an hour of slides, and 39 s of
  39 s for an hour of constant motion.
- **Efficient detail is much faster**: 2 s instead of 28 s for slides, and 9 s instead of 39 s for motion. It reads only
  keyframes and keeps at most 50 frames instead of 100, so it can miss moments that Balanced finds.
- **Without captions, WhisperX dominates**: 24 s of 28 s for five minutes of speech. Memory peaks near 3.6 GB, compared
  with about 0.1 GB for frame work.
- **Time grows roughly in line with video length** for frames. Memory barely grows.

## What was measured

Each case ran `src/runner.py`, the same program the app runs, three times. Cells show the median, then the lowest and
highest. The videos are generated on the Mac: drawn slides that change every 15 seconds, or moving patterns with a cut
every 5 seconds, with macOS speech and matching captions. The 20 and 60 minute videos repeat the 5 minute one.

Machine: Apple M5, 10 cores, 24 GB, macOS 26.6, on battery, with other apps open. FFmpeg 9.0.2, Python 3.15.2. WhisperX
3.8.6 used the `small` model on the CPU with `int8`. Raw results are in `benchmarks/results/`.

**Not measured:**

- **Downloading.** A stand-in replaces yt-dlp, so nothing uses the network. In real runs this can be a large share.
- **The AI step.** No provider was called.
- **WhisperX on 20 or 60 minutes.** Do not multiply the 5 minute result: model loading is included in it.
- **Quality.** These are times, not a judgement of which frames or words are better.
- **Real footage and other Macs.** Generated, repeated video is more uniform than real video.

## Runs with captions

<!-- scripts/bench.py --render benchmarks/results/2026-12-24-m5-pipeline.json -->
| Case | Wall s | CPU s | Peak RSS MB | Real-time factor | Frames s | Audio s | WhisperX s | Candidates / after dedup / kept | Report KB |
|---|---|---|---|---|---|---|---|---|---|
| `captioned-static-5` | 2.48 (2.47-2.78) | 5.4 (5.3-5.4) | 107 (106-107) | 0.0083 (0.0082-0.0093) | 2.35 (2.34-2.36) | did not run | did not run | 15 / 15 / 15 | 9.6 (9.6-9.6) |
| `captioned-motion-5` | 3.03 (3.02-3.18) | 12.5 (12.5-12.5) | 116 (116-117) | 0.0101 (0.0101-0.0106) | 2.88 (2.87-2.90) | did not run | did not run | 96 / 96 / 96 | 24.4 (24.4-24.4) |
| `captioned-static-20` | 9.44 (9.38-9.54) | 20.9 (20.9-21.1) | 114 (114-114) | 0.0079 (0.0078-0.0080) | 9.25 (9.24-9.32) | did not run | did not run | 57 / 57 / 57 | 34.8 (34.8-34.8) |
| `captioned-motion-20` | 12.06 (12.00-12.12) | 51.8 (51.6-51.8) | 120 (119-120) | 0.0100 (0.0100-0.0101) | 11.86 (11.82-11.92) | did not run | did not run | 384 / 384 / 100 | 42.6 (42.6-42.6) |
| `captioned-static-60` | 28.43 (28.40-28.55) | 63.9 (63.6-64.0) | 123 (123-123) | 0.0079 (0.0079-0.0079) | 28.25 (28.22-28.28) | did not run | did not run | 169 / 169 / 100 | 88.3 (88.3-88.3) |
| `captioned-motion-60` | 39.33 (37.85-41.15) | 169.6 (161.3-175.4) | 129 (128-129) | 0.0109 (0.0105-0.0114) | 39.17 (37.42-40.97) | did not run | did not run | 1152 / 1152 / 100 | 88.3 (88.3-88.3) |
| `captioned-motion-20-warm` | 13.13 (13.05-14.12) | 55.6 (55.4-59.4) | 120 (120-121) | 0.0109 (0.0109-0.0118) | 13.06 (12.98-14.02) | did not run | did not run | 384 / 384 / 100 | 42.6 (42.6-42.6) |
| `captioned-static-5-focus-1min` | 0.92 (0.91-1.08) | 2.4 (2.4-2.4) | too short to sample | 0.0153 (0.0152-0.0181) | 0.78 (0.76-0.78) | did not run | did not run | 80 / 4 / 4 | 3.2 (3.2-3.2) |
| `captioned-motion-60-focus-5min` | 3.42 (3.40-3.58) | 14.0 (13.8-14.0) | 127 (127-127) | 0.0114 (0.0113-0.0119) | 3.26 (3.24-3.28) | did not run | did not run | 97 / 97 / 97 | 24.7 (24.7-24.7) |
| `captioned-static-60-efficient` | 2.00 (1.99-2.21) | 3.7 (3.7-3.8) | 101 (101-101) | 0.0006 (0.0006-0.0006) | 1.87 (1.86-1.89) | did not run | did not run | 720 / 240 / 50 | 79.0 (79.0-79.0) |
| `captioned-motion-60-efficient` | 9.05 (8.98-9.29) | 11.9 (11.9-12.0) | 115 (115-115) | 0.0025 (0.0025-0.0026) | 8.92 (8.85-8.99) | did not run | did not run | 1139 / 1139 / 50 | 79.0 (79.0-79.0) |
| `captioned-motion-60-transcript` | 0.08 (0.08-0.27) | 0.1 (0.1-0.1) | too short to sample | 0.0000 (0.0000-0.0001) | did not run | did not run | did not run | 0 / 0 / 0 | 69.2 (69.2-69.2) |
| `captioned-short-form-1` | 0.89 (0.89-1.06) | 3.1 (3.1-3.2) | too short to sample | 0.0147 (0.0147-0.0177) | 0.75 (0.75-0.75) | did not run | did not run | 32 / 32 / 32 | 8.2 (8.2-8.2) |
<!-- end -->

The real-time factor is run time divided by the length analysed, so 0.01 means one minute takes 0.6 seconds. The `warm`
case reuses a saved download. It was not faster in this baseline, because downloading was never part of the measurement.

## Run without captions

<!-- scripts/bench.py --render benchmarks/results/2026-12-24-m5-whisperx.json -->
| Case | Wall s | CPU s | Peak RSS MB | Real-time factor | Frames s | Audio s | WhisperX s | Candidates / after dedup / kept | Report KB |
|---|---|---|---|---|---|---|---|---|---|
| `uncaptioned-motion-5` | 28.02 (27.98-30.43) | 107.2 (105.9-107.6) | 3641 (3550-3643) | 0.0934 (0.0933-0.1014) | 3.21 (3.08-3.26) | 0.40 (0.39-0.40) | 24.24 (24.24-26.67) | 96 / 96 / 96 | 23.9 (23.9-23.9) |
<!-- end -->

## Where frame time goes

<!-- scripts/bench_experiments.py --render benchmarks/results/2026-12-24-m5-steps.json -->
| Step | `static-60` s | `motion-60` s |
|---|---|---|
| Decode every frame, no filter, no output | 8.94 (8.85-8.98) | 25.47 (25.26-25.61) |
| Scene pass (decode, scene filter, JPEG output) | 30.15 (30.02-30.27) | 39.67 (39.44-40.38) |
| What if: same scene pass, but scaled to 512 px before the scene filter | 26.14 (25.91-26.35) | 39.16 (39.08-40.44) |
| Dedup of the scene candidates | 0.07 (0.07-0.07) | 0.33 (0.31-0.33) |
| Uniform pass (second decode, used when under 8 scenes) | 8.86 (8.84-8.88) | 25.38 (25.33-26.62) |
| Keyframe engine used by efficient detail (whole call) | 1.89 (1.89-1.91) | 9.07 (9.07-9.69) |
| Scene candidates found | 169 now, 205 scaled first, 169 at the same times | 1152 now, 1152 scaled first, 1152 at the same times |
<!-- end -->

For slides, comparing full-size frames to find scene changes costs more than decoding the video. For motion, decoding is
the larger part.

## Changes considered and not made

| Idea | Result | Decision |
|---|---|---|
| Shrink frames before looking for scene changes | 4 s (13%) faster for slides and about the same for motion. Slides went from 169 candidates to 205 | Not made. It changes which frames are chosen, for a small gain |
| Extract frames while WhisperX runs | 25.9 s instead of 28.0 s | Not made. It saves about 2 s on this video and complicates cancelling and error handling |

<!-- scripts/bench_experiments.py --render benchmarks/results/2026-12-24-m5-overlap.json -->
| Case | Wall s | CPU s | Peak RSS MB | Frames s | Audio s | WhisperX s |
|---|---|---|---|---|---|---|
| `overlapped-motion-5` | 25.93 (25.55-26.12) | 112.6 (112.5-114.0) | 3646 (3642-3648) | 3.45 (3.41-3.46) | 0.49 (0.48-0.49) | 25.35 (25.00-25.54) |
<!-- end -->

The larger opportunity was to avoid repeating this work for the same video. That is the change measured at the top.

## Run it yourself

Needs macOS, FFmpeg and Python. It writes only to `.data/bench/`, which Git ignores.

```sh
python3 scripts/bench.py --list
python3 scripts/bench.py --cases captioned-static-5,captioned-motion-5
python3 scripts/bench.py                                  # every case with captions, about 8 minutes on an M5
python3 scripts/bench.py --whisperx --cases uncaptioned-motion-5
python3 scripts/bench_experiments.py steps
```

Longer WhisperX cases need `--allow-long-transcription`, because they keep the Mac busy for a long time. The tables above
are generated from the raw results, and a test checks that they match.
