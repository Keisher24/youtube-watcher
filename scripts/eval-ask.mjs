// Does "Ask About This Video" send the part of a long transcript that answers the question?
// No AI and no network: it checks only which evidence is selected. `node scripts/eval-ask.mjs` prints the
// table in docs/AI_EVALUATION.md. The transcript is written here, so it contains nobody's real video.
import {fileURLToPath} from 'node:url';
import {selectEvidence, TEXT_BUDGET} from '../src/ask.mjs';

const TOPICS = ['pricing', 'client calls', 'hiring editors', 'camera settings', 'lighting', 'audio levels', 'thumbnails', 'hooks', 'retention',
  'posting schedule', 'contracts', 'invoices', 'storyboards', 'color grading', 'captions', 'sponsors', 'analytics', 'cold email', 'onboarding', 'travel'];
const LINES = [
  t => `So let us keep going with ${t}, because people ask me about ${t} every single week.`,
  t => `The mistake I see with ${t} is that beginners copy someone else without knowing why it worked.`,
  t => `When I started I had no system for ${t} at all, and it cost me a lot of time.`,
  t => `Write down what you do for ${t} today, then change one thing and look at the result next month.`,
  t => `My team and I review ${t} on Mondays, and most of the time the answer is to keep it simple.`,
  t => `If a client asks about ${t}, answer the question first and explain your process afterwards.`
];
// [position in the video, what is said there, question, does the question share a word with the answer?]
export const FACTS = [
  [.03, 'I charge a deposit of forty percent before any filming day.', 'How much deposit does the creator charge?', true],
  [.11, 'For interviews I leave the shutter at one fiftieth and never touch it.', 'What shutter speed is used for interviews?', true],
  [.19, 'We fired our first editor after he missed nine deadlines in a row.', 'Why was the first editor fired?', true],
  [.27, 'The key light goes at forty five degrees, slightly above the eyes.', 'Where should the key light be placed?', true],
  [.36, 'Dialogue should peak around minus six decibels.', 'What level should dialogue peak at?', true],
  [.44, 'Our best thumbnail was a plain yellow background with a single spoon.', 'What did the best thumbnail look like?', true],
  [.52, 'I stopped working with the airline because they paid us four months late.', 'What happened with the airline?', true],
  [.61, 'The contract says two revision rounds, and after that it is ninety dollars an hour.', 'How many revision rounds are in the contract?', true],
  [.70, 'We doubled replies by sending the first email on Tuesday mornings.', 'When should the first cold email be sent?', true],
  [.79, 'The storyboard for the bakery film was drawn on napkins.', 'What was the bakery storyboard drawn on?', true],
  [.88, 'I keep three months of rent in a separate account in case work dries up.', 'How big is the emergency savings buffer?', false],
  [.96, 'Honestly, I almost quit in the second year because I was burned out.', 'Did the speaker ever consider giving up?', false]
];

export function fixture(hours) {
  const count = Math.round(hours * 3600 / 5), at = new Map(FACTS.map(fact => [Math.round(fact[0] * (count - 1)), fact[1]]));
  // Topics change every four minutes or so and come back later, so topic words alone do not find an answer.
  return Array.from({length: count}, (_, i) => ({start: i * 5, end: i * 5 + 5,
    text: at.get(i) || LINES[(i * 7 + Math.floor(i / 48)) % LINES.length](TOPICS[Math.floor(i / 48) % TOPICS.length])}));
}
const size = speech => speech.reduce((sum, s) => sum + s.text.length, 0);
const has = (segments, fact) => segments.some(s => s.text === fact);
function even(speech) {
  const keep = TEXT_BUDGET / size(speech);
  return keep >= 1 ? speech : speech.filter((_, i) => Math.floor(i * keep) !== Math.floor((i - 1) * keep));
}
function firstPart(speech) { let used = 0; return speech.filter(s => (used += s.text.length) <= TEXT_BUDGET); }

export function evaluate(hours) {
  const speech = fixture(hours), result = {hours, characters: size(speech), sent: 0, first: 0, even: 0, chosen: 0, shared: 0, reworded: 0, thirds: true, missed: []};
  const start = firstPart(speech), spaced = even(speech);
  for (const [, fact, question, sharesWord] of FACTS) {
    const {parts} = selectEvidence({speech, frames: [], question}), segments = parts.flatMap(part => part.segments);
    result.sent = Math.max(result.sent, size(segments));
    if (has(start, fact)) result.first++;
    if (has(spaced, fact)) result.even++;
    if (has(segments, fact)) { result.chosen++; result[sharesWord ? 'shared' : 'reworded']++; } else result.missed.push(question);
    const end = speech.at(-1).end;
    result.thirds &&= [0, 1, 2].every(n => parts.some(p => p.start >= end * n / 3 && p.start < end * (n + 1) / 3));
  }
  return result;
}
export function table(hours = [1, 4, 20]) {
  const all = FACTS.length, shared = FACTS.filter(f => f[3]).length;
  return ['| Video length | Transcript | Most sent for one question | Sending only the start | Evenly spaced lines | Ask | Ask, question shares a word | Ask, question is reworded |', '|---|---|---|---|---|---|---|---|',
    ...hours.map(evaluate).map(r => `| ${r.hours} h | ${Math.round(r.characters / 1000)}k characters | ${Math.round(r.sent / 1000)}k | ${r.first} of ${all} | ${r.even} of ${all} | ${r.chosen} of ${all} | ${r.shared} of ${shared} | ${r.reworded} of ${all - shared} |`)].join('\n');
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(table());
  for (const hours of [4, 20]) console.log(`\nMissed at ${hours} h: ${evaluate(hours).missed.join(' ') || 'none'}`);
}
