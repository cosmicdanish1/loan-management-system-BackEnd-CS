/**
 * "Is this the same kind of question / answer?" for the feedback rules. Plain word sets, no model: numbers, dates and month names become "#" so
 * "demand list DEC 2026" and "demand list JAN 2027" are the same kind of question, and small filler words are ignored.
 */
const STOP = new Set([
  'the', 'an', 'is', 'are', 'was', 'of', 'for', 'to', 'me', 'my', 'you', 'please', 'can', 'could', 'how', 'do', 'does', 'what', 'about',
  'in', 'on', 'and', 'it', 'this', 'that', 'with', 'show', 'give', 'tell', 'want', 'need', 'kindly',
]);

function words(text: string): string[] {
  const t = String(text ?? '').toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}/g, ' # ').replace(/\d+/g, ' # ')
    .replace(/\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|jun(e)?|jul(y)?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/g, ' # ');
  return (t.match(/[a-z#]+/g) ?? []).filter((w) => w === '#' || (w.length > 1 && !STOP.has(w)));
}

/** The kind of a question: its distinct words, sorted, joined by a space (at most 200 characters). */
export function questionKey(text: string): string {
  return [...new Set(words(text))].sort().join(' ').slice(0, 200);
}

/** The shape of an answer: its first 80 distinct longer words in order. */
export function answerKey(text: string): string {
  return [...new Set(words(text).filter((w) => w.length > 3 || w === '#'))].slice(0, 80).join(' ');
}

/** 0 to 1: how many of the words two keys share, out of all the words either has. Empty keys never match. */
export function similarity(a: string, b: string): number {
  const x = new Set(String(a || '').split(' ').filter(Boolean));
  const y = new Set(String(b || '').split(' ').filter(Boolean));
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

export const SAME_QUESTION = 0.75;
export const SAME_ANSWER = 0.6;

/** Hides long digit runs and e-mail addresses before a question or answer is stored for review. */
export function maskIdentifiers(text: string): string {
  return String(text ?? '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[id]')
    .replace(/\b\d(?:[ -]?\d){8,}\b/g, '[number]');
}
