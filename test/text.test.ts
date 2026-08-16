import { describe, expect, it } from 'vitest';
import {
  asNumber,
  buildIndex,
  editDistance,
  extractValues,
  findNearMisses,
  indexContains,
  isIdentifierLike,
  isTransposition,
  textContains,
  tokenize,
  tokensEqual,
  trimEdges,
} from '../src/text.js';

describe('tokenize', () => {
  it('pulls values out of a JSON payload the whitespace pass would keep glued together', () => {
    const tokens = tokenize('{"orderId":"ord_88412","qty":3}');
    expect(tokens).toContain('ord_88412');
    expect(tokens).toContain('orderId');
    expect(tokens).toContain('3');
  });

  it('keeps a URL whole instead of shredding it at the scheme separator', () => {
    expect(tokenize('see https://example.com/a/b for details')).toContain('https://example.com/a/b');
  });

  it('strips trailing sentence punctuation but keeps interior dots', () => {
    expect(trimEdges('v1.4.2,')).toBe('v1.4.2');
    expect(trimEdges('(ord_1)')).toBe('ord_1');
  });
});

describe('indexContains', () => {
  it('refuses a match that lands halfway through a longer token', () => {
    // The single most common substring false positive: "77" inside "1779".
    expect(textContains('1779', '77')).toBe(false);
    expect('1779'.includes('77')).toBe(true);
  });

  it('matches a whole token', () => {
    expect(textContains('order 1779 shipped', '1779')).toBe(true);
  });

  it('treats a thousands separated number as the number it is', () => {
    expect(textContains('Total: 1,234', '1234')).toBe(true);
  });

  it('does not treat a leading zero identifier as its numeric value', () => {
    expect(textContains('agent 007 reporting', '7')).toBe(false);
  });

  it('is case insensitive for words and case sensitive for identifiers', () => {
    expect(textContains('Refund approved', 'refund')).toBe(true);
    expect(textContains('key AB12x', 'ab12X')).toBe(false);
  });

  it('requires multi word values to appear contiguously', () => {
    expect(textContains('Shipping to New York office', 'New York')).toBe(true);
    expect(textContains('New Jersey and also York', 'New York')).toBe(false);
  });

  it('returns false for an empty needle', () => {
    expect(indexContains(buildIndex('anything'), '   ')).toBe(false);
  });
});

describe('asNumber', () => {
  it('accepts plain and grouped numbers', () => {
    expect(asNumber('42')).toBe(42);
    expect(asNumber('1,234.50')).toBe(1234.5);
    expect(asNumber('$1,234')).toBe(1234);
    expect(asNumber('-3')).toBe(-3);
  });

  it('rejects malformed grouping, leading zeros and non numbers', () => {
    expect(asNumber('1,2,3')).toBeNull();
    expect(asNumber('007')).toBeNull();
    expect(asNumber('ord_1')).toBeNull();
    expect(asNumber('50%')).toBeNull();
  });

  it('accepts a fractional value below one that starts with a zero', () => {
    expect(asNumber('0.5')).toBe(0.5);
    expect(asNumber('0')).toBe(0);
  });
});

describe('tokensEqual', () => {
  it('compares numbers by value and identifiers by exact text', () => {
    expect(tokensEqual('1,000', '1000')).toBe(true);
    expect(tokensEqual('ORD_1', 'ord_1')).toBe(false);
    expect(tokensEqual('Refund', 'refund')).toBe(true);
  });
});

describe('near miss detection', () => {
  it('catches a single digit edit', () => {
    expect(findNearMisses('ord_88413', ['ord_88412', 'unrelated'], 1)).toEqual(['ord_88412']);
  });

  it('catches a transposition that Levenshtein scores as two edits', () => {
    expect(editDistance('inv_4741', 'inv_4471', 1)).toBeGreaterThan(1);
    expect(isTransposition('inv_4741', 'inv_4471')).toBe(true);
    expect(findNearMisses('inv_4741', ['inv_4471'], 1)).toEqual(['inv_4471']);
  });

  it('catches a case mangled identifier', () => {
    expect(findNearMisses('ab12X', ['AB12x'], 1)).toEqual(['AB12x']);
  });

  it('leaves ordinary English words alone', () => {
    expect(findNearMisses('receipts', ['receipt'], 1)).toEqual([]);
    expect(isIdentifierLike('receipt')).toBe(false);
  });

  it('is off when the distance is zero', () => {
    expect(findNearMisses('ord_88413', ['ord_88412'], 0)).toEqual([]);
  });
});

describe('extractValues', () => {
  it('picks identifiers, numbers, addresses and quoted strings out of prose', () => {
    const values = extractValues('Refunded order ord_88412 for $12.50 and emailed a@b.io "final notice".');
    expect(values).toContain('ord_88412');
    expect(values).toContain('12.50');
    expect(values).toContain('a@b.io');
    expect(values).toContain('final notice');
  });

  it('leaves bare words out, since checking every article would bury the real finding', () => {
    expect(extractValues('The refund was approved by the team.')).toEqual([]);
  });
});
