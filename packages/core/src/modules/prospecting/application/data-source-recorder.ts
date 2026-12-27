import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import type { ProvenanceRecord, ProvenanceSink } from '../../integrations/index.js';

/**
 * Records where data came from (ADR-0011): one `data_sources` row per provider acquisition,
 * written for ProviderCaller through the PROVENANCE_SINK port. Field-level `field_provenance`
 * rows are written by the discovery and enrichment code (P2.3+) in the same transaction as the
 * company and contact writes, pointing at this row.
 */
@Injectable()
export class DataSourceRecorder implements ProvenanceSink {
  constructor(private readonly prisma: PrismaService) {}

  async record(record: ProvenanceRecord): Promise<string> {
    const db = createTenantClient(this.prisma, record.workspaceId);
    const row = await db.dataSource.create({
      data: {
        workspaceId: record.workspaceId,
        type: record.type,
        provider: record.provider,
        providerConnectionId: record.providerConnectionId,
        backgroundJobId: record.backgroundJobId,
        lawfulBasis: record.lawfulBasis,
        retrievedAt: record.retrievedAt,
        costMicros: record.costMicros,
        actorUserId: record.actorUserId,
      },
      select: { id: true },
    });
    return row.id;
  }
}
