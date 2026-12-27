import type { Readable } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import {
  type CreateSuppressionRequest,
  type CreateSuppressionResponse,
  isProtectedSuppression,
  SUPPRESSION_IMPORT_ERROR_LIMIT,
  SUPPRESSION_IMPORT_MAX_BYTES,
  SUPPRESSION_IMPORT_MAX_ROWS,
  SuppressionEmailSchema,
  type SuppressionImportQuery,
  type SuppressionImportResult,
  type SuppressionItem,
  type SuppressionList,
  type SuppressionListQuery,
} from '@lga/contracts';
import { parse as parseCsv } from 'csv-parse/sync';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { ApiEnv } from '../../../config/env.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { afterDesc, decodeCursor, pageOf } from '../../../platform/pagination/cursor.js';
import type { RateLimitRule } from '../../../platform/rate-limit/rate-limiter.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import {
  classifySuppressionValue,
  suppressionEmailHash,
  type SuppressionValue,
} from '../domain/index.js';
import { SuppressionWriter } from './suppression-writer.js';

/** CSV uploads per workspace (ADR-0051). */
export const SUPPRESSION_IMPORT_LIMIT: RateLimitRule = {
  scope: 'suppressions:import',
  limit: 10,
  windowSeconds: 3600,
};

const HEADER_NAMES = new Set(['email', 'emails', 'email address', 'domain', 'domains', 'website']);

type SuppressionRow = {
  id: string;
  emailNormalized: string | null;
  domain: string | null;
  reason: SuppressionItem['reason'];
  note: string | null;
  sourceType: string | null;
  createdAt: Date;
};

const rowSelect = {
  id: true,
  emailNormalized: true,
  domain: true,
  reason: true,
  note: true,
  sourceType: true,
  createdAt: true,
} as const;

function toItem(row: SuppressionRow): SuppressionItem {
  return {
    id: row.id,
    kind: row.domain ? 'DOMAIN' : 'EMAIL',
    email: row.emailNormalized,
    domain: row.domain,
    hashedOnly: !row.domain && !row.emailNormalized,
    reason: row.reason,
    protected: isProtectedSuppression(row.reason),
    note: row.note,
    sourceType: row.sourceType,
    createdAt: row.createdAt.toISOString(),
  };
}

/** `%`, `_` and `\` are literal in a search, not LIKE wildcards. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * The suppression list for Owners and Admins (PRD CMP-01 AC1, ADR-0051): view, search, add one,
 * upload a CSV, remove. API only (cursor signing uses the API secret). Audit rows carry the kind
 * and reason, never the address or domain.
 */
@Injectable()
export class SuppressionService {
  constructor(
    private readonly writer: SuppressionWriter,
    private readonly audit: AuditService,
    private readonly limiter: RateLimiter,
    @Inject(APP_CONFIG) private readonly env: ApiEnv,
  ) {}

