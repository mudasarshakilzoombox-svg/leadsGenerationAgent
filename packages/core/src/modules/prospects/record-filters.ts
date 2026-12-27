// Allowlisted filters, search and sorts for the Companies and Contacts grids (PRD DISC-05,
// ADR-0049). Pure: builds Prisma `where` / `orderBy` fragments from validated queries.
import type { CompanyListQuery, ContactListQuery, RecordSort } from '@lga/contracts';
import type { Prisma } from '../../generated/prisma/client.js';
import type { SortSpec } from '../../platform/pagination/cursor.js';

/** Escapes LIKE wildcards: Prisma's `contains` passes `%` and `_` through to ILIKE. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const contains = (q: string) => ({ contains: escapeLike(q), mode: 'insensitive' as const });

const SORTS = {
  contacts: {
    '-createdAt': { key: '-createdAt', field: 'createdAt', dir: 'desc', kind: 'date' },
    createdAt: { key: 'createdAt', field: 'createdAt', dir: 'asc', kind: 'date' },
    name: { key: 'name', field: 'fullName', dir: 'asc', kind: 'text', nullable: true },
    '-name': { key: '-name', field: 'fullName', dir: 'desc', kind: 'text', nullable: true },
  },
  companies: {
    '-createdAt': { key: '-createdAt', field: 'createdAt', dir: 'desc', kind: 'date' },
    createdAt: { key: 'createdAt', field: 'createdAt', dir: 'asc', kind: 'date' },
    name: { key: 'name', field: 'name', dir: 'asc', kind: 'text' },
    '-name': { key: '-name', field: 'name', dir: 'desc', kind: 'text' },
  },
} as const satisfies Record<'contacts' | 'companies', Record<RecordSort, SortSpec>>;

export const contactSort = (sort: RecordSort): SortSpec => SORTS.contacts[sort];
export const companySort = (sort: RecordSort): SortSpec => SORTS.companies[sort];

const DAY_MS = 24 * 60 * 60 * 1000;

/** Inclusive UTC day range on `createdAt`. */
function createdRange(from: string | undefined, to: string | undefined) {
  if (!from && !to) return {};
  return {
    createdAt: {
      ...(from ? { gte: new Date(`${from}T00:00:00.000Z`) } : {}),
      ...(to ? { lt: new Date(new Date(`${to}T00:00:00.000Z`).getTime() + DAY_MS) } : {}),
    },
  };
}

/** Active records, or the "Recently deleted" view (deleted ones only). */
const deletedState = (deleted: boolean | undefined) =>
  deleted ? { deletedAt: { not: null } } : { deletedAt: null };

export type ContactFilters = Omit<ContactListQuery, 'limit' | 'cursor' | 'sort'>;
export type CompanyFilters = Omit<CompanyListQuery, 'limit' | 'cursor' | 'sort'>;

export function contactWhere(query: ContactFilters): Prisma.ContactWhereInput {
  const and: Prisma.ContactWhereInput[] = [deletedState(query.deleted)];
  if (query.q) {
    and.push({
      OR: [
        { fullName: contains(query.q) },
        { email: contains(query.q) },
        { title: contains(query.q) },
      ],
    });
  }
  if (query.emailStatus) and.push({ emailStatus: { in: query.emailStatus } });
  if (query.status) and.push({ status: query.status });
  if (query.source) and.push({ source: { in: query.source } });
  if (query.country) and.push({ country: { in: query.country } });
  if (query.seniority) and.push({ seniority: { in: query.seniority } });
  if (query.companyId) and.push({ companyId: query.companyId });
  if (query.industry || query.employeeRange) {
    and.push({
      company: {
        ...(query.industry ? { industry: { in: query.industry } } : {}),
        ...(query.employeeRange ? { employeeRange: { in: query.employeeRange } } : {}),
      },
    });
  }
  if (query.icpId || query.tier) {
    and.push({
      leads: {
        some: {
          ...(query.icpId ? { icpId: query.icpId } : {}),
          ...(query.tier ? { tier: { in: query.tier } } : {}),
        },
      },
    });
  }
  const range = createdRange(query.createdFrom, query.createdTo);
  if (range.createdAt) and.push(range);
  return { AND: and };
}

export function companyWhere(query: CompanyFilters): Prisma.CompanyWhereInput {
  const and: Prisma.CompanyWhereInput[] = [deletedState(query.deleted)];
  if (query.q) and.push({ OR: [{ name: contains(query.q) }, { domain: contains(query.q) }] });
  if (query.industry) and.push({ industry: { in: query.industry } });
  if (query.employeeRange) and.push({ employeeRange: { in: query.employeeRange } });
  if (query.hqCountry) and.push({ hqCountry: { in: query.hqCountry } });
  if (query.status) and.push({ status: query.status });
  const range = createdRange(query.createdFrom, query.createdTo);
  if (range.createdAt) and.push(range);
  return { AND: and };
}
