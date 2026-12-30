// CSV exports of leads, campaign results and meetings (PRD ANA-08, ADR-0068).
import { Injectable } from '@nestjs/common';
import {
  CAMPAIGN_RESULTS_EXPORT_COLUMNS,
  type CampaignFigures,
  LEAD_EXPORT_COLUMNS,
  MEETING_EXPORT_COLUMNS,
  RANGE_DAYS,
  type RangeKey,
} from '@lga/contracts';
import type { Prisma } from '../../generated/prisma/client.js';
import type { WorkspaceAccess } from '../../tenancy/workspace-access.service.js';
import { dayRanges, EventStats } from '../analytics/index.js';
import type { RequestMeta } from '../audit/index.js';
import { CsvExporter, type CsvFile } from '../prospecting/index.js';
import { figures } from './figures.js';

const PAGE = 1000;
/** Campaigns read at once; each needs its own step figures. */
const CAMPAIGN_PAGE = 50;

const percent = (v: number | null) => (v === null ? '' : `${Math.round(v * 1000) / 10}%`);

const resultCells = (f: CampaignFigures) => [
  f.sent,
  f.hardBounced,
  percent(f.hardBounceRate),
  f.contacted,
  f.replies,
  percent(f.replyRate),
  f.positive,
  percent(f.positiveReplyRate),
  f.unsubscribed,
  f.meetings,
];

/** Rows by id, `PAGE` at a time. UUIDv7 ids are in creation order. */
async function* byId<T extends { id: string }>(
  read: (after: Prisma.StringFilter | undefined, take: number) => Promise<T[]>,
  take = PAGE,
): AsyncGenerator<T[]> {
  let after: string | undefined;
  for (;;) {
    const rows = await read(after ? { gt: after } : undefined, take);
    yield rows;
    if (rows.length < take) return;
    after = rows.at(-1)!.id;
  }
}

@Injectable()
export class ReportExports {
  constructor(
    private readonly csv: CsvExporter,
    private readonly stats: EventStats,
  ) {}

  /** Every lead whose contact is not deleted. */
  leads(access: WorkspaceAccess, meta: RequestMeta): Promise<CsvFile> {
    const { db } = access;
    const where = { contact: { deletedAt: null } } satisfies Prisma.LeadWhereInput;
    return this.csv.export(
      access,
      {
        kind: 'leads',
        audit: { action: 'leads.exported', targetType: 'lead' },
        count: () => db.lead.count({ where }),
        columns: LEAD_EXPORT_COLUMNS,
        pages: async function* () {
          const pages = byId((id, take) =>
            db.lead.findMany({
              where: { ...where, ...(id ? { id } : {}) },
              orderBy: { id: 'asc' },
              take,
              select: {
                id: true,
                stage: true,
                tier: true,
                score: true,
                createdAt: true,
                icp: { select: { name: true } },
                contact: {
                  select: {
                    fullName: true,
                    email: true,
                    emailStatus: true,
                    title: true,
                    country: true,
                    company: { select: { name: true, domain: true } },
                  },
                },
              },
            }),
          );
          for await (const rows of pages) {
            yield rows.map((l) => [
              l.contact.fullName ?? '',
              l.contact.email ?? '',
              l.contact.emailStatus,
              l.contact.title ?? '',
              l.contact.company?.name ?? '',
              l.contact.company?.domain ?? '',
              l.contact.country ?? '',
              l.icp.name,
              l.stage,
              l.tier ?? '',
              l.score ?? '',
              l.createdAt.toISOString(),
            ]);
          }
        },
      },
      meta,
    );
  }

  /** One row per campaign ("All") and one per step, with the report's figures. */
  async campaignResults(
    access: WorkspaceAccess,
    range: RangeKey,
    meta: RequestMeta,
  ): Promise<CsvFile> {
    const { db } = access;
    const { stats } = this;
    const w = await stats.window(access.workspaceId);
    const { current } = dayRanges(RANGE_DAYS[range], w.timezone, new Date());
    const where = { deletedAt: null } satisfies Prisma.CampaignWhereInput;
    return this.csv.export(
      access,
      {
        kind: 'campaign-results',
        audit: {
          action: 'campaign_results.exported',
          targetType: 'campaign',
          metadata: { from: current.from, to: current.to },
        },
        count: async () => {
          const [campaigns, steps] = await Promise.all([
            db.campaign.count({ where }),
            db.campaignStep.count({ where: { campaign: where } }),
          ]);
          return campaigns + steps;
        },
        columns: CAMPAIGN_RESULTS_EXPORT_COLUMNS,
        pages: async function* () {
          const pages = byId(
            (id, take) =>
              db.campaign.findMany({
                where: { ...where, ...(id ? { id } : {}) },
                orderBy: { id: 'asc' },
                take,
                select: {
                  id: true,
                  name: true,
                  status: true,
                  steps: { orderBy: { stepOrder: 'asc' }, select: { id: true, stepOrder: true } },
                },
              }),
            CAMPAIGN_PAGE,
          );
          for await (const campaigns of pages) {
            const scope = { campaignIds: campaigns.map((c) => c.id) };
            const [totals, people, steps, stepPeople] = await Promise.all([
              stats.counts(w, current, 'campaign', scope),
              stats.people(w, current, 'campaign', scope),
              stats.steps(w, current, scope.campaignIds),
              stats.people(w, current, 'step', scope),
            ]);
            yield campaigns.flatMap((c) => {
              const row = (step: string | number, f: CampaignFigures) => [
                c.name,
                c.status,
                step,
                current.from,
                current.to,
                ...resultCells(f),
              ];
              return [
                row('All', figures(totals.get(c.id), people.get(c.id))),
                ...c.steps.map((s) =>
                  row(s.stepOrder, figures(steps.get(s.id), stepPeople.get(s.id))),
                ),
              ];
            });
          }
        },
      },
      meta,
    );
  }

  /** Every meeting. Notes and links are left out: they are free text about a person. */
  meetings(access: WorkspaceAccess, meta: RequestMeta): Promise<CsvFile> {
    const { db } = access;
    return this.csv.export(
      access,
      {
        kind: 'meetings',
        audit: { action: 'meetings.exported', targetType: 'meeting' },
        count: () => db.meeting.count(),
        columns: MEETING_EXPORT_COLUMNS,
        pages: async function* () {
          const pages = byId((id, take) =>
            db.meeting.findMany({
              where: id ? { id } : {},
              orderBy: { id: 'asc' },
              take,
              select: {
                id: true,
                startsAt: true,
                endsAt: true,
                timezone: true,
                status: true,
                createdAt: true,
                contact: {
                  select: { fullName: true, email: true, company: { select: { name: true } } },
                },
                campaign: { select: { name: true } },
                host: { select: { name: true, email: true } },
              },
            }),
          );
          for await (const rows of pages) {
            yield rows.map((m) => [
              m.startsAt.toISOString(),
              m.endsAt.toISOString(),
              m.timezone ?? '',
              m.status,
              m.contact?.fullName ?? '',
              m.contact?.email ?? '',
              m.contact?.company?.name ?? '',
              m.campaign?.name ?? '',
              m.host ? (m.host.name ?? m.host.email) : '',
              m.createdAt.toISOString(),
            ]);
          }
        },
      },
      meta,
    );
  }
}
