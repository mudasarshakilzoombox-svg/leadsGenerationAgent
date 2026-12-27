import { Inject, Injectable } from '@nestjs/common';
import type { DiscoveryRun, DiscoveryRunPage, DiscoveryRunQuery } from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { ApiEnv } from '../../../config/env.js';
import { DomainError } from '../../../errors/domain-error.js';
import { afterDesc, decodeCursor, pageOf } from '../../../platform/pagination/cursor.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { discoveryRunSelect, toDiscoveryRun } from './discovery-mapper.js';

/** Discovery runs read model (DISC-03): one run (polled for progress) and the run history. */
@Injectable()
export class DiscoveryQueries {
  constructor(@Inject(APP_CONFIG) private readonly env: Pick<ApiEnv, 'SESSION_PEPPER'>) {}

  async get(access: WorkspaceAccess, runId: string): Promise<DiscoveryRun> {
    const row = await access.db.discoveryRun.findFirst({
      where: { id: runId, workspaceId: access.workspaceId },
      select: discoveryRunSelect,
    });
    if (!row) throw new DomainError('NOT_FOUND', 'Discovery run not found.');
    return toDiscoveryRun(row);
  }

  /** Started runs only (drafts that were never started are not history). */
  async list(access: WorkspaceAccess, query: DiscoveryRunQuery): Promise<DiscoveryRunPage> {
    const position = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const rows = await access.db.discoveryRun.findMany({
      where: {
        workspaceId: access.workspaceId,
        status: { notIn: ['PLANNED', 'AWAITING_CONFIRMATION'] },
        ...afterDesc('createdAt', position),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: discoveryRunSelect,
    });
    const page = pageOf(rows, query.limit, (r) => r.createdAt, this.env.SESSION_PEPPER);
    return { data: page.rows.map(toDiscoveryRun), nextCursor: page.nextCursor };
  }
}
