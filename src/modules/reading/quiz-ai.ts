import { randomInt } from 'node:crypto';
import { AppError } from '../../common/errors.js';
import { groqChat } from '../../common/groq.js';
import type { QuizQuestion } from '../challenges/entities/challenge.entities.js';

/** Most text sent to the AI for one quiz, in characters. Longer readings are sampled evenly. */
const MAX_CHARS = 24_000;

/** Enough of the pages for the AI to work from: everything if it fits, else evenly spaced slices. */
export function quizSource(pages: string[]) {
  const all = pages.join('\n\n');
  if (all.length <= MAX_CHARS) return all;
  const slices = 8;
  const size = Math.floor(MAX_CHARS / slices);
  const step = Math.floor((all.length - size) / (slices - 1));
  return Array.from({ length: slices }, (_, i) => all.slice(i * step, i * step + size)).join('\n\n[…]\n\n');
}

/**
 * Multiple-choice questions on a day's reading. Answers are reshuffled afterwards because models
 * tend to put the right one first.
 */
export async function writeQuiz(pages: string[], count: number, label: string): Promise<QuizQuestion[]> {
  const text = quizSource(pages);
  if (text.replace(/\s/g, '').length < 300) {
    throw new AppError('no_text', 'These pages have too little text for AI to write questions (a scanned book has none). Write the questions yourself.');
  }
  const raw = await groqChat(
    [
      {
        role: 'system',
        content:
          'You write reading-comprehension quizzes that check someone actually read a passage. ' +
          'Ask about specific facts, ideas, events, names or arguments that appear in the passage, spread across all of it. ' +
          'Never ask anything that can be answered from general knowledge or from the question itself. ' +
          'Write questions the way a teacher would say them: plain, natural wording, no em dashes. ' +
          'Each question has exactly 4 short options; one is correct and the other three are plausible but clearly wrong to someone who read it. ' +
          'Reply with JSON only: {"questions":[{"q":"question","options":["a","b","c","d"],"answer":0}]} where answer is the index of the correct option.',
      },
      { role: 'user', content: `Write ${count} questions on this reading (${label}).\n\n<passage>\n${text}\n</passage>` },
    ],
    // A host is waiting on this, so it queues longer for the shared Groq budget than the assistant does.
    { json: true, maxTokens: 300 * count, temperature: 0.4, timeoutMs: 60_000, waitMs: 45_000 },
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError('ai_unavailable', 'The AI didn’t write the quiz properly. Please try again.', 503);
  }
  const list = (parsed as { questions?: unknown })?.questions;
  const out: QuizQuestion[] = [];
  for (const item of Array.isArray(list) ? list : []) {
    const r = item as { q?: unknown; options?: unknown; answer?: unknown };
    if (typeof r.q !== 'string' || !Array.isArray(r.options) || !Number.isInteger(r.answer)) continue;
    const options = r.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0).map((o) => o.trim().slice(0, 200));
    const answer = r.answer as number;
    if (options.length !== r.options.length || options.length < 2 || options.length > 5 || answer < 0 || answer >= options.length) continue;
    if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) continue;
    out.push(shuffle({ q: r.q.trim().slice(0, 300), options, answer }));
    if (out.length === count) break;
  }
  if (out.length < Math.min(3, count)) throw new AppError('ai_unavailable', 'The AI didn’t write enough questions. Please try again.', 503);
  return out;
}

function shuffle(q: QuizQuestion): QuizQuestion {
  const order = q.options.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return { q: q.q, options: order.map((i) => q.options[i]), answer: order.indexOf(q.answer) };
}
