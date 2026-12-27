import { createHmac, timingSafeEqual } from 'node:crypto';
import { DomainError } from '../../errors/domain-error.js';

/**
 * Keyset cursors for `{ data, nextCursor }` lists (03-api.md §5). The cursor is opaque and
 * HMAC-signed so clients cannot craft SQL-relevant values; a tampered cursor is a 400.
 * Position: the sort value (ISO date or number) plus the row id as a tie-breaker.
 */
export interface CursorPosition {
  /** Sort key value: ISO timestamp for date sorts. */
  k: string;
  id: string;
}

function signingKey(secret: string): Buffer {
  return createHmac('sha256', secret).update('lga-cursor-v1').digest();
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', signingKey(secret)).update(payload).digest('base64url').slice(0, 22);
}

export function encodeCursor(position: CursorPosition, secret: string): string {
  const payload = Buffer.from(JSON.stringify(position)).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

export function decodeCursor(
  cursor: string | undefined,
  secret: string,
): CursorPosition | undefined {
  if (!cursor) return undefined;
  const invalid = () =>
    new DomainError(
      'VALIDATION_FAILED',
      'The page cursor is invalid. Start again from the first page.',
      {
        errors: [{ pointer: '/cursor', code: 'cursor_invalid', message: 'Invalid cursor.' }],
      },
    );
  const [payload, signature] = cursor.split('.');
  if (!payload || !signature) throw invalid();
  const expected = Buffer.from(sign(payload, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw invalid();
  try {
    const value = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as Partial<CursorPosition>;
    if (typeof value.k !== 'string' || typeof value.id !== 'string') throw new Error('shape');
    return { k: value.k, id: value.id };
  } catch {
    throw invalid();
  }
}

/**
 * `where` fragment for a descending keyset over `field` + `id`:
 * rows strictly after the cursor position.
 */
export function afterDesc<F extends string>(field: F, position: CursorPosition | undefined) {
  if (!position) return {};
  const at = new Date(position.k);
  return { OR: [{ [field]: { lt: at } }, { [field]: at, id: { lt: position.id } }] };
}

/** Trim the extra row fetched to detect a next page and build its cursor. */
export function pageOf<T extends { id: string }>(
  rows: T[],
  limit: number,
  sortValue: (row: T) => Date,
  secret: string,
): { rows: T[]; nextCursor: string | null } {
  if (rows.length <= limit) return { rows, nextCursor: null };
  const page = rows.slice(0, limit);
  const last = page[page.length - 1]!;
  return {
    rows: page,
    nextCursor: encodeCursor({ k: sortValue(last).toISOString(), id: last.id }, secret),
  };
}

// ------------------------------------------------------------------ sorted keysets (ADR-0049)

export type SortDirection = 'asc' | 'desc';

/** One allowlisted sort: the public key (`name`, `-createdAt`), the column and its type. */
export interface SortSpec {
  key: string;
  field: string;
  dir: SortDirection;
  kind: 'date' | 'text';
  /** Nullable columns sort NULLs last ascending and first descending (Postgres defaults). */
  nullable?: boolean;
}

/** A cursor bound to its sort: reusing it with another sort is a 400. */
export interface SortCursor {
  s: string;
  k: string | null;
  id: string;
}

function invalidCursor(): DomainError {
  return new DomainError(
    'VALIDATION_FAILED',
    'The page cursor is invalid. Start again from the first page.',
    { errors: [{ pointer: '/cursor', code: 'cursor_invalid', message: 'Invalid cursor.' }] },
  );
}

export function encodeSortCursor(position: SortCursor, secret: string): string {
  const payload = Buffer.from(JSON.stringify(position)).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

export function decodeSortCursor(
  cursor: string | undefined,
  secret: string,
  sort: SortSpec,
): SortCursor | undefined {
  if (!cursor) return undefined;
  const [payload, signature] = cursor.split('.');
  if (!payload || !signature) throw invalidCursor();
  const expected = Buffer.from(sign(payload, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw invalidCursor();
  }
  let value: Partial<SortCursor>;
  try {
    value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<SortCursor>;
  } catch {
    throw invalidCursor();
  }
  if (
    value.s !== sort.key ||
    typeof value.id !== 'string' ||
    !(typeof value.k === 'string' || (value.k === null && sort.nullable))
  ) {
    throw invalidCursor();
  }
  return { s: value.s, k: value.k, id: value.id };
}

/** Prisma `orderBy` for a sort, with `id` as the tie-breaker in the same direction. */
export function keysetOrderBy(sort: SortSpec): Array<Record<string, unknown>> {
  const first = sort.nullable
    ? { sort: sort.dir, nulls: sort.dir === 'asc' ? 'last' : 'first' }
    : sort.dir;
  return [{ [sort.field]: first }, { id: sort.dir }];
}

/** Prisma `where` fragment: rows strictly after the cursor in the sort's order. */
export function keysetAfter(
  sort: SortSpec,
  position: SortCursor | undefined,
): Record<string, unknown> {
  if (!position) return {};
  const f = sort.field;
  const cmp = sort.dir === 'asc' ? 'gt' : 'lt';
  if (position.k === null) {
    // NULLs come last ascending (only more NULLs follow) and first descending (all values follow).
    const sameNull = { [f]: null, id: { [cmp]: position.id } };
    return sort.dir === 'asc' ? sameNull : { OR: [sameNull, { [f]: { not: null } }] };
  }
  const at = sort.kind === 'date' ? new Date(position.k) : position.k;
  const or: Array<Record<string, unknown>> = [
    { [f]: { [cmp]: at } },
    { [f]: at, id: { [cmp]: position.id } },
  ];
  if (sort.nullable && sort.dir === 'asc') or.push({ [f]: null });
  return { OR: or };
}

/** Trims the extra row and builds the next cursor for a sorted page. */
export function sortedPageOf<T extends { id: string }>(
  rows: T[],
  limit: number,
  sort: SortSpec,
  sortValue: (row: T) => Date | string | null,
  secret: string,
): { rows: T[]; nextCursor: string | null } {
  if (rows.length <= limit) return { rows, nextCursor: null };
  const page = rows.slice(0, limit);
  const last = page[page.length - 1]!;
  const v = sortValue(last);
  const k = v === null ? null : v instanceof Date ? v.toISOString() : v;
  return { rows: page, nextCursor: encodeSortCursor({ s: sort.key, k, id: last.id }, secret) };
}
