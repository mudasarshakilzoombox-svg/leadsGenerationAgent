import { Readable } from 'node:stream';
import { Injectable } from '@nestjs/common';
import { type AuditAction, EXPORT_LIMIT_PER_HOUR } from '@lga/contracts';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { csvLine } from '../domain/index.js';

const BOM = String.fromCharCode(0xfeff);

export interface CsvFile {
  fileName: string;
  count: number;
  stream: Readable;
}

export interface CsvExportSpec {
  /** Plural noun, also the file and limit name: `contacts`, `leads`, `campaign-results`. */
  kind: string;
  audit: { action: AuditAction; targetType: string; metadata?: Record<string, string | number> };
  /** Rows that will be written, for the audit entry and the message in the app. */
  count: () => Promise<number>;
  columns: readonly string[];
  /** Pages of rows, read while the file is sent. */
  pages: () => AsyncIterable<ReadonlyArray<ReadonlyArray<string | number>>>;
}

/**
 * The one way data leaves as CSV (ANA-08, ADR-0049, ADR-0068): 10 per workspace, kind and hour,
 * audited before the first byte, streamed page by page with formula-escaped cells (TM-08). No
 * file is kept. Role and recent re-auth are checked by the controller.
 */
@Injectable()
export class CsvExporter {
  constructor(
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
  ) {}

  async export(access: WorkspaceAccess, spec: CsvExportSpec, meta: RequestMeta): Promise<CsvFile> {
    await this.limiter.consume(
      {
        scope: `ws:${spec.kind}-export`,
        limit: EXPORT_LIMIT_PER_HOUR,
        windowSeconds: 60 * 60,
      },
      access.workspaceId,
      `You have exported ${spec.kind.replace('-', ' ')} ${EXPORT_LIMIT_PER_HOUR} times in the last hour. Try again later.`,
    );
    const count = await spec.count();
    await this.audit.record(
      {
        action: spec.audit.action,
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: spec.audit.targetType,
        metadata: { count, ...spec.audit.metadata },
      },
      meta,
      access.db,
    );
    async function* lines(): AsyncGenerator<string> {
      // A BOM so spreadsheet apps read the file as UTF-8.
      yield `${BOM}${csvLine([...spec.columns])}`;
      for await (const page of spec.pages()) if (page.length) yield page.map(csvLine).join('');
    }
    const day = new Date().toISOString().slice(0, 10);
    return { fileName: `${spec.kind}-${day}.csv`, count, stream: Readable.from(lines()) };
  }
}
