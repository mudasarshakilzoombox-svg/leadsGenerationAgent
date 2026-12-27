import { describe, expect, it } from 'vitest';
import { sortOrders, validateReorder } from './offerings.js';

describe('offering reorder (BIZ-04 AC1)', () => {
  it('accepts exactly the active offerings in any order', () => {
    expect(validateReorder(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual({ ok: true });
  });
  it('rejects duplicates, missing, extra or foreign ids', () => {
    expect(validateReorder(['a', 'b'], ['a', 'a'])).toEqual({ ok: false, reason: 'duplicate' });
    expect(validateReorder(['a', 'b'], ['a'])).toEqual({ ok: false, reason: 'mismatch' });
    expect(validateReorder(['a', 'b'], ['a', 'b', 'x'])).toEqual({ ok: false, reason: 'mismatch' });
    expect(validateReorder(['a', 'b'], ['a', 'x'])).toEqual({ ok: false, reason: 'mismatch' });
  });
  it('numbers positions from zero', () => {
    expect([...sortOrders(['c', 'a'])]).toEqual([
      ['c', 0],
      ['a', 1],
    ]);
  });
});
