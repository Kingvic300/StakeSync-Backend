import { Logger } from '@nestjs/common';
import { AppError } from './errors.js';

// Groq's OpenAI-compatible chat API. It powers the help assistant and AI-written reading quizzes.
// Needs GROQ_API_KEY (console.groq.com/keys); GROQ_MODEL picks the model.
const BASE = 'https://api.groq.com/openai/v1';
/** Tried in order when GROQ_MODEL isn't set or Groq no longer offers it. */
const PREFERRED = ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'meta-llama/llama-4-maverick-17b-128e-instruct', 'llama-3.1-8b-instant'];

const log = new Logger('Groq');

export const groqEnabled = () => Boolean(process.env.GROQ_API_KEY);

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface Options {
  json?: boolean;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}

/** The model in use: GROQ_MODEL, or one picked from what Groq offers once the configured one fails. */
let model: string | null = null;
const current = () => model ?? (process.env.GROQ_MODEL || PREFERRED[0]);

const unavailable = () => new AppError('ai_unavailable', 'The assistant couldn’t answer just now. Please try again.', 503);

/** Picks a model Groq offers right now, preferring the ones above. */
async function pickModel(key: string, failed: string) {
  try {
    const res = await fetch(`${BASE}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const ids = ((await res.json()) as { data?: { id: string; active?: boolean }[] }).data?.filter((m) => m.active !== false).map((m) => m.id) ?? [];
    const next = PREFERRED.find((m) => m !== failed && ids.includes(m)) ?? ids.find((m) => m !== failed && !/whisper|tts|guard|embed/i.test(m)) ?? null;
    if (next) log.warn(`Model ${failed} is unavailable; using ${next}. Set GROQ_MODEL to choose one.`);
    return next;
  } catch {
    return null;
  }
}

/**
 * Takes em dashes (and spaced en dashes) out of model text: a dash opening a line becomes a list
 * hyphen, one between words becomes a comma. Unspaced en dashes in ranges ("$5–$50") stay.
 */
export function dedash(text: string) {
  return text
    .replace(/^([ \t]*)[—–][ \t]*/gm, '$1- ')
    .replace(/[ \t]*—[ \t]*/g, ', ')
    .replace(/[ \t]+–[ \t]+/g, ', ')
    .replace(/,\s*([.,;:!?])/g, '$1');
}

/** One chat completion. Throws a safe AppError when Groq isn't set up or doesn't answer; the reason is logged. */
export async function groqChat(messages: ChatMessage[], opts: Options = {}, retried = false): Promise<string> {
  const key = process.env.GROQ_API_KEY?.trim();
  if (!key) throw new AppError('ai_off', 'The assistant isn’t switched on yet. Please try again later.', 503);
  const using = current();
  let res: Response;
  try {
    res = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: using,
        messages,
        max_tokens: opts.maxTokens ?? 700,
        temperature: opts.temperature ?? 0.3,
        ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
  } catch (e) {
    log.error(`Request failed: ${e instanceof Error ? e.message : String(e)}`);
    throw new AppError('ai_unavailable', 'The assistant took too long to answer. Please try again.', 503);
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    let code = '';
    let msg = raw.slice(0, 300);
    try {
      const err = (JSON.parse(raw) as { error?: { message?: string; code?: string; type?: string } }).error;
      code = err?.code ?? err?.type ?? '';
      msg = err?.message ?? msg;
    } catch {
      /* not JSON */
    }
    log.error(`Groq ${res.status}${code ? ` ${code}` : ''} (model ${using}): ${msg}`);
    if (res.status === 401 || res.status === 403) throw new AppError('ai_off', 'The assistant isn’t set up correctly yet. Please try again later.', 503);
    // The model was retired or renamed: switch to one Groq offers and try once more.
    if (!retried && (res.status === 404 || /model_(not_found|decommissioned)|does not exist|decommissioned/i.test(`${code} ${msg}`))) {
      const next = await pickModel(key, using);
      if (next) {
        model = next;
        return groqChat(messages, opts, true);
      }
    }
    if (res.status === 429 || res.status === 413) throw new AppError('ai_busy', 'The assistant is busy right now. Please try again in a minute.', 503);
    throw unavailable();
  }

  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const text = body.choices?.[0]?.message?.content?.trim();
  if (!text) {
    log.error(`Empty answer from model ${using}`);
    throw unavailable();
  }
  return dedash(text);
}
