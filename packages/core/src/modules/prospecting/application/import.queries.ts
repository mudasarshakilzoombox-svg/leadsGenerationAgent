import { Inject, Injectable } from '@nestjs/common';
import type { ImportBatch, ImportPage, ImportQuery } from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { ApiEnv } from '../../../config/env.js';
import { DomainError } from '../../../errors/domain-error.js';
import { afterDesc, decodeCursor, pageOf } from '../../../platform/pagination/cursor.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { importSelect, type ImportBatchRow, toImportBatch } from './import-mapper.js';

/** CSV imports read model (DISC-04): one import (polled for progress) and the import history. */
@Injectable()
export class ImportQueries {
  constructor(@Inject(APP_CONFIG) private readonly env: Pick<ApiEnv, 'SESSION_PEPPER'>) {}

  async row(access: WorkspaceAccess, importId: string): Promise<ImportBatchRow> {
    const row = await access.db.importBatch.findFirst({
      where: { id: importId, workspaceId: access.workspaceId },
      select: importSelect,
    });
    if (!row) throw new DomainError('NOT_FOUND', 'Import not found.');
    return row;
  }

  async get(access: WorkspaceAccess, importId: string): Promise<ImportBatch> {
    return toImportBatch(await this.row(access, importId));
  }

  /** Started imports only (uploads still being mapped are not history). */
  async list(access: WorkspaceAccess, query: ImportQuery): Promise<ImportPage> {
    const position = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const rows = await access.db.importBatch.findMany({
      where: {
        workspaceId: access.workspaceId,
        status: { in: ['QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED'] },
        ...afterDesc('createdAt', position),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: importSelect,
    });
    const page = pageOf(rows, query.limit, (r) => r.createdAt, this.env.SESSION_PEPPER);
    return { data: page.rows.map(toImportBatch), nextCursor: page.nextCursor };
  }
}
