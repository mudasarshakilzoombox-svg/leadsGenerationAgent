// Lead scoring (P2.8, PRD SCO-01 to SCO-03, ADR-0052) against real PostgreSQL: the runner scores
// pending leads with reasons and history, re-running adds no history (input hash), a changed
// input adds exactly one row, a person's tier override survives rescoring, 1,000 leads score in
// well under a minute, leads entering A/B ask for homepage research, and automatic research
// honours the workspace setting, freshness and the suppression list.
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { PinoLogger } from 'nestjs-pino';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseServerEnv } from '../../src/config/env.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { AuditService } from '../../src/modules/audit/index.js';
import { SuppressionChecker } from '../../src/modules/compliance/index.js';
import { AutoResearch, type EnrichmentJobs } from '../../src/modules/enrichment/index.js';
import { ScoringRunner } from '../../src/modules/scoring/index.js';
import { LEADS_TOP_TIER, type LeadsTopTierEvent } from '../../src/platform/events/domain-events.js';
import {
  asPrismaService,
  createTenantFixture,
  createTestPrisma,
  destroyTenantFixture,
  type TenantFixture,
} from './fixtures.js';

const env = {
  APP_ENV: 'test',
  EMAIL_HASH_PEPPER: 'scoring-int-test-email-pepper-0123456789',
} as BaseServerEnv;
const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  setContext: vi.fn(),
} as unknown as PinoLogger;

let prisma: PrismaClient;
let W: TenantFixture;
let runner: ScoringRunner;
let events: EventEmitter2;
let topTier: LeadsTopTierEvent[];

const ref = () => ({ workspaceId: W.workspaceId, actorUserId: null, requestId: 'test' });
const lead = () => prisma.lead.findUniqueOrThrow({ where: { id: W.ids.lead } });
const history = () => prisma.leadScore.findMany({ where: { leadId: W.ids.lead } });
const markPending = () =>
  prisma.lead.update({ where: { id: W.ids.lead }, data: { scoreRequestedAt: new Date() } });

/** Runs until nothing is pending (the processor re-enqueues the same way). */
async function drain(): Promise<number> {
  let scored = 0;
  for (let i = 0; i < 10; i += 1) {
    const r = await runner.run(ref());
    scored += r.scored;
    if (!r.more) break;
  }
  return scored;
}

beforeAll(() => {
  prisma = createTestPrisma();
});

beforeEach(async () => {
  W = await createTenantFixture(prisma, 'scoring');
  await prisma.icp.update({
    where: { id: W.ids.icp },
    data: {
      status: 'ACTIVE',
      firmographics: { industries: ['Software'], employeeRanges: ['11-50'], countries: ['US'] },
    },
  });
  await prisma.targetSegment.create({
    data: {
      workspaceId: W.workspaceId,
      icpId: W.ids.icp,
      name: 'Operations leader',
      titleKeywords: ['Head of Ops'],
      seniorities: ['DIRECTOR'],
      departments: ['Operations'],
    },
  });
  await prisma.company.update({
    where: { id: W.ids.company },
    data: { industry: 'Software', employeeCount: 40, hqCountry: 'US' },
  });
  await prisma.contact.update({
    where: { id: W.ids.contact },
    data: {
      title: 'Head of Ops',
      seniority: 'DIRECTOR',
      department: 'Operations',
      emailStatus: 'VALID',
      linkedinUrl: 'https://www.linkedin.com/in/fixture',
      country: 'US',
    },
  });
  // The fixture's lead is a new, unscored lead.
  await prisma.lead.update({
    where: { id: W.ids.lead },
    data: { score: null, tier: null, scoreRequestedAt: new Date() },
  });
  events = new EventEmitter2();
  topTier = [];
  events.on(LEADS_TOP_TIER, (e: LeadsTopTierEvent) => topTier.push(e));
  runner = new ScoringRunner(asPrismaService(prisma), events, logger);
});

afterEach(async () => {
  await destroyTenantFixture(prisma, W);
});

