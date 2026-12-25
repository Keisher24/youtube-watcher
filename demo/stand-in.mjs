// Takes the place of the Codex or Claude Code program in `npm run demo`. The app starts it as a real program, with the
// same input and the same restrictions, and reads its reply the same way. It uses no AI and no network.
import fs from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {terms} from '../src/ask.mjs';
import {LABEL, NOTES} from './answers.mjs';

const [provider, ...args] = process.argv.slice(2);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks).toString();
const prompt = provider === 'claude' ? JSON.parse(input).message.content[0].text : input;

const lines = [...prompt.matchAll(/^\[(\d+:\d\d)\] (.+)$/gm)].map(([, time, text]) => ({time, text}));
const seconds = time => time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);

// Answers with the transcript lines that share the most words with the question. Rare words count more.
function answer(question) {
  const words = [...new Set(terms(question))], found = lines.map(line => new Set(terms(line.text)));
  const rarity = new Map(words.map(word => [word, 1 / (found.filter(line => line.has(word)).length || Infinity)]));
  const best = lines.map((line, i) => ({...line, score: words.reduce((sum, word) => sum + (found[i].has(word) ? rarity.get(word) : 0), 0)}))
    .filter(line => line.score > 0).sort((a, b) => b.score - a.score).slice(0, 2);
  if (!best.length) return '> **Demo.** No AI was used.\n\nNo line in the sample transcript shares a word with that question. The sample is about backing up files.';
  const images = [...prompt.matchAll(/^Image (\d+): (\d+:\d\d)$/gm)].filter(([, , time]) => seconds(time) <= seconds(best[0].time));
  return `> **Demo.** No AI was used. These are the transcript lines that share the most words with your question.\n\n${
    best.map(line => `- “${line.text}” [${line.time}]`).join('\n')}${images.length ? `\n\n<!--frame:${images.at(-1)[1]}-->` : ''}`;
}
function notes() {
  const modes = prompt.match(/^Mode = (.+)$/m)?.[1].split(' + ') || [];
  return [LABEL, ...modes.map(mode => `## ${mode}\n\n${NOTES[mode] || 'The demo has no notes for this output.'}`)].join('\n\n');
}

process.stderr.write('Demo stand-in: no AI is used.\n');
await wait(Number(process.env.DEMO_DELAY_MS) || 0);
if (process.env.DEMO_FAIL === '1') { console.error('The demo stopped this request on purpose. Choose Try again.'); process.exit(1); }
if (!lines.length) { console.error('The request had no transcript.'); process.exit(1); }
const text = prompt.startsWith('Answer my question') ? answer(prompt.match(/^MY QUESTION\n([\s\S]*?)\n\nHOW TO ANSWER$/m)[1]) : notes();
if (provider === 'codex') await fs.writeFile(args[args.indexOf('-o') + 1], text);
else console.log(JSON.stringify({type: 'result', subtype: 'success', result: text}));
