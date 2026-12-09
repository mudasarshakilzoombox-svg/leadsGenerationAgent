import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { createTenantClient, type TenantTx } from '../../../tenancy/tenant-client.js';
import { AuditService } from '../../audit/index.js';
import { ErasureJournal } from './erasure-journal.js';
import { type ErasureCounts, ErasureService } from './erasure.js';

export interface ReapplyOptions {
  since: Date;
  until?: Date;
  /** Only this workspace's entries. */
  workspaceId?: string;
}

export interface ReapplyReport {
  /** Journal lines read in the window (after the workspace filter). */
  entries: number;
  /** Distinct (workspace, hash) pairs erased again. */
  reapplied: number;
  /** Pairs skipped because the workspace no longer exists. */
  skippedWorkspaces: number;
  counts: ErasureCounts;
}

/**
 * `compliance:reapply-erasures` (ADR-0059, 13-backup-recovery §7): after a database restore,
 * erases again every person whose erasure was completed since the backup was taken. The
 * journal is read from the file store, outside the restored database, and holds only the
 * workspace, the address hash and the request id. Re-applying is idempotent: a person already
 * erased resolves to nothing and only the hash-only suppression is (re)written.
 */
@Injectable()
export class ErasureReapplyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly erasure: ErasureService,
    private readonly journal: ErasureJournal,
    private readonly audit: AuditService,
  ) {}

  async reapply(options: ReapplyOptions): Promise<ReapplyReport> {
    const seen = new Set<string>();
    const report: ReapplyReport = { entries: 0, reapplied: 0, skippedWorkspaces: 0, counts: {} };
    const workspaces = new Map<string, boolean>();
    for await (const entry of this.journal.read(options.since, options.until)) {
      if (options.workspaceId && entry.workspaceId !== options.workspaceId) continue;
      report.entries += 1;
      const key = `${entry.workspaceId}:${entry.emailHash}`;
      if (seen.has(key)) continue;
      seen.add(key);

      let exists = workspaces.get(entry.workspaceId);
      if (exists === undefined) {
        exists = (await this.prisma.workspace.count({ where: { id: entry.workspaceId } })) > 0;
        workspaces.set(entry.workspaceId, exists);
      }
      if (!exists) {
        report.skippedWorkspaces += 1;
        continue;
      }

      const db = createTenantClient(this.prisma, entry.workspaceId);
      const counts = await db.$transaction(
        async (tx: TenantTx) => {
          const subject = await this.erasure.resolve(tx, {
            workspaceId: entry.workspaceId,
            emailHash: Uint8Array.from(Buffer.from(entry.emailHash, 'hex')),
            requestId: entry.requestId,
          });
          const result = await this.erasure.erase(tx, subject);
          await this.audit.record(
            {
              action: 'dsar.erasure_reapplied',
              workspaceId: entry.workspaceId,
              actorType: 'SYSTEM',
              targetType: 'dsar_request',
              ...(entry.requestId ? { targetId: entry.requestId } : {}),
              metadata: { ...result },
            },
            {},
            tx,
          );
          return result;
        },
        { maxWait: 15_000, timeout: 120_000 },
      );
      report.reapplied += 1;
      for (const [k, v] of Object.entries(counts)) report.counts[k] = (report.counts[k] ?? 0) + v;
    }
    return report;
  }
}
