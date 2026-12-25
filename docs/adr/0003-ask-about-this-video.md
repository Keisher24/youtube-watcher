# ADR 3: Questions about a saved video, answered from selected evidence

Status: proposed, December 2026

## Problem

After an analysis, the only way to ask something else was to run the whole analysis again. That sends the full transcript
and up to 100 frames each time. In one real library, transcripts reach 980,000 characters.

## Decision

**A question is stored like a run**, with its own ID, status, provider, model and answer, and a link to its video. Saving,
cancelling, trying again and recovering after a crash therefore work as they already did for runs. Questions are shown on
the video's page, not in the library, and are deleted with the video.

**Questions have their own queue.** One video is still processed at a time, because that is heavy work for the Mac. A
question is mostly waiting for the AI, so it does not wait behind a long video, only behind another question.

**The app chooses the evidence, on this Mac, before the AI is called** (`src/ask.mjs`):

| Part | Limit | Choice |
|---|---|---|
| Transcript | 120,000 characters | Everything if it fits. Otherwise up to three quarters goes to the parts that best match the question and their neighbours, and the rest to evenly spaced parts |
| Frames | 16, or 40 without speech | Near a time named in the question, near the best matches, then evenly spaced |
| Notes | 12,000 characters | The AI's earlier notes, only when the transcript did not fit |
| Earlier questions | 4, or 6,000 characters | The most recent ones |

Each question makes exactly one AI request.

**Frame numbers never change.** "Image 7" is the seventh saved frame even when only some are sent, so the AI, the app and
saved notes agree. Only frames that were sent can appear in an answer. Full analyses use the same rule: if the frames are
too large for one request, fewer are sent, evenly spaced, instead of failing.

**Cited times are checked** against saved speech and frames, for full analyses too. Times with nothing nearby are listed.

## Considered and not chosen

- **Search by meaning (embeddings).** It would find reworded questions that word search misses, but needs a model
  download of its own. The [evaluation](../AI_EVALUATION.md) shows what is missed today.
- **Asking the AI to pick the parts first.** It doubles the requests for every question.
- **Sending everything every time.** It is slower and uses far more of the person's AI allowance.

## Limits

- Word search misses an answer that shares no word with the question. Asking with a word from the video, or a time such as
  12:30, helps.
- The limits are this app's choices, not limits published by a provider. A full analysis still sends the whole transcript,
  so a very long video can exceed what a model accepts.
- Builds from before this change would list questions as separate videos if opened on the same data.
