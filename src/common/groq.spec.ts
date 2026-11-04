import { describe, expect, it } from 'vitest';
import { dedash } from './groq.js';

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
