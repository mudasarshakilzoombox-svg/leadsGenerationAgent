// Read models for leads, companies, contacts, lead lists and ICPs. The Companies and Contacts
// grids take allowlisted filters and sorts (PRD DISC-05, ADR-0049); writes are in prospecting.
import { Inject, Injectable } from '@nestjs/common';
import type {
  CompanyDetail,
  CompanyFacts,
  CompanyItem,
  CompanyListQuery,
  ContactDetail,
  ContactItem,
  ContactListQuery,
  IcpOverview,
  LeadItem,
  LeadListDetail,
  ListQuery,
  ResearchFact,
} from '@lga/contracts';
import { APP_CONFIG } from '../../config/config.module.js';
import type { ApiEnv } from '../../config/env.js';
import { DomainError } from '../../errors/domain-error.js';
import {
  evaluateCountryPolicy,
  SuppressionChecker,
  type WorkspaceCountryPolicy,
  workspaceCountryPolicy,
} from '../compliance/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { LeadScoreCards, topReasons } from '../scoring/index.js';
import {
  decodeSortCursor,
  keysetAfter,
  keysetOrderBy,
  type SortSpec,
  sortedPageOf,
} from '../../platform/pagination/cursor.js';
import type { WorkspaceAccess } from '../../tenancy/workspace-access.service.js';
import {
  companySort,
  companyWhere,
  contactSort,
  contactWhere,
  escapeLike,
} from './record-filters.js';

export interface PageResult<T> {
  data: T[];
  nextCursor: string | null;
}

const insensitive = (q: string) => ({ contains: escapeLike(q), mode: 'insensitive' as const });

const leadSelect = {
  id: true,
  stage: true,
  tier: true,
  tierOverride: true,
  score: true,
  scoredAt: true,
  scoreRequestedAt: true,
  createdAt: true,
  scores: { select: { breakdown: true }, orderBy: { computedAt: 'desc' }, take: 1 },
  icp: { select: { id: true, name: true } },
  contact: {
    select: {
      id: true,
      fullName: true,
      email: true,
      title: true,
      emailStatus: true,
      company: { select: { id: true, name: true, domain: true } },
    },
  },
} satisfies Prisma.LeadSelect;

type LeadRow = Prisma.LeadGetPayload<{ select: typeof leadSelect }>;

/** Cursor binding for the newest-first sort (a cursor of the other sort is a 400). */
const LEAD_NEWEST_SORT = {
  key: 'newest',
  field: 'createdAt',
  dir: 'desc',
  kind: 'date',
} as const satisfies SortSpec;

/** Cursor binding for the score sort (numbers travel as text; NULLs come last). */
const LEAD_SCORE_SORT = {
  key: 'score',
  field: 'score',
  dir: 'desc',
  kind: 'text',
  nullable: true,
} as const satisfies SortSpec;

function toLead(l: LeadRow): LeadItem {
  return {
    id: l.id,
    stage: l.stage,
    tier: l.tier,
    score: l.score,
    scoredAt: l.scoredAt?.toISOString() ?? null,
    tierOverridden: l.tierOverride !== null,
    scoringPending: l.scoreRequestedAt !== null,
    topReasons: topReasons(l.scores[0]?.breakdown),
    createdAt: l.createdAt.toISOString(),
    icp: l.icp,
    contact: {
      id: l.contact.id,
      fullName: l.contact.fullName,
      email: l.contact.email,
      title: l.contact.title,
      emailStatus: l.contact.emailStatus,
    },
    company: l.contact.company,
  };
}

const contactSelect = {
  id: true,
  fullName: true,
  title: true,
  seniority: true,
  email: true,
  emailStatus: true,
  emailVerifiedAt: true,
  verificationRequestedAt: true,
  emailSearchRequestedAt: true,
  country: true,
  lawfulBasis: true,
  status: true,
  source: true,
  createdAt: true,
  deletedAt: true,
  company: { select: { id: true, name: true } },
} satisfies Prisma.ContactSelect;

