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

## How much of a transcript is repeated text?

YouTube's automatic captions scroll, so the caption file holds every line about three times. Earlier versions stored and
sent all three. Now each line is kept once, when it first appears. New words carry their own time in the file and scrolled
lines do not, so speech that really repeats is kept.

Measured on December 25, 2026 on caption files and saved runs from real videos. **No AI was used.** The videos are not in
this repository.

| Video | Words before | Words after |
|---|---|---|
| 20 h | 700,155 | 234,118 |
| 6 h | 239,192 | 79,800 |
| 1.5 h | 60,338 | 20,126 |
| 47 min | 26,282 | 8,908 |
| 13 min | 8,287 | 2,763 |

- **Nothing spoken is lost:** in all five files, every word that has its own time is still there, in the same order.
- **Full analysis:** the text sent for 10 saved runs with automatic captions fell from 6.3 to 2.3 million characters (63%).
- **Ask:** for the longest runs, one question now covers about 40% of the transcript instead of 14%.

Transcripts saved by earlier versions no longer say which words were new. For those, repeats are removed when they are used,
and only if more than half of the text repeats. The saved files stay as they are. This gave the same words as reading the
caption file again in three of the five files, and differed by at most 7 words in the others.

## Notes that were written without the transcript

Before December 24, 2026 the app hid local file paths with a pattern that could match across lines. The transcript sits
between two rows of backticks, so a single slash in what was said (such as "and/or") removed all of it from the request.

- 8 saved runs were affected, all of them long videos analyzed with Codex. For the 7 that recorded sizes, the app sent
  about 13 KB of text although the saved evidence was 573,000 to 1,001,000 characters. Those notes rest on the frames alone.
- The same 7 runs, prepared by the current code, send 211,000 to 366,000 characters with every line of speech.
- The pattern was corrected with the evidence record (pull request 17) and is covered by `tests/evidence.test.mjs`.
- The app now shows a warning on the affected notes, with the advice to rerun them.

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
