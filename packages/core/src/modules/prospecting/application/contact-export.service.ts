import { Readable } from 'node:stream';
import { Injectable } from '@nestjs/common';
import {
  CONTACT_EXPORT_COLUMNS,
  type ContactExportRequest,
  EXPORT_LIMIT_PER_HOUR,
} from '@lga/contracts';
import type { Prisma } from '../../../generated/prisma/client.js';
import {
  keysetAfter,
  keysetOrderBy,
  type SortCursor,
} from '../../../platform/pagination/cursor.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { contactSort, contactWhere } from '../../prospects/index.js';
import { csvLine } from '../domain/index.js';

const EXPORT_LIMIT = {
  scope: 'ws:contacts-export',
  limit: EXPORT_LIMIT_PER_HOUR,
  windowSeconds: 60 * 60,
} as const;
const PAGE = 1000;
const BOM = String.fromCharCode(0xfeff);

const exportSelect = {
  id: true,
  firstName: true,
  lastName: true,
  fullName: true,
  email: true,
  emailStatus: true,
  title: true,
  seniority: true,
  country: true,
  linkedinUrl: true,
  status: true,
  source: true,
  lawfulBasis: true,
  createdAt: true,
  company: { select: { name: true, domain: true } },
} satisfies Prisma.ContactSelect;

type ExportRow = Prisma.ContactGetPayload<{ select: typeof exportSelect }>;

const rowValues = (c: ExportRow) => [
  c.firstName ?? '',
  c.lastName ?? '',
  c.fullName ?? '',
  c.email ?? '',
  c.emailStatus,
  c.title ?? '',
  c.seniority === 'UNKNOWN' ? '' : c.seniority,
  c.company?.name ?? '',
  c.company?.domain ?? '',
  c.country ?? '',
  c.linkedinUrl ?? '',
  c.status,
  c.source,
  c.lawfulBasis,
  c.createdAt.toISOString(),
];

/**
 * Contacts CSV export (ANA-08 pulled forward for contacts, ADR-0049): Owners and Admins after a
 * recent re-auth (the controller), 10 per hour, audited before the first byte with the match
 * count and the filter names. Streamed page by page with formula-escaped cells; no file is kept.
 */
@Injectable()
export class ContactExportService {
  constructor(
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
  ) {}

  async export(
    access: WorkspaceAccess,
    filters: ContactExportRequest,
    meta: RequestMeta,
  ): Promise<{ fileName: string; count: number; stream: Readable }> {
    await this.limiter.consume(
      EXPORT_LIMIT,
      access.workspaceId,
      'You have exported contacts 10 times in the last hour. Try again later.',
    );
    const where = contactWhere({ ...filters, deleted: false });
    const count = await access.db.contact.count({ where });
    const filterNames = Object.entries(filters)
      .filter(([key, value]) => key !== 'sort' && value !== undefined)
      .map(([key]) => key)
      .sort();
    await this.audit.record(
      {
        action: 'contacts.exported',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'contact',
        // Filter names only: a search term can be a person's name.
        metadata: { count, filters: filterNames.join(','), sort: filters.sort },
      },
      meta,
      access.db,
    );
    const sort = contactSort(filters.sort);
    const db = access.db;
    async function* lines(): AsyncGenerator<string> {
      // A BOM so spreadsheet apps read the file as UTF-8.
      yield `${BOM}${csvLine([...CONTACT_EXPORT_COLUMNS])}`;
      let position: SortCursor | undefined;
      for (;;) {
        const rows = await db.contact.findMany({
          where: { AND: [where, keysetAfter(sort, position)] },
          select: exportSelect,
          orderBy: keysetOrderBy(sort) as Prisma.ContactOrderByWithRelationInput[],
          take: PAGE,
        });
        if (rows.length === 0) return;
        yield rows.map((r) => csvLine(rowValues(r))).join('');
        if (rows.length < PAGE) return;
        const last = rows[rows.length - 1]!;
        const k = sort.field === 'fullName' ? last.fullName : last.createdAt.toISOString();
        position = { s: sort.key, k, id: last.id };
      }
    }
    const day = new Date().toISOString().slice(0, 10);
    return { fileName: `contacts-${day}.csv`, count, stream: Readable.from(lines()) };
  }
}
