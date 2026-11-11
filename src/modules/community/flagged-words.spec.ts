import { describe, expect, it } from 'vitest';
import { cleanWordList, findFlagged, normalizeText } from './flagged-words.js';

describe('Flagged chat words', () => {
  const words = ['scam', 'idiot', 'send money'];

  it('matches whole words, any case, with accents and letter swaps', () => {
    expect(findFlagged('This is a SCAM', words)).toBe('scam');
    expect(findFlagged('you 1d10t', words)).toBe('idiot');
    expect(findFlagged('idíot', words)).toBe('idiot');
    expect(findFlagged('scaaaam alert', words)).toBe('scam');
    expect(findFlagged('please send   money now', words)).toBe('send money');
  });

  it('catches longer words split up, but not short words inside others', () => {
    expect(findFlagged('i.d.i.o.t', words)).toBe('idiot');
    expect(findFlagged('scampi for dinner', words)).toBeNull();
    expect(findFlagged('a classic', ['ass'])).toBeNull();
    expect(findFlagged('Great job everyone', words)).toBeNull();
  });

  it('normalizes and cleans the admin list', () => {
    expect(normalizeText('Héllo W0rld!!!')).toBe('hello worldi');
    expect(cleanWordList([' Scam ', 'scam', '', 'Idiot'])).toEqual(['idiot', 'scam']);
  });
});
