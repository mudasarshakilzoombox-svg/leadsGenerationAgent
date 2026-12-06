import { Injectable } from '@nestjs/common';
import {
  DomainCheckDetailsSchema,
  type SendingDomain,
  type SendingDomainList,
  type UpdateSendingDomainRequest,
  UpdateSendingDomainRequestSchema,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { consumerDomainProvider } from '../domain/index.js';
import { DomainDnsChecker } from './domain-dns-checker.js';

const CHECK_RULE = { scope: 'sending-domains:check', limit: 6, windowSeconds: 60 };

const domainSelect = {
  id: true,
  domain: true,
  spfStatus: true,
  dkimStatus: true,
  dmarcStatus: true,
  mxStatus: true,
  dmarcPolicy: true,
  dkimSelectors: true,
  checkDetails: true,
  lastCheckedAt: true,
  inboxConnections: { where: { deletedAt: null }, select: { ownerUserId: true } },
} satisfies Prisma.SendingDomainSelect;

type DomainRow = Prisma.SendingDomainGetPayload<{ select: typeof domainSelect }>;

const notFound = () => new DomainError('NOT_FOUND', 'Sending domain not found.');

/**
 * Sending-domain health (PRD MBX-04): list, "Re-check" (inline, rate limited) and extra DKIM
 * selectors. Only domains with a connected mailbox are listed.
 */
@Injectable()
export class SendingDomainsService {
  constructor(
    private readonly checker: DomainDnsChecker,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
  ) {}

  async list(access: WorkspaceAccess): Promise<SendingDomainList> {
    const rows = await access.db.sendingDomain.findMany({
      where: { inboxConnections: { some: { deletedAt: null } } },
      select: domainSelect,
      orderBy: { domain: 'asc' },
    });
    return { items: rows.map((r) => this.toDomain(access, r)) };
  }

  /** MBX-04 AC2: on-demand check. Mailbox owners may re-check their own domain. */
  async recheck(
    access: WorkspaceAccess,
    sendingDomainId: string,
    meta: RequestMeta,
  ): Promise<SendingDomain> {
    const row = await this.find(access, sendingDomainId);
    if (!this.canCheck(access, row)) {
      throw new DomainError('PERMISSION_DENIED', 'Only Admins and mailbox owners can re-check.');
    }
    await this.limiter.consume(
      CHECK_RULE,
      row.id,
      'This domain was checked several times in the last minute. DNS changes can take a while; try again shortly.',
    );
    await this.checker.check(access.db, access.workspaceId, row.id);
    await this.audit.record(
      {
        action: 'sending_domain.checked',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'sending_domain',
        targetId: row.id,
      },
      meta,
    );
    return this.toDomain(access, await this.find(access, row.id));
  }

  /** Extra DKIM selectors to check (07 §9), then a fresh check. */
  async update(
    access: WorkspaceAccess,
    sendingDomainId: string,
    input: UpdateSendingDomainRequest,
    meta: RequestMeta,
  ): Promise<SendingDomain> {
    const req = UpdateSendingDomainRequestSchema.parse(input);
    const row = await this.find(access, sendingDomainId);
    const selectors = [...new Set(req.dkimSelectors)];
    await access.db.$transaction(async (tx) => {
      await tx.sendingDomain.updateMany({
        where: { id: row.id, workspaceId: access.workspaceId },
        data: { dkimSelectors: selectors },
      });
      await this.audit.record(
        {
          action: 'sending_domain.updated',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'sending_domain',
          targetId: row.id,
          metadata: { dkimSelectors: selectors.join(',') },
        },
        meta,
        tx,
      );
    });
    await this.checker.check(access.db, access.workspaceId, row.id);
    return this.toDomain(access, await this.find(access, row.id));
  }

  private async find(access: WorkspaceAccess, id: string): Promise<DomainRow> {
    const row = await access.db.sendingDomain.findFirst({
      where: { id, workspaceId: access.workspaceId },
      select: domainSelect,
    });
    if (!row) throw notFound();
    return row;
  }

  private canCheck(access: WorkspaceAccess, row: DomainRow): boolean {
    if (access.can('sending_domains.manage')) return true;
    return (
      access.can('mailboxes.connect_own') &&
      row.inboxConnections.some((m) => m.ownerUserId === access.userId)
    );
  }

  private toDomain(access: WorkspaceAccess, row: DomainRow): SendingDomain {
    const parsed = DomainCheckDetailsSchema.safeParse(row.checkDetails);
    const details = parsed.success ? parsed.data : null;
    return {
      id: row.id,
      domain: row.domain,
      managedBy: details?.managedBy ?? consumerDomainProvider(row.domain),
      spfStatus: row.spfStatus,
      dkimStatus: row.dkimStatus,
      dmarcStatus: row.dmarcStatus,
      mxStatus: row.mxStatus,
      dmarcPolicy: row.dmarcPolicy,
      dkimSelectors: row.dkimSelectors,
      details,
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
      readyToSend:
        row.spfStatus === 'PASS' && row.dkimStatus === 'PASS' && row.dmarcStatus === 'PASS',
      mailboxCount: row.inboxConnections.length,
      canCheck: this.canCheck(access, row),
    };
  }
}
