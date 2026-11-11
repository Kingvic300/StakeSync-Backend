import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dedash, groqChat, reserve, resetGroqBudget, retryAfterSecs } from './groq.js';

describe('dedash', () => {
  it('turns em dashes between words into commas', () => {
    expect(dedash('Your stake is safe — it sits in escrow.')).toBe('Your stake is safe, it sits in escrow.');
    expect(dedash('Open Wallet—then tap Buy credits.')).toBe('Open Wallet, then tap Buy credits.');
    expect(dedash('Done — .')).toBe('Done.');
  });

  it('turns spaced en dashes into commas but keeps ranges', () => {
    expect(dedash('Pick a stake – any amount.')).toBe('Pick a stake, any amount.');
    expect(dedash('Stakes from $5–$50.')).toBe('Stakes from $5–$50.');
  });

  it('turns a dash opening a line into a list hyphen', () => {
    expect(dedash('Steps:\n— Open Wallet\n  – Tap Buy')).toBe('Steps:\n- Open Wallet\n  - Tap Buy');
  });
});

describe('Groq per-minute token budget', () => {
  const env = { ...process.env };
  beforeEach(() => {
    resetGroqBudget();
    process.env.GROQ_API_KEY = 'gsk_test';
    process.env.GROQ_MODEL = 'openai/gpt-oss-120b';
    process.env.GROQ_TPM = '8000';
  });
  afterEach(() => {
    process.env = { ...env };
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reads how long Groq asks to wait', () => {
    expect(retryAfterSecs(null, 'Please try again in 10.2825s. Need more tokens?')).toBeCloseTo(10.2825);
    expect(retryAfterSecs(null, 'try again in 1m5.5s')).toBeCloseTo(65.5);
    expect(retryAfterSecs('7', 'whatever')).toBe(7);
    expect(retryAfterSecs(null, 'no hint')).toBe(10);
  });

  it('books tokens while they fit, and says busy with a wait when the minute is full', async () => {
    await reserve(6000, 0);
    await expect(reserve(1500, 0)).resolves.toBeUndefined();
    await expect(reserve(6000, 0)).rejects.toMatchObject({ response: { code: 'ai_busy', details: { retryAfter: expect.any(Number) } } });
  });

  it('waits in line for the budget instead of failing', async () => {
    vi.useFakeTimers();
    await reserve(6000, 0);
    let done = false;
    const second = reserve(6000, 90_000).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(31_000);
    await second;
    expect(done).toBe(true);
  });

  it('on a Groq 429 waits as told and tries once more', async () => {
    vi.useFakeTimers();
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: { code: 'rate_limit_exceeded', message: 'Rate limit reached. Please try again in 2s.' } }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'Hello' } }] }));
    const answer = groqChat([{ role: 'user', content: 'hi' }], { maxTokens: 50 });
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(answer).resolves.toBe('Hello');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('says busy when Groq wants a longer wait than the request can give', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: { message: 'Please try again in 40s.' } }, { status: 429 }));
    await expect(groqChat([{ role: 'user', content: 'hi' }], { maxTokens: 50, waitMs: 5_000 })).rejects.toMatchObject({ response: { code: 'ai_busy', details: { retryAfter: 40 } } });
  });
});