describe('score.lead runner (SCO-01, SCO-02)', () => {
  it('scores a pending lead with a breakdown, history and a timeline entry', async () => {
    const result = await runner.run(ref());
    expect(result).toMatchObject({ scored: 1, changed: 1, more: false });
    const row = await lead();
    expect(row).toMatchObject({ score: 100, tier: 'A', scoreRequestedAt: null });
    expect(row.scoredAt).not.toBeNull();
    const segment = await prisma.targetSegment.findFirstOrThrow({ where: { icpId: W.ids.icp } });
    expect(row.segmentId).toBe(segment.id);

    const [score] = await history();
    expect(score).toMatchObject({ score: 100, tier: 'A', scoringVersion: 'v1', icpVersion: 1 });
    const breakdown = score!.breakdown as { reasons: Array<{ text: string }>; fit: number };
    expect(breakdown.fit).toBe(100);
    expect(breakdown.reasons.map((r) => r.text)).toEqual(
      expect.arrayContaining([
        'Industry matches: Software',
        'Company size 40 within 11–50',
        "Title 'Head of Ops' matches persona 'Operations leader'",
        'Email verified',
      ]),
    );
    const activity = await prisma.leadActivity.findMany({ where: { leadId: W.ids.lead } });
    expect(activity).toEqual([
      expect.objectContaining({ type: 'SCORED', metadata: { leadScoreId: score!.id } }),
    ]);
  });

  it('is idempotent: unchanged inputs add no history, a change adds exactly one row', async () => {
    await runner.run(ref());
    expect(await runner.run(ref())).toMatchObject({ scored: 0, changed: 0 });

    await markPending();
    expect(await runner.run(ref())).toMatchObject({ scored: 1, changed: 0 });
    expect(await history()).toHaveLength(1);

    // A verification result changes the contact: the lead is pending again by updated_at.
    await prisma.contact.update({
      where: { id: W.ids.contact },
      data: { emailStatus: 'INVALID' },
    });
    expect(await runner.run(ref())).toMatchObject({ scored: 1, changed: 1 });
    const rows = await history();
    expect(rows).toHaveLength(2);
    expect((await lead()).score).toBe(90); // data quality 50 → 100×.5 + 100×.3 + 50×.2
  });

  it('keeps a tier override when rescoring (SCO-03)', async () => {
    await prisma.lead.update({
      where: { id: W.ids.lead },
      data: { tierOverride: 'D', tier: 'D', overrideReason: 'Existing customer' },
    });
    await runner.run(ref());
    const row = await lead();
    expect(row).toMatchObject({ score: 100, tier: 'D', tierOverride: 'D' });
    expect((await history())[0]!.tier).toBe('A');
    expect(topTier).toHaveLength(0);
  });

  it('asks for homepage research when a lead enters tier A or B', async () => {
    await runner.run(ref());
    expect(topTier).toEqual([{ workspaceId: W.workspaceId, companyIds: [W.ids.company] }]);
    // Already A: a rescore does not ask again.
    await markPending();
    await runner.run(ref());
    expect(topTier).toHaveLength(1);
  });

  it('does not ask for research for a disqualified lead', async () => {
    await prisma.lead.update({ where: { id: W.ids.lead }, data: { stage: 'DISQUALIFIED' } });
    await runner.run(ref());
    expect((await lead()).tier).toBe('A');
    expect(topTier).toHaveLength(0);
  });

  it('drops the markers of leads whose contact was deleted', async () => {
    await prisma.contact.update({ where: { id: W.ids.contact }, data: { deletedAt: new Date() } });
    expect(await runner.run(ref())).toMatchObject({ scored: 0, more: false });
    expect((await lead()).scoreRequestedAt).toBeNull();
  });

  it('scores 1,000 leads in well under a minute (SCO-01 AC3)', async () => {
    const contacts = Array.from({ length: 1000 }, (_, i) => ({
      workspaceId: W.workspaceId,
      companyId: W.ids.company,
      fullName: `Bulk ${i}`,
      title: i % 2 ? 'Head of Ops' : 'Designer',
      lawfulBasis: 'LEGITIMATE_INTEREST' as const,
      source: 'IMPORT' as const,
    }));
    const created = await prisma.contact.createManyAndReturn({
      data: contacts,
      select: { id: true },
    });
    await prisma.lead.createMany({
      data: created.map((c) => ({ workspaceId: W.workspaceId, contactId: c.id, icpId: W.ids.icp })),
    });
    const started = Date.now();
    const scored = await drain();
    const elapsed = Date.now() - started;
    expect(scored).toBe(1001);
    expect(elapsed).toBeLessThan(60_000);
    expect(await prisma.lead.count({ where: { workspaceId: W.workspaceId, scoredAt: null } })).toBe(
      0,
    );
    expect(await prisma.leadScore.count({ where: { workspaceId: W.workspaceId } })).toBe(1001);
  }, 120_000);
});

describe('automatic homepage research (ENR-04 AC1, ADR-0052)', () => {
  let enqueue: ReturnType<typeof vi.fn>;
  let auto: AutoResearch;

  beforeEach(() => {
    enqueue = vi.fn(() => Promise.resolve(true));
    const prismaService = asPrismaService(prisma);
    auto = new AutoResearch(
      prismaService,
      new SuppressionChecker(prismaService, env),
      { enqueue } as unknown as EnrichmentJobs,
      new AuditService(prismaService),
      logger,
    );
  });

  const company = () => prisma.company.findUniqueOrThrow({ where: { id: W.ids.company } });

  it('queues research for the companies of A/B leads, with an audit row', async () => {
    expect(await auto.request(W.workspaceId, [W.ids.company])).toBe(1);
    expect((await company()).researchRequestedAt).not.toBeNull();
    expect(enqueue).toHaveBeenCalledWith('research', {
      workspaceId: W.workspaceId,
      actorUserId: null,
      requestId: 'auto-research',
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { workspaceId: W.workspaceId, action: 'companies.research_requested' },
    });
    expect(audit.metadata).toEqual({ count: 1, automatic: true });
    // Already pending: not queued twice.
    expect(await auto.request(W.workspaceId, [W.ids.company])).toBe(0);
  });

  it('honours the workspace setting', async () => {
    await prisma.workspace.update({
      where: { id: W.workspaceId },
      data: { settings: { autoResearch: false } },
    });
    expect(await auto.request(W.workspaceId, [W.ids.company])).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('skips companies researched in the last 90 days and suppressed domains', async () => {
    await prisma.company.update({
      where: { id: W.ids.company },
      data: { researchedAt: new Date(), researchOutcome: 'UNREACHABLE' },
    });
    expect(await auto.request(W.workspaceId, [W.ids.company])).toBe(0);

    const c = await company();
    await prisma.company.update({
      where: { id: W.ids.company },
      data: { researchedAt: null, researchOutcome: null },
    });
    await prisma.suppression.create({
      data: { workspaceId: W.workspaceId, domain: c.domain, reason: 'MANUAL' },
    });
    expect(await auto.request(W.workspaceId, [W.ids.company])).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