type ContactRow = Prisma.ContactGetPayload<{ select: typeof contactSelect }>;

function toContact(c: ContactRow, policy: WorkspaceCountryPolicy): ContactItem {
  const { verificationRequestedAt, emailSearchRequestedAt, emailVerifiedAt, lawfulBasis, ...rest } =
    c;
  const {
    policy: countryPolicy,
    status,
    reason,
  } = evaluateCountryPolicy({ country: c.country, lawfulBasis }, policy);
  return {
    ...rest,
    countryPolicy: { policy: countryPolicy, status, reason },
    emailVerifiedAt: emailVerifiedAt?.toISOString() ?? null,
    verificationPending: verificationRequestedAt !== null,
    emailSearchPending: emailSearchRequestedAt !== null,
    createdAt: c.createdAt.toISOString(),
    deletedAt: c.deletedAt?.toISOString() ?? null,
  };
}

const factSelect = {
  id: true,
  type: true,
  statement: true,
  sourceUrl: true,
  sourceTitle: true,
  retrievedAt: true,
  expiresAt: true,
  createdByUserId: true,
} satisfies Prisma.ResearchFactSelect;

function toFact(f: Prisma.ResearchFactGetPayload<{ select: typeof factSelect }>): ResearchFact {
  return {
    id: f.id,
    type: f.type,
    statement: f.statement,
    sourceUrl: f.sourceUrl,
    sourceTitle: f.sourceTitle,
    retrievedAt: f.retrievedAt.toISOString(),
    expiresAt: f.expiresAt.toISOString(),
    manual: f.createdByUserId !== null,
  };
}

const companySelect = {
  id: true,
  name: true,
  domain: true,
  industry: true,
  employeeRange: true,
  hqCountry: true,
  status: true,
  enrichmentRequestedAt: true,
  researchRequestedAt: true,
  createdAt: true,
  deletedAt: true,
} satisfies Prisma.CompanySelect;

const provenanceSelect = {
  field: true,
  observedAt: true,
  dataSource: { select: { provider: true, type: true, lawfulBasis: true, retrievedAt: true } },
} satisfies Prisma.FieldProvenanceSelect;

function toProvenance(p: Prisma.FieldProvenanceGetPayload<{ select: typeof provenanceSelect }>) {
  return {
    field: p.field,
    provider: p.dataSource.provider,
    sourceType: p.dataSource.type,
    lawfulBasis: p.dataSource.lawfulBasis,
    retrievedAt: p.dataSource.retrievedAt.toISOString(),
    observedAt: p.observedAt.toISOString(),
  };
}

const notFound = (what: string) => new DomainError('NOT_FOUND', `${what} not found.`);

@Injectable()
export class ProspectsQueries {
  constructor(
    @Inject(APP_CONFIG) private readonly env: ApiEnv,
    private readonly suppression: SuppressionChecker,
    private readonly scoreCards: LeadScoreCards,
  ) {}

  private get secret(): string {
    return this.env.SESSION_PEPPER;
  }

  async leads(
    access: WorkspaceAccess,
    query: ListQuery & {
      sort?: 'newest' | 'score' | undefined;
      tier?: string | undefined;
      stage?: string | undefined;
      icpId?: string | undefined;
      discoveryRunId?: string | undefined;
      importBatchId?: string | undefined;
    },
  ): Promise<PageResult<LeadItem>> {
    const filters: Prisma.LeadWhereInput[] = [
      query.tier ? { tier: query.tier as LeadRow['tier'] & string } : {},
      query.stage ? { stage: query.stage as LeadRow['stage'] } : {},
      query.icpId ? { icpId: query.icpId } : {},
      query.discoveryRunId ? { discoveryRunId: query.discoveryRunId } : {},
      query.importBatchId ? { importBatchId: query.importBatchId } : {},
      { contact: { deletedAt: null } },
      query.q
        ? {
            OR: [
              { contact: { fullName: insensitive(query.q) } },
              { contact: { email: insensitive(query.q) } },
              { contact: { company: { name: insensitive(query.q) } } },
            ],
          }
        : {},
    ];
    if (query.sort === 'score') return this.leadsByScore(access, query, filters);

    const position = decodeSortCursor(query.cursor, this.secret, LEAD_NEWEST_SORT);
    const rows = await access.db.lead.findMany({
      where: { AND: [keysetAfter(LEAD_NEWEST_SORT, position), ...filters] },
      select: leadSelect,
      orderBy: keysetOrderBy(LEAD_NEWEST_SORT) as Prisma.LeadOrderByWithRelationInput[],
      take: query.limit + 1,
    });
    const page = sortedPageOf(rows, query.limit, LEAD_NEWEST_SORT, (r) => r.createdAt, this.secret);
    return { data: page.rows.map(toLead), nextCursor: page.nextCursor };
  }