  async list(access: WorkspaceAccess, query: SuppressionListQuery): Promise<SuppressionList> {
    const position = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const and: Prisma.SuppressionWhereInput[] = [afterDesc('createdAt', position)];
    if (query.kind === 'EMAIL') and.push({ domain: null });
    if (query.kind === 'DOMAIN') and.push({ domain: { not: null } });
    if (query.reason) and.push({ reason: query.reason });
    if (query.q) {
      const contains = { contains: escapeLike(query.q), mode: 'insensitive' as const };
      const exact = SuppressionEmailSchema.safeParse(query.q);
      and.push({
        OR: [
          { emailNormalized: contains },
          { domain: contains },
          // An exact address also finds hash-only entries (kept after an erasure request).
          ...(exact.success
            ? [{ emailHash: suppressionEmailHash(exact.data, this.env.EMAIL_HASH_PEPPER) }]
            : []),
        ],
      });
    }
    const rows = await access.db.suppression.findMany({
      where: { AND: and },
      select: rowSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const page = pageOf(rows, query.limit, (r) => r.createdAt, this.env.SESSION_PEPPER);
    return { data: page.rows.map(toItem), nextCursor: page.nextCursor };
  }

  /** PRD CMP-01 AC1: one address or domain. An existing entry is returned unchanged. */
  async create(
    access: WorkspaceAccess,
    input: CreateSuppressionRequest,
    meta: RequestMeta,
  ): Promise<CreateSuppressionResponse> {
    const value: SuppressionValue = input.email
      ? { kind: 'EMAIL', email: input.email }
      : { kind: 'DOMAIN', domain: input.domain! };
    const { added } = await this.writer.add(access.workspaceId, [value], {
      reason: input.reason,
      sourceType: 'manual',
      note: input.note || null,
      createdByUserId: access.userId,
    });
    const row = await access.db.suppression.findFirstOrThrow({
      where:
        value.kind === 'EMAIL'
          ? { emailHash: suppressionEmailHash(value.email, this.env.EMAIL_HASH_PEPPER) }
          : { domain: value.domain },
      select: rowSelect,
    });
    if (added > 0) {
      await this.audit.record(
        {
          action: 'suppression.added',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'suppression',
          targetId: row.id,
          metadata: { kind: value.kind, reason: input.reason },
        },
        meta,
      );
    }
    return { suppression: toItem(row), alreadySuppressed: added === 0 };
  }

  /** PRD CMP-01 AC1: entries that record the person's choice or a legal request stay. */
  async remove(access: WorkspaceAccess, id: string, meta: RequestMeta): Promise<void> {
    const row = await access.db.suppression.findFirst({
      where: { id, workspaceId: access.workspaceId },
      select: { id: true, reason: true, domain: true },
    });
    if (!row) throw new DomainError('NOT_FOUND', 'This suppression entry does not exist.');
    if (isProtectedSuppression(row.reason)) {
      throw new DomainError(
        'CONFLICT',
        'This entry records an opt-out or a data request, so it cannot be removed.',
        { extensions: { reason: 'SUPPRESSION_PROTECTED' } },
      );
    }
    const { count } = await access.db.suppression.deleteMany({
      where: { id: row.id, workspaceId: access.workspaceId },
    });
    if (count === 0) return;
    await this.audit.record(
      {
        action: 'suppression.removed',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'suppression',
        targetId: row.id,
        metadata: { kind: row.domain ? 'DOMAIN' : 'EMAIL', reason: row.reason },
      },
      meta,
    );
  }

  /**
   * PRD CMP-01 AC1 bulk upload: a CSV of addresses and domains (one column, or columns named
   * email / domain), at most 1 MB and 10,000 rows, processed in the request.
   */
  async importCsv(
    access: WorkspaceAccess,
    stream: Readable,
    reason: SuppressionImportQuery['reason'],
    meta: RequestMeta,
  ): Promise<SuppressionImportResult> {
    await this.limiter.consume(
      SUPPRESSION_IMPORT_LIMIT,
      access.workspaceId,
      'You have uploaded several lists in the last hour. Try again later.',
    );
    const text = await readLimited(stream);
    let records: string[][];
    try {
      // Without `columns`, every record is an array of cell strings.
      const parsed: unknown = parseCsv(text, {
        bom: true,
        relax_column_count: true,
        skip_empty_lines: true,
        trim: true,
      });
      records = parsed as string[][];
    } catch {
      throw new DomainError('VALIDATION_FAILED', 'The file could not be read as a CSV.', {
        errors: [{ pointer: '/file', code: 'invalid_csv', message: 'Upload a CSV file.' }],
      });
    }

    // Columns named email / domain, else the first column (a header-looking first row is skipped).
    const header = (records[0] ?? []).map((c) => c.toLowerCase());
    const named = header.flatMap((c, i) => (HEADER_NAMES.has(c) ? [i] : []));
    const columns = named.length > 0 ? named : [0];
    const firstCell = records[0]?.[0] ?? '';
    const skipHeader =
      named.length > 0 ||
      (records.length > 0 && !classifySuppressionValue(firstCell) && !firstCell.includes('@'));
    const data = skipHeader ? records.slice(1) : records;
    if (data.length > SUPPRESSION_IMPORT_MAX_ROWS) {
      throw new DomainError(
        'VALIDATION_FAILED',
        `The file has more than ${SUPPRESSION_IMPORT_MAX_ROWS.toLocaleString('en-US')} rows. Split it into smaller files.`,
        { errors: [{ pointer: '/file', code: 'too_many_rows', message: 'Too many rows.' }] },
      );
    }

    const values: SuppressionValue[] = [];
    const errors: SuppressionImportResult['errors'] = [];
    let invalid = 0;
    data.forEach((record, i) => {
      for (const col of columns) {
        const cell = record[col]?.trim();
        if (!cell) continue;
        const value = classifySuppressionValue(cell);
        if (value) values.push(value);
        else {
          invalid += 1;
          if (errors.length < SUPPRESSION_IMPORT_ERROR_LIMIT) {
            errors.push({ row: i + 1, code: 'INVALID_VALUE' });
          }
        }
      }
    });

    const { added, alreadySuppressed } = await this.writer.add(access.workspaceId, values, {
      reason,
      sourceType: 'csv',
      createdByUserId: access.userId,
    });
    await this.audit.record(
      {
        action: 'suppressions.imported',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'workspace',
        targetId: access.workspaceId,
        metadata: { reason, added, alreadySuppressed, invalid },
      },
      meta,
    );
    return { added, alreadySuppressed, invalid, errors };
  }
}

/** The whole upload as UTF-8 text, rejecting files over the limit. */
async function readLimited(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > SUPPRESSION_IMPORT_MAX_BYTES) {
      stream.resume();
      throw new DomainError(
        'PAYLOAD_TOO_LARGE',
        'The file is larger than 1 MB. Split it into smaller files.',
        { extensions: { reason: 'TOO_LARGE', maxBytes: SUPPRESSION_IMPORT_MAX_BYTES } },
      );
    }
    chunks.push(chunk);
  }
  if (size === 0) {
    throw new DomainError('VALIDATION_FAILED', 'The file is empty.', {
      errors: [{ pointer: '/file', code: 'empty', message: 'The file is empty.' }],
    });
  }
  return Buffer.concat(chunks).toString('utf8');
}
