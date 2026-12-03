import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { domainAndParents, normalizeDomain, suppressionEmailHash } from '../domain/index.js';

export interface SuppressionCheck {
  /** Normalised domains (as given) that are suppressed, directly or through a parent domain. */
  domains: Set<string>;
  /** Addresses (as given) whose hash or domain is suppressed. */
  emails: Set<string>;
}

/**
 * Read side of the suppression list (CMP-01, ADR-0013, ADR-0047): answers "is this address or
 * domain suppressed in this workspace?" for admission checks (discovery now, import and
 * enrollment later). Addresses are matched by `email_hash`, never by plain text, so hashed-only
 * suppressions after an erasure still apply. Writes and the suppression UI arrive with CMP-01.
 */
@Injectable()
export class SuppressionChecker {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly env: Pick<BaseServerEnv, 'EMAIL_HASH_PEPPER'>,
  ) {}

  hashOf(email: string): Uint8Array<ArrayBuffer> {
    return suppressionEmailHash(email, this.env.EMAIL_HASH_PEPPER);
  }

  async check(
    workspaceId: string,
    input: { emails?: readonly string[]; domains?: readonly string[] },
  ): Promise<SuppressionCheck> {
    const emails = [...new Set(input.emails ?? [])];
    const domains = [...new Set([...(input.domains ?? []), ...emails].map(normalizeDomain))];
    const candidates = [...new Set(domains.flatMap(domainAndParents))];
    const hashes = new Map(emails.map((e) => [Buffer.from(this.hashOf(e)).toString('hex'), e]));
    if (candidates.length === 0 && hashes.size === 0)
      return { domains: new Set(), emails: new Set() };

    const db = createTenantClient(this.prisma, workspaceId);
    const rows = await db.suppression.findMany({
      where: {
        workspaceId,
        OR: [
          ...(candidates.length ? [{ domain: { in: candidates } }] : []),
          ...(hashes.size
            ? [
                {
                  emailHash: {
                    in: [...hashes.keys()].map((h) => Uint8Array.from(Buffer.from(h, 'hex'))),
                  },
                },
              ]
            : []),
        ],
      },
      select: { domain: true, emailHash: true },
    });
    const suppressedDomains = new Set(rows.flatMap((r) => (r.domain ? [r.domain] : [])));
    const hit = (domain: string) => domainAndParents(domain).some((d) => suppressedDomains.has(d));

    const result: SuppressionCheck = { domains: new Set(), emails: new Set() };
    for (const d of domains) if (hit(d)) result.domains.add(d);
    for (const row of rows) {
      if (!row.emailHash) continue;
      const email = hashes.get(Buffer.from(row.emailHash).toString('hex'));
      if (email) result.emails.add(email);
    }
    for (const e of emails) if (hit(normalizeDomain(e))) result.emails.add(e);
    return result;
  }
}
