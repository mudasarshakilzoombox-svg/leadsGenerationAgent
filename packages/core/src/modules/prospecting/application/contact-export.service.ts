import { Injectable } from '@nestjs/common';
import { CONTACT_EXPORT_COLUMNS, type ContactExportRequest } from '@lga/contracts';
import type { Prisma } from '../../../generated/prisma/client.js';
import {
  keysetAfter,
  keysetOrderBy,
  type SortCursor,
} from '../../../platform/pagination/cursor.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import type { RequestMeta } from '../../audit/index.js';
import { contactSort, contactWhere } from '../../prospects/index.js';
import { CsvExporter, type CsvFile } from './csv-export.js';

const PAGE = 1000;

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
 * Contacts CSV export (ANA-08 pulled forward for contacts, ADR-0049): the active contacts that
 * match the grid's filters, through CsvExporter. The audit entry has the filter names only.
 */
@Injectable()
export class ContactExportService {
  constructor(private readonly csv: CsvExporter) {}

  async export(
    access: WorkspaceAccess,
    filters: ContactExportRequest,
    meta: RequestMeta,
  ): Promise<CsvFile> {
    const where = contactWhere({ ...filters, deleted: false });
    const filterNames = Object.entries(filters)
      .filter(([key, value]) => key !== 'sort' && value !== undefined)
      .map(([key]) => key)
      .sort();
    const sort = contactSort(filters.sort);
    const db = access.db;
    return this.csv.export(
      access,
      {
        kind: 'contacts',
        audit: {
          action: 'contacts.exported',
          targetType: 'contact',
          // Filter names only: a search term can be a person's name.
          metadata: { filters: filterNames.join(','), sort: filters.sort },
        },
        count: () => db.contact.count({ where }),
        columns: CONTACT_EXPORT_COLUMNS,
        pages: async function* () {
          let position: SortCursor | undefined;
          for (;;) {
            const rows = await db.contact.findMany({
              where: { AND: [where, keysetAfter(sort, position)] },
              select: exportSelect,
              orderBy: keysetOrderBy(sort) as Prisma.ContactOrderByWithRelationInput[],
              take: PAGE,
            });
            yield rows.map(rowValues);
            if (rows.length < PAGE) return;
            const last = rows[rows.length - 1]!;
            const k = sort.field === 'fullName' ? last.fullName : last.createdAt.toISOString();
            position = { s: sort.key, k, id: last.id };
          }
        },
      },
      meta,
    );
  }
}
