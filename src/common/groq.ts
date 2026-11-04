import { AppError } from './errors.js';

// Groq's OpenAI-compatible chat API. It powers the help assistant and AI-written reading quizzes.
// Needs GROQ_API_KEY (console.groq.com/keys); GROQ_MODEL picks the model.
const API = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_MODEL = 'llama-3.3-70b-versatile';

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

/** One chat completion. Throws a safe AppError when Groq isn't set up or doesn't answer. */
export async function groqChat(messages: ChatMessage[], opts: Options = {}): Promise<string> {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new AppError('ai_off', 'The assistant isn’t switched on yet. Please try again later.', 503);
  let res: Response;
  try {
    res = await fetch(API, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || DEFAULT_MODEL,
        messages,
        max_tokens: opts.maxTokens ?? 700,
        temperature: opts.temperature ?? 0.3,
        ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
  } catch {
    throw new AppError('ai_unavailable', 'The assistant took too long to answer. Please try again.', 503);
  }
  if (res.status === 429) throw new AppError('ai_busy', 'The assistant is busy right now. Please try again in a minute.', 503);
  if (!res.ok) throw new AppError('ai_unavailable', 'The assistant couldn’t answer just now. Please try again.', 503);
  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const text = body.choices?.[0]?.message?.content?.trim();
  if (!text) throw new AppError('ai_unavailable', 'The assistant couldn’t answer just now. Please try again.', 503);
  return text;
}
