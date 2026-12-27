import { CompanyListQuerySchema, ContactListQuerySchema } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  companySort,
  companyWhere,
  contactSort,
  contactWhere,
  escapeLike,
} from './record-filters.js';

describe('record grid filters (PRD DISC-05, ADR-0049)', () => {
  it('escapes LIKE wildcards so a search for % or _ is literal', () => {
    expect(escapeLike('50%_off\\')).toBe('50\\%\\_off\\\\');
  });

  it('parses flat multi-value params and drops duplicates', () => {
    const q = ContactListQuerySchema.parse({
      country: ['DE', 'FR', 'DE'],
      emailStatus: 'VALID,INVALID',
      deleted: 'true',
    });
    expect(q.country).toEqual(['DE', 'FR']);
    expect(q.emailStatus).toEqual(['VALID', 'INVALID']);
    expect(q.deleted).toBe(true);
    expect(q.sort).toBe('-createdAt');
  });

  it('rejects values outside the allowlists', () => {
    expect(ContactListQuerySchema.safeParse({ country: 'XX' }).success).toBe(false);
    expect(ContactListQuerySchema.safeParse({ sort: 'email' }).success).toBe(false);
    expect(CompanyListQuerySchema.safeParse({ industry: 'Made up' }).success).toBe(false);
    expect(ContactListQuerySchema.safeParse({ emailStatus: Array(51).fill('VALID') }).success).toBe(
      true, // deduplicated to one value before the max check
    );
  });

  it('builds the contact where clause from every filter', () => {
    const q = ContactListQuerySchema.parse({
      q: 'ana_',
      emailStatus: 'VALID',
      status: 'ACTIVE',
      source: 'IMPORT',
      country: 'DE',
      seniority: 'VP',
      industry: 'Software',
      employeeRange: '11-50',
      icpId: '0190a0a0-0000-7000-8000-000000000001',
      tier: 'A,B',
      createdFrom: '2026-12-01',
      createdTo: '2026-12-02',
    });
    expect(contactWhere(q)).toEqual({
      AND: [
        { deletedAt: null },
        {
          OR: [
            { fullName: { contains: String.raw`ana\_`, mode: 'insensitive' } },
            { email: { contains: String.raw`ana\_`, mode: 'insensitive' } },
            { title: { contains: String.raw`ana\_`, mode: 'insensitive' } },
          ],
        },
        { emailStatus: { in: ['VALID'] } },
        { status: 'ACTIVE' },
        { source: { in: ['IMPORT'] } },
        { country: { in: ['DE'] } },
        { seniority: { in: ['VP'] } },
        { company: { industry: { in: ['Software'] }, employeeRange: { in: ['11-50'] } } },
        {
          leads: {
            some: { icpId: '0190a0a0-0000-7000-8000-000000000001', tier: { in: ['A', 'B'] } },
          },
        },
        {
          createdAt: {
            gte: new Date('2026-12-01T00:00:00.000Z'),
            lt: new Date('2026-12-03T00:00:00.000Z'),
          },
        },
      ],
    });
  });

  it('shows only deleted records in the "Recently deleted" view', () => {
    expect(contactWhere(ContactListQuerySchema.parse({ deleted: 'true' }))).toEqual({
      AND: [{ deletedAt: { not: null } }],
    });
    expect(companyWhere(CompanyListQuerySchema.parse({}))).toEqual({ AND: [{ deletedAt: null }] });
  });

  it('maps public sort keys to columns', () => {
    expect(contactSort('name')).toMatchObject({ field: 'fullName', dir: 'asc', nullable: true });
    expect(companySort('-name')).toMatchObject({ field: 'name', dir: 'desc' });
    expect(companySort('-createdAt')).toMatchObject({ field: 'createdAt', kind: 'date' });
  });
});
