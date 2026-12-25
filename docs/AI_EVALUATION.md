# AI evaluation

What has been checked about the AI step, how, and what has not.

## Does "Ask About This Video" send the right evidence?

A long transcript does not fit in one question, so the app selects parts of it on this Mac before calling the AI. An
answer cannot be right if the passage it needs was never sent, so this measures only that step. **No AI was used.**

`scripts/eval-ask.mjs` writes a transcript about running a video business, hides 12 facts in it, and asks one question
about each. The same subjects return throughout the video, so a matching topic word alone is not enough. The columns show
how many of the 12 facts reached the request.

| Video length | Transcript | Most sent for one question | Sending only the start | Evenly spaced lines | Ask | Ask, question shares a word | Ask, question is reworded |
|---|---|---|---|---|---|---|---|
| 1 h | 69k characters | 69k | 12 of 12 | 12 of 12 | 12 of 12 | 10 of 10 | 2 of 2 |
| 4 h | 275k characters | 113k | 5 of 12 | 4 of 12 | 10 of 12 | 10 of 10 | 0 of 2 |
| 20 h | 1375k characters | 116k | 1 of 12 | 1 of 12 | 10 of 12 | 10 of 10 | 0 of 2 |

"Sending only the start" and "evenly spaced lines" are simple alternatives with the same size limit of 120,000 characters.

**What this shows:** searching finds nearly every fact when the question uses at least one word from the video. **It does
not understand meaning.** "Did the speaker ever consider giving up?" misses "I almost quit in the second year". For broad
questions the app also sends evenly spaced parts and the notes the AI already wrote about the whole video. The prompt tells
the AI to say when the evidence does not contain the answer.

The questions and transcript were written for this test, and the size limit was raised from 60,000 to 120,000 characters
after seeing its first results. Treat it as a check against mistakes, not as proof of how it does on real videos.

## Checks on answers

| Check | How | What it cannot tell |
|---|---|---|
| Cited times | Each `[12:34]` must be within 10 seconds of saved speech or a saved frame. Others are listed above the answer | Whether the claim beside it is true |
| Image numbers | Only frames that were sent can appear in an answer or note | Whether the picture supports the text |
| Instructions hidden in a video | Video text is marked as untrusted, inside markers with a random code. The AI has no tools | Whether its wording was influenced |

These are covered by `tests/ask.test.mjs` with a stand-in for the AI.

## Not measured

- Whether answers are correct, complete or better than before. That needs real AI requests and a person to judge them.
- Differences between Codex and Claude, or between models.
