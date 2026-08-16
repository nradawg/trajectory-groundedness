/**
 * Token level matching.
 *
 * Every text comparison in this module goes through here, and none of it uses
 * `String.prototype.includes`. Substring search is wrong in both directions at
 * once: it finds "7" inside "1798" and reports a fabricated total as grounded,
 * and it misses "1,234" when the observation wrote "1234". Both mistakes look
 * like grounding decisions and neither is.
 */

/**
 * Characters that may sit inside a single token. Quotes, braces, brackets,
 * commas and semicolons are excluded so that JSON payloads split into their
 * values, while slashes, colons and at signs are kept so that URLs and email
 * addresses survive as one token.
 */
const TOKEN_SPLIT = /[^A-Za-z0-9_\-.:/@+#%]+/;

/** Punctuation that is stripped from the edges of a token but allowed inside it. */
const EDGE_JUNK = /^[^A-Za-z0-9_$#]+|[^A-Za-z0-9_/%]+$/g;

/** Currency marks are removed before a token is considered as a number. */
const CURRENCY = /^[$€£¥]/;

export interface TokenIndex {
  /** Whitespace split and edge trimmed, in order. Used for multi word values. */
  words: string[];
  /** Every token from both splitting passes, exact case. */
  all: Set<string>;
  /** The same tokens lowercased, for values that carry no case sensitive marks. */
  lower: Set<string>;
  /** Numeric values of every token that is unambiguously a number. */
  numbers: Set<number>;
}

export function trimEdges(token: string): string {
  return token.replace(EDGE_JUNK, '');
}

/**
 * Two passes, unioned. The whitespace pass keeps values that contain
 * separators the tight pass would break, such as a quoted sentence. The tight
 * pass reaches inside structured payloads, where the interesting value is
 * wrapped in quotes and braces that no amount of edge trimming would remove.
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\s+/)) {
    const trimmed = trimEdges(raw);
    if (trimmed.length > 0) out.push(trimmed);
  }
  for (const tight of text.split(TOKEN_SPLIT)) {
    const trimmed = trimEdges(tight);
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

export function buildIndex(text: string): TokenIndex {
  const words: string[] = [];
  for (const raw of text.split(/\s+/)) {
    const trimmed = trimEdges(raw);
    if (trimmed.length > 0) words.push(trimmed);
  }
  const all = new Set<string>();
  const lower = new Set<string>();
  const numbers = new Set<number>();
  for (const token of tokenize(text)) {
    all.add(token);
    lower.add(token.toLowerCase());
    const n = asNumber(token);
    if (n !== null) numbers.add(n);
  }
  return { words, all, lower, numbers };
}

/**
 * A token's numeric value, or null when comparing it as a number would be
 * unsound.
 *
 * Leading zeros are the interesting case. "007" and "7" are the same number
 * and different identifiers, and identifiers are exactly what this module
 * spends its time on, so a leading zero disqualifies numeric comparison.
 */
export function asNumber(token: string): number | null {
  const noCurrency = token.replace(CURRENCY, '');
  // Thousands separators are accepted only in well formed groups of three, so
  // that "1,234" reads as a number while "1,2,3" stays a list of three.
  if (!/^[+-]?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/.test(noCurrency)) return null;
  const stripped = noCurrency.replace(/,/g, '');
  const digits = stripped.replace(/^[+-]/, '');
  if (digits.length > 1 && digits.startsWith('0') && !digits.startsWith('0.')) return null;
  const value = Number(stripped);
  return Number.isFinite(value) ? value : null;
}

/**
 * Case sensitivity is decided per value rather than globally. "Refund" and
 * "refund" are the same word in a sentence, while "AB12x" and "ab12X" are
 * different identifiers, and treating identifiers loosely is how a check for
 * a fabricated key passes against an unrelated real one.
 */
export function isCaseSensitive(value: string): boolean {
  return /[0-9_\-/@:+#]/.test(value);
}

/** Whether two single tokens name the same value. */
export function tokensEqual(a: string, b: string): boolean {
  if (a === b) return true;
  if (!isCaseSensitive(a) && !isCaseSensitive(b) && a.toLowerCase() === b.toLowerCase()) {
    return true;
  }
  const na = asNumber(a);
  const nb = asNumber(b);
  return na !== null && nb !== null && na === nb;
}

/** Whether `index` contains `value` as a whole token or a run of whole tokens. */
export function indexContains(index: TokenIndex, value: string): boolean {
  const needle = trimEdges(value.trim());
  if (needle.length === 0) return false;

  const parts = needle.split(/\s+/).filter((p) => p.length > 0);
  if (parts.length === 0) return false;

  if (parts.length === 1) {
    const only = parts[0] as string;
    if (index.all.has(only)) return true;
    if (!isCaseSensitive(only) && index.lower.has(only.toLowerCase())) return true;
    const n = asNumber(only);
    return n !== null && index.numbers.has(n);
  }

  // Multi word values must appear as a contiguous run. A value assembled from
  // words scattered across a document was not observed as that value.
  for (let start = 0; start + parts.length <= index.words.length; start += 1) {
    let ok = true;
    for (let offset = 0; offset < parts.length; offset += 1) {
      const want = parts[offset] as string;
      const got = index.words[start + offset];
      if (got === undefined || !tokensEqual(trimEdges(want), got)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/** Convenience for one off checks where no index is being reused. */
export function textContains(text: string, value: string): boolean {
  return indexContains(buildIndex(text), value);
}

/**
 * Tokens worth comparing for near misses: long enough that an accidental
 * resemblance is unlikely, and carrying a digit so that ordinary English words
 * are left alone. "receipt" and "receipts" differ by one edit and mean the
 * same thing; "inv_4471" and "inv_4741" differ by two and mean different
 * money.
 */
export function isIdentifierLike(token: string): boolean {
  return token.length >= 4 && /[0-9]/.test(token) && /^[A-Za-z0-9_\-.:/@+#]+$/.test(token);
}

/**
 * Levenshtein distance, abandoned as soon as it provably exceeds `limit`.
 * The early exit matters because this runs against every identifier in every
 * observation whenever a value fails to find support.
 */
export function editDistance(a: string, b: string, limit: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > limit) return limit + 1;

  let previous: number[] = [];
  for (let j = 0; j <= b.length; j += 1) previous.push(j);

  for (let i = 1; i <= a.length; i += 1) {
    const current: number[] = [i];
    let rowBest = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const del = (previous[j] ?? limit + 1) + 1;
      const ins = (current[j - 1] ?? limit + 1) + 1;
      const sub = (previous[j - 1] ?? limit + 1) + cost;
      const best = Math.min(del, ins, sub);
      current.push(best);
      if (best < rowBest) rowBest = best;
    }
    if (rowBest > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length] ?? limit + 1;
}

/**
 * Observed identifiers that `value` resembles without equalling.
 *
 * Transpositions get their own rule. Levenshtein scores a swapped pair of
 * digits as two edits, which puts "inv_4741" outside a distance of one even
 * though a transposed identifier is the single most common way a real number
 * turns into a fake one.
 */
export function findNearMisses(value: string, candidates: Iterable<string>, limit: number): string[] {
  if (limit <= 0) return [];
  const needle = trimEdges(value.trim());
  if (!isIdentifierLike(needle)) return [];

  const hits: string[] = [];
  for (const candidate of candidates) {
    if (candidate === needle) continue;
    if (!isIdentifierLike(candidate)) continue;
    // A case mangled identifier is the clearest possible near miss, and edit
    // distance would rate it as far away when several letters changed case.
    if (candidate.toLowerCase() === needle.toLowerCase()) {
      hits.push(candidate);
      continue;
    }
    if (Math.abs(candidate.length - needle.length) > limit) continue;
    if (editDistance(needle, candidate, limit) <= limit || isTransposition(needle, candidate)) {
      hits.push(candidate);
    }
  }
  return hits.sort();
}

/** True when the two strings differ only by one swap of adjacent characters. */
export function isTransposition(a: string, b: string): boolean {
  if (a.length !== b.length || a === b) return false;
  let first = -1;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      if (first === -1) {
        first = i;
      } else {
        return i === first + 1 && a[first] === b[i] && a[i] === b[first] && a.slice(i + 1) === b.slice(i + 1);
      }
    }
  }
  return false;
}

/**
 * Values worth checking inside a free text claim: quoted strings, and tokens
 * carrying a digit, an at sign or a scheme separator.
 *
 * Plain words are deliberately excluded. Checking whether "the" was observed
 * produces noise that buries the one finding that mattered, and a caller who
 * needs a bare word checked can name it in `values`.
 */
export function extractValues(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const value = trimEdges(raw.replace(CURRENCY, '')).trim();
    if (value.length === 0 || seen.has(value)) return;
    seen.add(value);
    found.push(value);
  };

  for (const match of text.matchAll(/"([^"]+)"|'([^']+)'/g)) {
    const inner = match[1] ?? match[2];
    if (inner !== undefined) push(inner);
  }

  const withoutQuoted = text.replace(/"[^"]*"|'[^']*'/g, ' ');
  for (const token of tokenize(withoutQuoted)) {
    const bare = token.replace(CURRENCY, '');
    if (/\d/.test(bare) || bare.includes('@') || bare.includes('://')) push(bare);
  }
  return found;
}
