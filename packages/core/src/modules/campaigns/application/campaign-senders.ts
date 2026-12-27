import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { effectiveDailyLimit, parseRampUp } from '../../mailboxes/index.js';
import type { LaunchSender } from '../domain/index.js';

/**
 * A campaign's sender mailboxes with today's effective limit and their sending domain's DNS
 * results (CAM-07, APR-03). A deleted mailbox counts as disconnected.
 */
export async function campaignSenders(
  db: Pick<TenantTx, 'campaignMailbox' | 'sendingDomain'>,
  workspaceId: string,
  campaignId: string,
  now: Date = new Date(),
): Promise<Array<LaunchSender & { id: string; weight: number }>> {
  const rows = await db.campaignMailbox.findMany({
    where: { workspaceId, campaignId },
    orderBy: { createdAt: 'asc' },
    select: {
      weight: true,
      inboxConnection: {
        select: {
          id: true,
          status: true,
          dailyLimit: true,
          rampUp: true,
          deletedAt: true,
          sendingDomainId: true,
        },
      },
    },
  });
  const domainIds = [
    ...new Set(
      rows.flatMap((r) =>
        r.inboxConnection.sendingDomainId ? [r.inboxConnection.sendingDomainId] : [],
      ),
    ),
  ];
  const domains = domainIds.length
    ? await db.sendingDomain.findMany({
        where: { workspaceId, id: { in: domainIds } },
        select: {
          id: true,
          spfStatus: true,
          dkimStatus: true,
          dmarcStatus: true,
          dmarcPolicy: true,
        },
      })
    : [];
  const byId = new Map(domains.map((d) => [d.id, d]));
  return rows.map((r) => {
    const box = r.inboxConnection;
    const domain = box.sendingDomainId ? byId.get(box.sendingDomainId) : undefined;
    return {
      id: box.id,
      weight: r.weight,
      status: box.deletedAt ? 'DISCONNECTED' : box.status,
      dailyLimit: effectiveDailyLimit(box.dailyLimit, parseRampUp(box.rampUp), now).limit,
      // No sending domain row: a consumer domain managed by the provider (ADR-0053).
      domain: domain
        ? {
            spf: domain.spfStatus,
            dkim: domain.dkimStatus,
            dmarc: domain.dmarcStatus,
            dmarcPolicy: domain.dmarcPolicy,
          }
        : null,
    };
  });
}