  /** Highest score first, unscored leads last (SCO-01; keyset on score, id). */
  private async leadsByScore(
    access: WorkspaceAccess,
    query: ListQuery,
    filters: Prisma.LeadWhereInput[],
  ): Promise<PageResult<LeadItem>> {
    const position = decodeSortCursor(query.cursor, this.secret, LEAD_SCORE_SORT);
    let after: Prisma.LeadWhereInput = {};
    if (position) {
      after =
        position.k === null
          ? { score: null, id: { lt: position.id } }
          : {
              OR: [
                { score: { lt: Number(position.k) } },
                { score: Number(position.k), id: { lt: position.id } },
                { score: null },
              ],
            };
    }
    const rows = await access.db.lead.findMany({
      where: { AND: [after, ...filters] },
      select: leadSelect,
      orderBy: [{ score: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const page = sortedPageOf(
      rows,
      query.limit,
      LEAD_SCORE_SORT,
      (r) => (r.score === null ? null : String(r.score)),
      this.secret,
    );
    return { data: page.rows.map(toLead), nextCursor: page.nextCursor };
  }

  async companies(
    access: WorkspaceAccess,
    query: CompanyListQuery,
  ): Promise<PageResult<CompanyItem>> {
    const sort = companySort(query.sort);
    const position = decodeSortCursor(query.cursor, this.secret, sort);
    const rows = await access.db.company.findMany({
      where: { AND: [companyWhere(query), keysetAfter(sort, position)] },
      select: {
        ...companySelect,
        // Deleted companies count the contacts deleted with them (restored together).
        _count: {
          select: {
            contacts: { where: query.deleted ? { deletedAt: { not: null } } : { deletedAt: null } },
          },
        },
      },
      orderBy: keysetOrderBy(sort) as Prisma.CompanyOrderByWithRelationInput[],
      take: query.limit + 1,
    });
    const page = sortedPageOf(
      rows,
      query.limit,
      sort,
      (r) => (sort.field === 'name' ? r.name : r.createdAt),
      this.secret,
    );
    return {
      data: page.rows.map(({ _count, enrichmentRequestedAt, researchRequestedAt, ...c }) => ({
        ...c,
        contactsCount: _count.contacts,
        enrichmentPending: enrichmentRequestedAt !== null,
        researchPending: researchRequestedAt !== null,
        createdAt: c.createdAt.toISOString(),
        deletedAt: c.deletedAt?.toISOString() ?? null,
      })),
      nextCursor: page.nextCursor,
    };
  }

  async company(access: WorkspaceAccess, companyId: string): Promise<CompanyDetail> {
    const c = await access.db.company.findFirst({
      where: { id: companyId, deletedAt: null },
      include: {
        contacts: {
          where: { deletedAt: null },
          select: contactSelect,
          orderBy: { createdAt: 'desc' },
          take: 100,
        },
        fieldProvenance: { select: provenanceSelect, orderBy: { observedAt: 'desc' } },
        researchFacts: {
          where: { expiresAt: { gt: new Date() } },
          select: factSelect,
          orderBy: { retrievedAt: 'desc' },
          take: 20,
        },
        _count: { select: { contacts: { where: { deletedAt: null } } } },
      },
    });
    if (!c) throw notFound('Company');
    return {
      id: c.id,
      name: c.name,
      domain: c.domain,
      industry: c.industry,
      employeeRange: c.employeeRange,
      employeeCount: c.employeeCount,
      hqCountry: c.hqCountry,
      hqRegion: c.hqRegion,
      hqCity: c.hqCity,
      enrichedAt: c.enrichedAt?.toISOString() ?? null,
      enrichmentPending: c.enrichmentRequestedAt !== null,
      researchPending: c.researchRequestedAt !== null,
      status: c.status,
      excludedReason: c.excludedReason,
      rowVersion: c.rowVersion,
      deletedAt: null,
      websiteUrl: c.websiteUrl,
      description: c.description,
      technologies: c.technologies,
      fundingStage: c.fundingStage,
      contactsCount: c._count.contacts,
      createdAt: c.createdAt.toISOString(),
      contacts: c.contacts.map((x) => toContact(x, workspaceCountryPolicy(access.settings))),
      provenance: c.fieldProvenance.map(toProvenance),
      research: {
        facts: c.researchFacts.map(toFact),
        outcome: c.researchOutcome,
        researchedAt: c.researchedAt?.toISOString() ?? null,
        pending: c.researchRequestedAt !== null,
      },
    };
  }

  /** Homepage facts of one company (ENR-04), polled while research runs. */
  async companyFacts(access: WorkspaceAccess, companyId: string): Promise<CompanyFacts> {
    const c = await access.db.company.findFirst({
      where: { id: companyId, deletedAt: null },
      select: {
        researchOutcome: true,
        researchedAt: true,
        researchRequestedAt: true,
        researchFacts: {
          where: { expiresAt: { gt: new Date() } },
          select: factSelect,
          orderBy: { retrievedAt: 'desc' },
          take: 20,
        },
      },
    });
    if (!c) throw notFound('Company');
    return {
      facts: c.researchFacts.map(toFact),
      outcome: c.researchOutcome,
      researchedAt: c.researchedAt?.toISOString() ?? null,
      pending: c.researchRequestedAt !== null,
    };
  }

  async contacts(
    access: WorkspaceAccess,
    query: ContactListQuery,
  ): Promise<PageResult<ContactItem>> {
    const sort = contactSort(query.sort);
    const position = decodeSortCursor(query.cursor, this.secret, sort);
    const rows = await access.db.contact.findMany({
      where: { AND: [contactWhere(query), keysetAfter(sort, position)] },
      select: contactSelect,
      orderBy: keysetOrderBy(sort) as Prisma.ContactOrderByWithRelationInput[],
      take: query.limit + 1,
    });
    const page = sortedPageOf(
      rows,
      query.limit,
      sort,
      (r) => (sort.field === 'fullName' ? r.fullName : r.createdAt),
      this.secret,
    );
    const policy = workspaceCountryPolicy(access.settings);
    return { data: page.rows.map((r) => toContact(r, policy)), nextCursor: page.nextCursor };
  }

  async contact(access: WorkspaceAccess, contactId: string): Promise<ContactDetail> {
    const c = await access.db.contact.findFirst({
      where: { id: contactId, deletedAt: null },
      select: {
        ...contactSelect,
        firstName: true,
        lastName: true,
        doNotContactReason: true,
        rowVersion: true,
        linkedinUrl: true,
        timezone: true,
        emailNormalized: true,
        emailConfidence: true,
        fieldProvenance: { select: provenanceSelect, orderBy: { observedAt: 'desc' } },
        leads: {
          select: {
            id: true,
            activities: {
              select: { id: true, type: true, occurredAt: true },
              orderBy: { occurredAt: 'desc' },
              take: 50,
            },
          },
        },
      },
    });
    if (!c) throw notFound('Contact');
    // The latest check of this address (it may have been made for another contact record).
    const check = c.emailNormalized
      ? await access.db.emailVerification.findFirst({
          where: { emailNormalized: c.emailNormalized },
          select: { provider: true, checkedAt: true, subStatus: true },
          orderBy: { checkedAt: 'desc' },
        })
      : null;
    const suppressed = c.email
      ? (await this.suppression.check(access.workspaceId, { emails: [c.email] })).emails.size > 0
      : false;
    const policy = workspaceCountryPolicy(access.settings);
    const {
      emailNormalized: _emailNormalized,
      emailConfidence,
      fieldProvenance,
      leads,
      linkedinUrl,
      timezone,
      firstName,
      lastName,
      doNotContactReason,
      rowVersion,
      ...item
    } = c;
    return {
      ...toContact(item, policy),
      countryPolicy: evaluateCountryPolicy(
        { country: c.country, lawfulBasis: c.lawfulBasis },
        policy,
      ),
      suppressed,
      firstName,
      lastName,
      doNotContactReason,
      rowVersion,
      linkedinUrl,
      timezone,
      lawfulBasis: c.lawfulBasis,
      emailConfidence,
      verification:
        check && c.emailStatus !== 'UNVERIFIED' && c.emailStatus !== 'NOT_FOUND'
          ? {
              provider: check.provider,
              checkedAt: check.checkedAt.toISOString(),
              subStatus: check.subStatus,
            }
          : null,
      provenance: fieldProvenance.map(toProvenance),
      leads: await this.scoreCards.forLeads(
        access,
        leads.map((l) => l.id),
      ),
      activity: leads
        .flatMap((l) => l.activities)
        .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())
        .map((a) => ({ id: a.id, type: a.type, occurredAt: a.occurredAt.toISOString() })),
    };
  }

  async leadLists(access: WorkspaceAccess) {
    const rows = await access.db.leadList.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        name: true,
        description: true,
        createdAt: true,
        _count: { select: { members: { where: { lead: { contact: { deletedAt: null } } } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return {
      data: rows.map(({ _count, ...l }) => ({
        ...l,
        membersCount: _count.members,
        createdAt: l.createdAt.toISOString(),
      })),
      nextCursor: null,
    };
  }

  async leadList(access: WorkspaceAccess, listId: string): Promise<LeadListDetail> {
    const list = await access.db.leadList.findFirst({
      where: { id: listId, deletedAt: null },
      select: {
        id: true,
        name: true,
        description: true,
        createdAt: true,
        members: {
          where: { lead: { contact: { deletedAt: null } } },
          select: { lead: { select: leadSelect } },
          orderBy: { addedAt: 'desc' },
          take: 200,
        },
        _count: { select: { members: { where: { lead: { contact: { deletedAt: null } } } } } },
      },
    });
    if (!list) throw notFound('Lead list');
    return {
      id: list.id,
      name: list.name,
      description: list.description,
      createdAt: list.createdAt.toISOString(),
      membersCount: list._count.members,
      leads: list.members.map((m) => toLead(m.lead)),
    };
  }

  async icps(access: WorkspaceAccess): Promise<IcpOverview> {
    const profiles = await access.db.businessProfile.findMany({
      where: { deletedAt: null, archivedAt: null },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        domain: true,
        status: true,
        summary: true,
        icps: {
          // Archived versions are history (ADR-0042); the ICP editor shows them.
          where: { deletedAt: null, status: { not: 'ARCHIVED' } },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            name: true,
            status: true,
            version: true,
            firmographics: true,
            painPoints: true,
            rationale: true,
            _count: { select: { leads: true } },
            targetSegments: {
              select: { id: true, name: true, titleKeywords: true, seniorities: true },
              orderBy: { priority: 'asc' },
            },
          },
        },
      },
    });
    return {
      profiles: profiles.map((p) => ({
        ...p,
        icps: p.icps.map(({ _count, targetSegments, firmographics, painPoints, ...icp }) => ({
          ...icp,
          firmographics: (firmographics ?? {}) as Record<string, unknown>,
          painPoints: Array.isArray(painPoints)
            ? painPoints.filter((x): x is string => typeof x === 'string')
            : [],
          leadsCount: _count.leads,
          segments: targetSegments,
        })),
      })),
    };
  }
}
