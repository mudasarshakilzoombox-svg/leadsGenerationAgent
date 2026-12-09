import { Inject, Injectable } from '@nestjs/common';
import {
  type ConfirmDsarIdentity,
  type CreateDsarRequest,
  DSAR_EXPORT_LIMIT_PER_HOUR,
  type DsarDetail,
  type DsarErrorReason,
  type DsarItem,
  type DsarList,
  type DsarListQuery,
  type DsarStatus,
  OPEN_DSAR_STATUSES,
  type RejectDsarRequest,
  type UpdateDsarRequest,
} from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { ApiEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { uuidv7 } from '../../../database/uuidv7.js';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { staleVersion } from '../../../platform/http/etag.js';
import {
  decodeSortCursor,
  keysetAfter,
  keysetOrderBy,
  type SortSpec,
  sortedPageOf,
} from '../../../platform/pagination/cursor.js';
import { RateLimiter, type RateLimitRule } from '../../../platform/rate-limit/rate-limiter.js';
import { FieldCrypto } from '../../../security/field-crypto.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { normalizeEmail } from '../../identity/domain/index.js';
import { dsarDueAt, type DsarEvent, dsarTransition, isAllowedReceivedAt } from '../domain/index.js';
import { DsarExportQueries } from './dsar-export.queries.js';
import { ErasureJournal } from './erasure-journal.js';
import { ErasureService } from './erasure.js';

const EXPORT_LIMIT: RateLimitRule = {
  scope: 'ws:dsar-export',
  limit: DSAR_EXPORT_LIMIT_PER_HOUR,
  windowSeconds: 3600,
};
/** An erasure touches every table about the person in one transaction. */
const ERASURE_TX_OPTIONS = { maxWait: 15_000, timeout: 60_000 } as const;
const ADDRESS_FIELD = 'requester_email_encrypted';

const OPEN_SORT: SortSpec = { key: 'dueAt', field: 'dueAt', dir: 'asc', kind: 'date' };
const CLOSED_SORT: SortSpec = { key: '-createdAt', field: 'createdAt', dir: 'desc', kind: 'date' };

const rowSelect = {
  id: true,
  type: true,
  status: true,
  requesterEmailHash: true,
  requesterEmailEncrypted: true,
  receivedAt: true,
  dueAt: true,
  completedAt: true,
  rejectedAt: true,
  createdAt: true,
  rowVersion: true,
  identityConfirmedAt: true,
  identityConfirmedByUserId: true,
  handledByUserId: true,
  createdByUserId: true,
  rejectionReason: true,
  exportedAt: true,
  notes: true,
  result: true,
} as const;
type Row = Prisma.DsarRequestGetPayload<{ select: typeof rowSelect }>;

function dsarError(
  code: 'CONFLICT' | 'VALIDATION_FAILED',
  reason: DsarErrorReason,
  message: string,
  pointer?: string,
): DomainError {
  return new DomainError(code, message, {
    extensions: { reason },
    ...(pointer ? { errors: [{ pointer, code: reason.toLowerCase(), message }] } : {}),
  });
}

/**
 * Data subject requests for Owners and Admins (PRD CMP-04, ADR-0059): log a request, track it
 * against its 30-day due date, confirm the requester's identity, then run the action (access
 * export, erasure, objection) or reject it. Audit rows carry the type, status and counts, never
 * the address. API only (cursor signing uses the API secret).
 */
@Injectable()
export class DsarService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly erasure: ErasureService,
    private readonly journal: ErasureJournal,
    private readonly queries: DsarExportQueries,
    private readonly audit: AuditService,
    private readonly limiter: RateLimiter,
    private readonly crypto: FieldCrypto,
    @Inject(APP_CONFIG) private readonly env: ApiEnv,
    @InjectPinoLogger(DsarService.name) private readonly logger: PinoLogger,
  ) {}

  async list(access: WorkspaceAccess, query: DsarListQuery): Promise<DsarList> {
    const sort = query.view === 'open' ? OPEN_SORT : CLOSED_SORT;
    const position = decodeSortCursor(query.cursor, this.env.SESSION_PEPPER, sort);
    const status: Prisma.DsarRequestWhereInput =
      query.view === 'open'
        ? { status: { in: [...OPEN_DSAR_STATUSES] } }
        : query.view === 'completed'
          ? { status: 'COMPLETED' }
          : query.view === 'rejected'
            ? { status: 'REJECTED' }
            : {};
    const rows = await access.db.dsarRequest.findMany({
      where: {
        AND: [
          status,
          query.type ? { type: query.type } : {},
          keysetAfter(sort, position) as Prisma.DsarRequestWhereInput,
        ],
      },
      select: rowSelect,
      orderBy: keysetOrderBy(sort) as Prisma.DsarRequestOrderByWithRelationInput[],
      take: query.limit + 1,
    });
    const page = sortedPageOf(
      rows,
      query.limit,
      sort,
      (r) => (sort === OPEN_SORT ? r.dueAt : r.createdAt),
      this.env.SESSION_PEPPER,
    );
    return {
      data: page.rows.map((r) => this.toItem(access.workspaceId, r)),
      nextCursor: page.nextCursor,
    };
  }

  /** CMP-04 AC1: log a request. The address is stored encrypted, next to its hash. */
  async create(
    access: WorkspaceAccess,
    input: CreateDsarRequest,
    meta: RequestMeta,
  ): Promise<DsarDetail> {
    const now = new Date();
    const receivedAt = input.receivedAt ? new Date(input.receivedAt) : now;
    if (!isAllowedReceivedAt(receivedAt, now)) {
      throw dsarError(
        'VALIDATION_FAILED',
        'DSAR_RECEIVED_AT_RANGE',
        'The received date must be today or within the last 30 days.',
        '/receivedAt',
      );
    }
    const email = normalizeEmail(input.email);
    const hash = this.erasure.hashOf(email);
    const id = uuidv7();
    const sealed = this.crypto.encryptToBytes(email, this.aad(access.workspaceId, id));
    await access.db.dsarRequest
      .create({
        data: {
          id,
          workspaceId: access.workspaceId,
          type: input.type,
          requesterEmailHash: hash,
          requesterEmailEncrypted: sealed,
          keyVersion: this.crypto.keyVersionOf(sealed),
          receivedAt,
          dueAt: dsarDueAt(receivedAt),
          notes: input.notes || null,
          createdByUserId: access.userId,
        },
        select: { id: true },
      })
      .catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw dsarError(
            'CONFLICT',
            'DSAR_ALREADY_OPEN',
            'A request of this type for this address is already open.',
          );
        }
        throw error;
      });
    await this.audit.record(
      {
        action: 'dsar.received',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'dsar_request',
        targetId: id,
        metadata: { type: input.type, backdated: Boolean(input.receivedAt) },
      },
      meta,
    );
    return this.detail(access, id);
  }

  async detail(access: WorkspaceAccess, id: string): Promise<DsarDetail> {
    const row = await this.load(access.db, access.workspaceId, id);
    const names = await this.userNames([
      row.identityConfirmedByUserId,
      row.handledByUserId,
      row.createdByUserId,
    ]);
    const email = this.emailOf(access.workspaceId, row);
    const open = (OPEN_DSAR_STATUSES as readonly DsarStatus[]).includes(row.status);
    const preview =
      email && open
        ? await this.queries.preview(
            access.db,
            access.workspaceId,
            email,
            Uint8Array.from(row.requesterEmailHash),
          )
        : null;
    const person = (userId: string | null) =>
      userId ? { id: userId, name: names.get(userId) ?? null } : null;
    return {
      ...this.toItem(access.workspaceId, row, email),
      identityConfirmedAt: row.identityConfirmedAt?.toISOString() ?? null,
      identityConfirmedBy: person(row.identityConfirmedByUserId),
      handledBy: person(row.handledByUserId),
      createdBy: person(row.createdByUserId),
      rejectionReason: row.rejectionReason,
      exportedAt: row.exportedAt?.toISOString() ?? null,
      notes: row.notes,
      result: countsOf(row.result),
      preview,
    };
  }

  async update(
    access: WorkspaceAccess,
    id: string,
    expectedVersion: number,
    input: UpdateDsarRequest,
    meta: RequestMeta,
  ): Promise<DsarDetail> {
    const row = await this.load(access.db, access.workspaceId, id);
    await this.guarded(access.db, access.workspaceId, row, expectedVersion, {
      notes: input.notes || null,
    });
    await this.audit.record(
      {
        action: 'dsar.updated',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'dsar_request',
        targetId: id,
        metadata: { field: 'notes' },
      },
      meta,
    );
    return this.detail(access, id);
  }

  /** The handler asked the person to prove who they are. */
  async waitForIdentity(
    access: WorkspaceAccess,
    id: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<DsarDetail> {
    return this.move(access, id, expectedVersion, 'wait_for_identity', {}, meta);
  }

  /** The handler checked the request comes from the person (ConfirmDsarIdentitySchema). */
  async confirmIdentity(
    access: WorkspaceAccess,
    id: string,
    expectedVersion: number,
    _input: ConfirmDsarIdentity,
    meta: RequestMeta,
  ): Promise<DsarDetail> {
    return this.move(
      access,
      id,
      expectedVersion,
      'confirm_identity',
      { identityConfirmedAt: new Date(), identityConfirmedByUserId: access.userId },
      meta,
    );
  }

  async reject(
    access: WorkspaceAccess,
    id: string,
    expectedVersion: number,
    input: RejectDsarRequest,
    meta: RequestMeta,
  ): Promise<DsarDetail> {
    return this.move(
      access,
      id,
      expectedVersion,
      'reject',
      { rejectedAt: new Date(), rejectionReason: input.reason, handledByUserId: access.userId },
      meta,
    );
  }

  /**
   * CMP-04 AC2 access: the JSON document with everything held about the address. Allowed once
   * identity is confirmed, and again after completion while the address is still held (30 days).
   */
  async exportData(
    access: WorkspaceAccess,
    id: string,
    meta: RequestMeta,
  ): Promise<{ fileName: string; body: string }> {
    const row = await this.load(access.db, access.workspaceId, id);
    if (row.type !== 'ACCESS') {
      throw dsarError('CONFLICT', 'DSAR_WRONG_TYPE', 'Only an access request has a data export.');
    }
    if (row.status !== 'IN_PROGRESS' && row.status !== 'COMPLETED') {
      throw dsarError(
        'CONFLICT',
        'DSAR_INVALID_TRANSITION',
        'Confirm the requester’s identity before exporting their data.',
      );
    }
    const email = this.requireEmail(access.workspaceId, row);
    await this.limiter.consume(
      EXPORT_LIMIT,
      access.workspaceId,
      'You have exported data 10 times in the last hour. Try again later.',
    );
    const document = await this.queries.document(access.db, {
      workspaceId: access.workspaceId,
      email,
      emailHash: Uint8Array.from(row.requesterEmailHash),
      request: { id: row.id, type: row.type, receivedAt: row.receivedAt },
    });
    await access.db.dsarRequest.updateMany({
      where: { id, workspaceId: access.workspaceId },
      data: { exportedAt: new Date(), rowVersion: { increment: 1 } },
    });
    await this.audit.record(
      {
        action: 'dsar.exported',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'dsar_request',
        targetId: id,
        metadata: { contacts: document.contacts.length, messages: document.messages.length },
      },
      meta,
    );
    return { fileName: `data-request-${id}.json`, body: `${JSON.stringify(document, null, 2)}\n` };
  }

  /**
   * Runs the request's action and completes it (CMP-04 AC2):
   * - access: completes once the export was downloaded;
   * - erasure: every participant in one transaction, the address cleared on the request, then a
   *   hash-only line in the erasure journal (outside the database) for restores;
   * - objection: suppressed as OBJECTION and live outreach stopped; the data stays.
   */
  async complete(
    access: WorkspaceAccess,
    id: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<DsarDetail> {
    const row = await this.load(access.db, access.workspaceId, id);
    if (!dsarTransition(row.status, 'complete')) throw this.invalidTransition(row.status);
    if (row.rowVersion !== expectedVersion) throw staleVersion();

    if (row.type === 'ACCESS') {
      if (!row.exportedAt) {
        throw dsarError(
          'CONFLICT',
          'DSAR_EXPORT_REQUIRED',
          'Download the data export before marking the request completed.',
        );
      }
      await this.finish(access, row, { exported: 1 }, {}, meta);
      return this.detail(access, id);
    }

    const email = this.requireEmail(access.workspaceId, row);
    const completedAt = new Date();
    const counts = await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const subject = await this.erasure.resolve(raw, {
        workspaceId: access.workspaceId,
        email,
        requestId: id,
        actorUserId: access.userId,
      });
      const result =
        row.type === 'ERASURE'
          ? await this.erasure.erase(raw, subject)
          : await this.erasure.object(raw, subject);
      await this.finish(
        { ...access, db: tx },
        row,
        result,
        row.type === 'ERASURE'
          ? { requesterEmailEncrypted: null, keyVersion: null, addressClearedAt: completedAt }
          : {},
        meta,
        completedAt,
      );
      return result;
    }, ERASURE_TX_OPTIONS);

    if (row.type === 'ERASURE') await this.journalErasure(access.workspaceId, row, completedAt);
    this.logger.info({ dsarRequestId: id, type: row.type, counts }, 'data request completed');
    return this.detail(access, id);
  }

  /** Writes the journal line and marks the request journaled; the reconciler retries a failure. */
  async journalErasure(
    workspaceId: string,
    row: { id: string; requesterEmailHash: Uint8Array },
    completedAt: Date,
  ): Promise<void> {
    try {
      await this.journal.append({
        workspaceId,
        emailHash: Buffer.from(row.requesterEmailHash).toString('hex'),
        requestId: row.id,
        completedAt: completedAt.toISOString(),
      });
      await this.prisma.dsarRequest.updateMany({
        where: { id: row.id, workspaceId, journaledAt: null },
        data: { journaledAt: new Date() },
      });
    } catch (error) {
      this.logger.warn({ err: error, dsarRequestId: row.id }, 'erasure journal write failed');
    }
  }

  // ------------------------------------------------------------------ internals

  private async finish(
    access: Pick<WorkspaceAccess, 'workspaceId' | 'userId' | 'db'>,
    row: Row,
    result: Record<string, number>,
    extra: Prisma.DsarRequestUpdateManyMutationInput,
    meta: RequestMeta,
    completedAt = new Date(),
  ): Promise<void> {
    await this.guarded(access.db, access.workspaceId, row, row.rowVersion, {
      ...extra,
      status: 'COMPLETED',
      completedAt,
      handledByUserId: access.userId,
      result,
    });
    await this.audit.record(
      {
        action: 'dsar.completed',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'dsar_request',
        targetId: row.id,
        metadata: { type: row.type, ...result },
      },
      meta,
      access.db,
    );
  }

  private async move(
    access: WorkspaceAccess,
    id: string,
    expectedVersion: number,
    event: DsarEvent,
    data: Prisma.DsarRequestUpdateManyMutationInput,
    meta: RequestMeta,
  ): Promise<DsarDetail> {
    const row = await this.load(access.db, access.workspaceId, id);
    const next = dsarTransition(row.status, event);
    if (!next) throw this.invalidTransition(row.status);
    await this.guarded(access.db, access.workspaceId, row, expectedVersion, {
      ...data,
      status: next,
    });
    await this.audit.record(
      {
        action: event === 'reject' ? 'dsar.rejected' : 'dsar.status_changed',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'dsar_request',
        targetId: id,
        metadata: { type: row.type, from: row.status, to: next },
      },
      meta,
    );
    return this.detail(access, id);
  }

  /** Optimistic update: the expected version and the status read must both still hold. */
  private async guarded(
    db: TenantClient,
    workspaceId: string,
    row: Pick<Row, 'id' | 'status'>,
    expectedVersion: number,
    data: Prisma.DsarRequestUpdateManyMutationInput,
  ): Promise<void> {
    const { count } = await db.dsarRequest.updateMany({
      where: { id: row.id, workspaceId, rowVersion: expectedVersion, status: row.status },
      data: { ...data, rowVersion: { increment: 1 } },
    });
    if (count === 0) throw staleVersion();
  }

  private async load(db: TenantClient, workspaceId: string, id: string): Promise<Row> {
    const row = await db.dsarRequest.findFirst({ where: { id, workspaceId }, select: rowSelect });
    if (!row) throw new DomainError('NOT_FOUND', 'This data request does not exist.');
    return row;
  }

  private invalidTransition(status: DsarStatus): DomainError {
    return dsarError(
      'CONFLICT',
      'DSAR_INVALID_TRANSITION',
      status === 'COMPLETED' || status === 'REJECTED'
        ? 'This request is already closed.'
        : 'Confirm the requester’s identity first.',
    );
  }

  private requireEmail(workspaceId: string, row: Row): string {
    const email = this.emailOf(workspaceId, row);
    if (!email) {
      throw dsarError(
        'CONFLICT',
        'DSAR_ADDRESS_CLEARED',
        'The address on this request was removed, so it cannot be used any more.',
      );
    }
    return email;
  }

  private aad(workspaceId: string, id: string) {
    return { workspaceId, rowId: id, field: ADDRESS_FIELD };
  }

  private emailOf(workspaceId: string, row: Pick<Row, 'id' | 'requesterEmailEncrypted'>) {
    return row.requesterEmailEncrypted
      ? this.crypto.decryptFromBytes(row.requesterEmailEncrypted, this.aad(workspaceId, row.id))
      : null;
  }

  private toItem(workspaceId: string, row: Row, email?: string | null): DsarItem {
    return {
      id: row.id,
      type: row.type,
      status: row.status,
      email: email === undefined ? this.emailOf(workspaceId, row) : email,
      receivedAt: row.receivedAt.toISOString(),
      dueAt: row.dueAt.toISOString(),
      completedAt: row.completedAt?.toISOString() ?? null,
      rejectedAt: row.rejectedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      rowVersion: row.rowVersion,
    };
  }

  /** `users` is not tenant-scoped: read by id only, ids taken from the workspace's own row. */
  private async userNames(ids: (string | null)[]): Promise<Map<string, string | null>> {
    const wanted = [...new Set(ids.filter((v): v is string => Boolean(v)))];
    if (!wanted.length) return new Map();
    const rows = await this.prisma.user.findMany({
      where: { id: { in: wanted } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((r) => [r.id, r.name]));
  }
}

function countsOf(value: Prisma.JsonValue): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((e): e is [string, number] => Number.isInteger(e[1])),
  );
}
