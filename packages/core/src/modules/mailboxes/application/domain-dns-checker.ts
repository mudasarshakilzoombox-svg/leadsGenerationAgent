import { Inject, Injectable } from '@nestjs/common';
import { type DomainCheckDetails, MAILBOX_PRESETS, type MailboxPresetKey } from '@lga/contracts';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { MailboxCredentials } from '../../integrations/index.js';
import {
  consumerDomainProvider,
  dkimSelectorsToCheck,
  evaluateDkim,
  evaluateDmarc,
  evaluateMx,
  evaluateSpf,
  isSpfRecord,
  managedResult,
  presetForHosts,
  SPF_LOOKUP_LIMIT,
  spfLookups,
} from '../domain/index.js';
import { MAIL_DNS_RESOLVER, type MailDnsResolver } from '../infrastructure/mail-dns-resolver.js';

type Client = Pick<TenantTx, 'sendingDomain' | 'inboxConnection' | 'providerConnection'>;

/** Most include/redirect domains fetched while counting SPF lookups (the limit is 10). */
const MAX_SPF_FETCHES = SPF_LOOKUP_LIMIT + 2;

export interface DomainCheckOutcome {
  details: DomainCheckDetails;
  dmarcPolicy: string | null;
  checkedAt: Date;
}

/**
 * Checks SPF, DKIM, DMARC and MX for one sending domain and stores the result (PRD MBX-04,
 * 07 §9). Used inline by "Re-check" in the API and by the `domain.dns-check` job.
 */
@Injectable()
export class DomainDnsChecker {
  constructor(
    @Inject(MAIL_DNS_RESOLVER) private readonly dns: MailDnsResolver,
    private readonly credentials: MailboxCredentials,
  ) {}

  /** Returns null when the domain does not exist in this workspace. */
  async check(
    db: Client,
    workspaceId: string,
    sendingDomainId: string,
  ): Promise<DomainCheckOutcome | null> {
    const row = await db.sendingDomain.findFirst({
      where: { id: sendingDomainId, workspaceId },
      select: { id: true, domain: true, dkimSelectors: true },
    });
    if (!row) return null;
    const preset = await this.presetOf(db, workspaceId, row.id);
    const details = await this.evaluate(row.domain, preset, row.dkimSelectors);
    const checkedAt = new Date();
    const dmarcPolicy = details.managedBy ? null : policyOf(details);
    await db.sendingDomain.updateMany({
      where: { id: row.id, workspaceId },
      data: {
        spfStatus: details.spf.status,
        dkimStatus: details.dkim.status,
        dmarcStatus: details.dmarc.status,
        mxStatus: details.mx.status,
        dmarcPolicy,
        checkDetails: details as unknown as Prisma.InputJsonValue,
        lastCheckedAt: checkedAt,
      },
    });
    return { details, dmarcPolicy, checkedAt };
  }

  /** The preset of the domain's mailboxes, for the SPF include and DKIM selectors. */
  private async presetOf(
    db: Client,
    workspaceId: string,
    sendingDomainId: string,
  ): Promise<MailboxPresetKey | null> {
    const mailboxes = await db.inboxConnection.findMany({
      where: { workspaceId, sendingDomainId, deletedAt: null, providerConnectionId: { not: null } },
      select: { providerConnectionId: true, provider: true },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    // OAuth mailboxes (ADR-0054): Google Workspace and Microsoft 365 sign with their own keys.
    for (const m of mailboxes) {
      if (m.provider === 'GOOGLE') return 'gmail';
      if (m.provider === 'MICROSOFT') return 'outlook_com';
    }
    const configs = await this.credentials.describe(
      db,
      workspaceId,
      mailboxes.map((m) => m.providerConnectionId!),
    );
    for (const config of configs.values()) {
      if (!config) continue;
      if (config.preset !== 'generic') return config.preset;
      const guessed = presetForHosts(config.smtp.host);
      if (guessed) return guessed;
    }
    return null;
  }

  async evaluate(
    domain: string,
    preset: MailboxPresetKey | null,
    userSelectors: readonly string[],
  ): Promise<DomainCheckDetails> {
    const managedBy = consumerDomainProvider(domain);
    if (managedBy) {
      return {
        managedBy,
        preset,
        spf: managedResult(managedBy),
        dkim: { ...managedResult(managedBy), selector: null },
        dmarc: managedResult(managedBy),
        mx: managedResult(managedBy),
        schemaVersion: 1,
      };
    }
    const selectors = dkimSelectorsToCheck(preset, userSelectors);
    const [apexTxt, dmarcTxt, mx, dkim] = await Promise.all([
      this.dns.txt(domain),
      this.dns.txt(`_dmarc.${domain}`),
      this.dns.mx(domain),
      Promise.all(
        selectors.map(async (selector) => ({
          selector,
          txt: await this.dns.txt(`${selector}._domainkey.${domain}`),
        })),
      ),
    ]);
    const spfRecords = apexTxt?.filter(isSpfRecord) ?? [];
    const walk = spfRecords.length === 1 ? await this.walkSpf(spfRecords[0]!) : null;
    const expectedInclude = preset ? MAILBOX_PRESETS[preset].spfInclude : null;
    return {
      managedBy: null,
      preset,
      spf: evaluateSpf({
        txt: apexTxt,
        lookups: walk?.lookups ?? 0,
        reached: walk?.reached ?? new Set(),
        expectedInclude,
      }),
      dkim: evaluateDkim(dkim),
      dmarc: evaluateDmarc(dmarcTxt),
      mx: evaluateMx(mx),
      schemaVersion: 1,
    };
  }

  /** Counts DNS lookups across the include tree (RFC 7208 §4.6.4), level by level. */
  private async walkSpf(record: string): Promise<{ lookups: number; reached: Set<string> }> {
    const root = spfLookups(record);
    let lookups = root.cost;
    const reached = new Set<string>();
    let frontier = root.follow;
    let fetches = 0;
    while (frontier.length > 0 && fetches < MAX_SPF_FETCHES && lookups <= SPF_LOOKUP_LIMIT) {
      const next: string[] = [];
      const batch = frontier.filter((d) => !reached.has(d)).slice(0, MAX_SPF_FETCHES - fetches);
      batch.forEach((d) => reached.add(d));
      fetches += batch.length;
      const answers = await Promise.all(batch.map((d) => this.dns.txt(d)));
      for (const txt of answers) {
        const spf = txt?.filter(isSpfRecord) ?? [];
        if (spf.length !== 1) continue;
        const inner = spfLookups(spf[0]!);
        lookups += inner.cost;
        next.push(...inner.follow);
      }
      frontier = next;
    }
    return { lookups, reached };
  }
}

function policyOf(details: DomainCheckDetails): string | null {
  const record = details.dmarc.found[0] ?? '';
  const match = /(?:^|;)\s*p\s*=\s*(none|quarantine|reject)\s*(?:;|$)/i.exec(record);
  return match ? match[1]!.toLowerCase() : null;
}
