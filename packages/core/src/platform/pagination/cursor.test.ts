import { computeMetrics, rate, relativeChange } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import { DomainError } from '../../errors/domain-error.js';
import {
  afterDesc,
  decodeCursor,
  decodeSortCursor,
  encodeCursor,
  encodeSortCursor,
  keysetAfter,
  keysetOrderBy,
  pageOf,
  type SortSpec,
  sortedPageOf,
} from './cursor.js';

const SECRET = 'cursor-test-secret-0123456789abcdef';

describe('cursor', () => {
  it('round-trips a signed position', () => {
    const cursor = encodeCursor({ k: '2026-11-01T00:00:00.000Z', id: 'abc' }, SECRET);
    expect(decodeCursor(cursor, SECRET)).toEqual({ k: '2026-11-01T00:00:00.000Z', id: 'abc' });
    expect(decodeCursor(undefined, SECRET)).toBeUndefined();
  });

  it.each([
    'garbage',
    'a.b',
    `${Buffer.from('{"k":"x","id":"y"}').toString('base64url')}.forged-signature-xx`,
  ])('rejects a tampered or foreign cursor (%s)', (cursor) => {
    expect(() => decodeCursor(cursor, SECRET)).toThrow(DomainError);
  });

  it('rejects a cursor signed with another secret', () => {
    const cursor = encodeCursor(
      { k: '2026-11-01T00:00:00.000Z', id: 'abc' },
      'another-secret-0123456789abcdefgh',
    );
    expect(() => decodeCursor(cursor, SECRET)).toThrow(DomainError);
  });

  it('builds the next page and the keyset filter', () => {
    const rows = [3, 2, 1].map((n) => ({
      id: `id${n}`,
      createdAt: new Date(Date.UTC(2026, 10, n)),
    }));
    const { rows: page, nextCursor } = pageOf(rows, 2, (r) => r.createdAt, SECRET);
    expect(page.map((r) => r.id)).toEqual(['id3', 'id2']);
    const position = decodeCursor(nextCursor!, SECRET)!;
    expect(afterDesc('createdAt', position)).toEqual({
      OR: [
        { createdAt: { lt: new Date(Date.UTC(2026, 10, 2)) } },
        { createdAt: new Date(Date.UTC(2026, 10, 2)), id: { lt: 'id2' } },
      ],
    });
    expect(pageOf(rows, 5, (r) => r.createdAt, SECRET).nextCursor).toBeNull();
  });
});

describe('metric formulas (11-analytics §3)', () => {
  it('uses distinct enrollments for rates and null for empty denominators', () => {
    const m = computeMetrics(
      {
        sent: 10,
        hardBounced: 1,
        rejected: 0,
        unsubscribed: 1,
        meetingsBooked: 2,
        enrollmentsSent: 5,
        enrollmentsReplied: 2,
        enrollmentsPositive: 1,
      },
      4,
    );
    expect(m).toEqual({
      emailsSent: 10,
      replyRate: 0.4,
      positiveReplyRate: 0.2,
      meetingsBooked: 2,
      hardBounceRate: 0.1,
      unsubscribeRate: 0.2,
      newLeads: 4,
    });
    expect(rate(1, 0)).toBeNull();
    expect(relativeChange(12, 10)).toBeCloseTo(0.2);
    expect(relativeChange(5, 0)).toBeNull();
    expect(relativeChange(null, 3)).toBeNull();
  });
});

describe('sorted keyset cursors (ADR-0049)', () => {
  const secret = 'test-secret-test-secret-test-secret';
  const byName: SortSpec = {
    key: 'name',
    field: 'fullName',
    dir: 'asc',
    kind: 'text',
    nullable: true,
  };
  const byNameDesc: SortSpec = { ...byName, key: '-name', dir: 'desc' };
  const newest: SortSpec = { key: '-createdAt', field: 'createdAt', dir: 'desc', kind: 'date' };

  it('round-trips and binds the cursor to its sort', () => {
    const c = encodeSortCursor({ s: 'name', k: 'Ada', id: 'a' }, secret);
    expect(decodeSortCursor(c, secret, byName)).toEqual({ s: 'name', k: 'Ada', id: 'a' });
    expect(() => decodeSortCursor(c, secret, byNameDesc)).toThrow(DomainError);
    expect(() => decodeSortCursor(`${c}x`, secret, byName)).toThrow(DomainError);
    expect(decodeSortCursor(undefined, secret, byName)).toBeUndefined();
  });

  it('accepts a NULL position only for nullable sorts', () => {
    const c = encodeSortCursor({ s: '-createdAt', k: null, id: 'a' }, secret);
    expect(() => decodeSortCursor(c, secret, newest)).toThrow(DomainError);
  });

  it('orders NULLs last ascending and first descending, with id as tie-breaker', () => {
    expect(keysetOrderBy(byName)).toEqual([
      { fullName: { sort: 'asc', nulls: 'last' } },
      { id: 'asc' },
    ]);
    expect(keysetOrderBy(newest)).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });

  it('builds the after-cursor condition for each case', () => {
    expect(keysetAfter(byName, undefined)).toEqual({});
    expect(keysetAfter(byName, { s: 'name', k: 'Ada', id: 'x' })).toEqual({
      OR: [{ fullName: { gt: 'Ada' } }, { fullName: 'Ada', id: { gt: 'x' } }, { fullName: null }],
    });
    expect(keysetAfter(byName, { s: 'name', k: null, id: 'x' })).toEqual({
      fullName: null,
      id: { gt: 'x' },
    });
    expect(keysetAfter(byNameDesc, { s: '-name', k: null, id: 'x' })).toEqual({
      OR: [{ fullName: null, id: { lt: 'x' } }, { fullName: { not: null } }],
    });
    const at = '2026-12-01T00:00:00.000Z';
    expect(keysetAfter(newest, { s: '-createdAt', k: at, id: 'x' })).toEqual({
      OR: [{ createdAt: { lt: new Date(at) } }, { createdAt: new Date(at), id: { lt: 'x' } }],
    });
  });

  it('pages with a sort-bound next cursor', () => {
    const rows = [
      { id: 'a', name: 'A' },
      { id: 'b', name: null },
      { id: 'c', name: null },
    ];
    const page = sortedPageOf(rows, 2, byName, (r) => r.name, secret);
    expect(page.rows.map((r) => r.id)).toEqual(['a', 'b']);
    expect(decodeSortCursor(page.nextCursor!, secret, byName)).toEqual({
      s: 'name',
      k: null,
      id: 'b',
    });
    expect(sortedPageOf(rows, 3, byName, (r) => r.name, secret).nextCursor).toBeNull();
  });
});
