/**
 * Words admins don't allow in challenge chats. A message containing one is refused (the sender is asked
 * to rephrase). Matching ignores case, accents, simple letter swaps (0→o, 1→i, 3→e, 4→a, 5→s, 7→t, @→a,
 * $→s) and stretched letters ("soooo"), and longer words are also caught when split up ("f.r.a.u.d").
 */
const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's', '!': 'i' };

export function normalizeText(text: string) {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[013457@$!]/g, (ch) => LEET[ch] ?? ch)
    .replace(/([a-z])\1{2,}/g, '$1');
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The first flagged word or phrase in `text`, or null. */
export function findFlagged(text: string, words: string[]) {
  const norm = normalizeText(text);
  const squashed = norm.replace(/[^a-z0-9]/g, '');
  for (const raw of words) {
    const w = normalizeText(raw.trim());
    if (!w) continue;
    // Whole word or phrase, so "ass" doesn't match "class".
    if (new RegExp(`(^|[^a-z0-9])${escape(w).replace(/\s+/g, '[^a-z0-9]+')}($|[^a-z0-9])`).test(norm)) return raw.trim();
    // Split up with dots or spaces: only for longer words, where a false match is unlikely.
    const squashedWord = w.replace(/[^a-z0-9]/g, '');
    if (squashedWord.length >= 5 && squashed.includes(squashedWord)) return raw.trim();
  }
  return null;
}

/** Cleans an admin-entered list: trimmed, lower case, no blanks or repeats, sorted. */
export function cleanWordList(words: string[]) {
  return [...new Set(words.map((w) => w.trim().toLowerCase().slice(0, 60)).filter(Boolean))].sort().slice(0, 1000);
}
