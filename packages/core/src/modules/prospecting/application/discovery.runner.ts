import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { SearchPlan } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { z } from 'zod';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import {
  DISCOVERY_FINISHED,
  type DiscoveryFinishedEvent,
} from '../../../platform/events/domain-events.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import { CREDIT_COSTS_MILLI } from '../../../platform/billing/plans.js';
import { CreditsService, EntitlementService } from '../../billing/index.js';
import { SuppressionChecker } from '../../compliance/index.js';
import { normalizeEmail } from '../../identity/domain/index.js';
import {
  type DomainPeopleResult,
  type PersonCandidate,
  type ProviderCallContext,
  ProviderCaller,
  ProviderError,
} from '../../integrations/index.js';
import {
  affordableContacts,
  companySkipReason,
  contactsToHold,
  discoveryCharge,
  discoveryCreditKey,
  type PersonaRef,
} from '../domain/index.js';
import type { DiscoveryJobRef } from '../infrastructure/discovery-jobs.js';
import { type AdmissionTarget, admitContact, upsertCompany } from './contact-admission.js';
import { planOf } from './discovery-mapper.js';
import { providerFailureMessage } from './provider-messages.js';

/** The provider is rate-limiting: retry the job later without using an attempt. */
export class DiscoveryDeferred extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('Discovery deferred by the provider rate limit');
    this.name = 'DiscoveryDeferred';
  }
}

const CandidatesSchema = z.array(
  z.object({
    domain: z.string(),
    name: z.string().nullable(),
    personalEmails: z.number().nullable(),
  }),
);
type Candidate = z.infer<typeof CandidatesSchema>[number];

const PROVENANCE = { type: 'PROVIDER_API', lawfulBasis: 'LEGITIMATE_INTEREST' } as const;

/** Failures only the customer can fix: the run stops, partial results stay (DISC-03 AC5). */
const FATAL = new Set(['AUTH', 'NOT_CONNECTED', 'QUOTA_EXHAUSTED', 'PLAN_LIMITED']);

export type DiscoveryErrorCode =
  | 'AUTH'
  | 'NOT_CONNECTED'
  | 'QUOTA_EXHAUSTED'
  | 'PLAN_LIMITED'
  | 'PROVIDER_UNAVAILABLE'
  | 'SEARCH_FAILED'
  | 'CONTACT_LIMIT'
  | 'NO_CREDITS'
  | 'STUCK';

const PER_CONTACT = CREDIT_COSTS_MILLI.DISCOVERY_CONTACT;

/** Our own key failed in a way only we can fix (ADR-0055): never blame the customer's key. */
const PLATFORM_UNAVAILABLE =
  'Lead search is temporarily unavailable. Results found so far are kept; try again later.';

const MESSAGES: Record<
  'PROVIDER_UNAVAILABLE' | 'SEARCH_FAILED' | 'CONTACT_LIMIT' | 'NO_CREDITS' | 'STUCK',
  string
> = {
  PROVIDER_UNAVAILABLE:
    'The data provider was not responding. Results found so far are kept; run the search again later.',
  SEARCH_FAILED: 'The data provider could not run this search. Adjust the plan and try again.',
  CONTACT_LIMIT:
    'Stopped at your plan’s stored-contact limit. Results found so far are kept; delete contacts or upgrade to continue.',
  NO_CREDITS:
    'Stopped because your credits ran out. Results found so far are kept; add credits to find more.',
  STUCK: 'This run stopped making progress. Results found so far are kept; run the search again.',
};

/** Credits held for one company's paid search on our key (ADR-0055). */
interface CompanyHold {
  reservationId: string;
  contacts: number;
}

interface CompanyOutcome {
  found: number;
  new: number;
  duplicate: number;
  suppressed: number;
  excluded: number;
  /** Some people were left out because the plan's contact limit was reached. */
  limited: boolean;
}

const ZERO: CompanyOutcome = {
  found: 0,
  new: 0,
  duplicate: 0,
  suppressed: 0,
  excluded: 0,
  limited: false,
};

/** Admission may wait for an import batch that holds the contact limit's lock. */
const TX_OPTIONS = { maxWait: 10_000, timeout: 60_000 };

/** The balance cannot pay for one more contact: the run stops with what it has. */
const NO_CREDITS = Symbol('NO_CREDITS');

/**
 * Worker side of discovery (PRD DISC-03, ADR-0047). For one run:
 * 1. fix the candidate companies with the provider's free company search (provenance recorded);
 * 2. per company, in order and resumable from `companies_processed`: skip it before any paid
 *    call when it is excluded (ICP exclusion, webmail, a company marked excluded) or its domain
 *    is suppressed; otherwise search the people at that domain (one paid search);
 * 3. per person: skip suppressed addresses, match existing contacts (email, else name + company),
 *    and admit the rest as contact + lead with field provenance, in one transaction.
 * Counters, cancel requests and the stored-contact limit are checked between companies.
 * On our own key (`credential_source = PLATFORM`, ADR-0055) each company's paid search holds
 * credits for the contacts it may add and charges only the new ones; out of credits stops the run
 * as COMPLETED with NO_CREDITS. A retried company replays its hold and is never charged twice.
 * Idempotent: unique keys, ON CONFLICT DO NOTHING and compare-and-set progress make a
 * redelivered job continue where the last one stopped. Logs carry ids and counts only.
 */
@Injectable()
export class DiscoveryRunner {
  constructor(
    private readonly prisma: PrismaService,
    private readonly caller: ProviderCaller,
    private readonly suppressions: SuppressionChecker,
    private readonly entitlements: EntitlementService,
    private readonly credits: CreditsService,
    private readonly events: EventEmitter2,
    @InjectPinoLogger(DiscoveryRunner.name) private readonly logger: PinoLogger,
  ) {}

  async run(ref: DiscoveryJobRef): Promise<'completed' | 'canceled' | 'failed' | 'skipped'> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const where = { id: ref.runId, workspaceId: ref.workspaceId };
    const run = await db.discoveryRun.findFirst({
      where,
      select: {
        status: true,
        icpId: true,
        personaIds: true,
        provider: true,
        providerConnectionId: true,
        credentialSource: true,
        queryPlan: true,
        candidates: true,
        dataSourceId: true,
        companiesProcessed: true,
        cancelRequestedAt: true,
        createdByUserId: true,
      },
    });
    if (!run || (run.status !== 'QUEUED' && run.status !== 'RUNNING')) return 'skipped';
    if (run.cancelRequestedAt) return this.finish(db, ref, 'CANCELED');
    if (run.status === 'QUEUED') {
      const claimed = await db.discoveryRun.updateMany({
        where: { ...where, status: 'QUEUED' },
        data: { status: 'RUNNING', startedAt: new Date() },
      });
      if (claimed.count === 0) return 'skipped';
    }
    const platform = run.credentialSource === 'PLATFORM';
    if (!platform && !run.providerConnectionId) return this.fail(ref, 'NOT_CONNECTED');

    const plan = planOf(run);
    const ctx: ProviderCallContext = {
      workspaceId: ref.workspaceId,
      provider: run.provider,
      ...(platform ? { platform: true as const } : { connectionId: run.providerConnectionId! }),
      actorUserId: run.createdByUserId,
      entityType: 'discovery_run',
      entityId: ref.runId,
      provenance: PROVENANCE,
    };

    try {
      const candidates = await this.candidates(db, ref, plan, ctx, run);
      const personas = await this.personas(db, ref.workspaceId, run.icpId, run.personaIds);
      let limited = false;

      for (let i = run.companiesProcessed; i < candidates.list.length; i++) {
        const fresh = await db.discoveryRun.findFirst({
          where,
          select: { status: true, cancelRequestedAt: true },
        });
        if (!fresh || fresh.status !== 'RUNNING') return 'skipped';
        if (fresh.cancelRequestedAt) return this.finish(db, ref, 'CANCELED');
        // Counted again before every paid search: nobody pays for contacts they cannot store.
        const room = await this.entitlements.roomNow(ref.workspaceId, 'contactsStored', () =>
          db.contact.count({ where: { deletedAt: null } }),
        );
        if (room.left < 1) return this.finish(db, ref, 'COMPLETED', 'CONTACT_LIMIT');

        const outcome = await this.company(db, ref, run.icpId, plan, ctx, candidates.list[i]!, {
          personas,
          companyDataSourceId: candidates.dataSourceId,
          capacity: room.left,
          charge: platform ? { index: i, actorUserId: run.createdByUserId } : null,
        });
        if (outcome === NO_CREDITS) return this.finish(db, ref, 'COMPLETED', 'NO_CREDITS');
        limited = outcome.limited;
        const advanced = await db.discoveryRun.updateMany({
          where: { ...where, status: 'RUNNING', companiesProcessed: i },
          data: {
            companiesProcessed: i + 1,
            resultsFound: { increment: outcome.found },
            resultsNew: { increment: outcome.new },
            resultsDuplicate: { increment: outcome.duplicate },
            resultsSuppressed: { increment: outcome.suppressed },
            resultsExcluded: { increment: outcome.excluded },
          },
        });
        // Another delivery of this job advanced the run: let it finish.
        if (advanced.count === 0) return 'skipped';
      }
      return this.finish(db, ref, 'COMPLETED', limited ? 'CONTACT_LIMIT' : undefined);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      if (error.kind === 'RATE_LIMITED') throw new DiscoveryDeferred(error.retryAfterSeconds ?? 60);
      if (FATAL.has(error.kind)) {
        if (platform) {
          // Our key was refused or ran out: an ops problem, not the customer's (ADR-0055).
          this.logger.error(
            { workspaceId: ref.workspaceId, runId: ref.runId, kind: error.kind },
            'discovery.platform_key_failed',
          );
          return this.fail(ref, 'PROVIDER_UNAVAILABLE', PLATFORM_UNAVAILABLE);
        }
        return this.fail(ref, error.kind as DiscoveryErrorCode, providerFailureMessage(error));
      }
      if (error.kind === 'BAD_REQUEST' || error.kind === 'INVALID_RESPONSE') {
        return this.fail(ref, 'SEARCH_FAILED', providerFailureMessage(error));
      }
      // Outages (UNAVAILABLE, TIMEOUT, CIRCUIT_OPEN): BullMQ retries; the last attempt fails the run.
      throw error;
    }
  }

  /** Marks the run FAILED (kept partial results) unless it already finished. */
  async fail(
    ref: Pick<DiscoveryJobRef, 'workspaceId' | 'runId'> & { actorUserId?: string | null },
    code: DiscoveryErrorCode,
    message?: string,
  ): Promise<'failed'> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const moved = await db.discoveryRun.updateMany({
      where: { id: ref.runId, workspaceId: ref.workspaceId, status: { in: ['QUEUED', 'RUNNING'] } },
      data: {
        status: 'FAILED',
        errorCode: code,
        errorMessage: message ?? MESSAGES[code as keyof typeof MESSAGES] ?? null,
        finishedAt: new Date(),
      },
    });
    if (moved.count > 0) {
      this.logger.warn(
        { workspaceId: ref.workspaceId, runId: ref.runId, code },
        'Discovery failed',
      );
      this.emit(ref, 'FAILED');
    }
    return 'failed';
  }

  private async finish(
    db: TenantClient,
    ref: DiscoveryJobRef,
    status: 'COMPLETED' | 'CANCELED',
    code?: 'CONTACT_LIMIT' | 'NO_CREDITS',
  ): Promise<'completed' | 'canceled'> {
    const moved = await db.discoveryRun.updateMany({
      where: { id: ref.runId, workspaceId: ref.workspaceId, status: 'RUNNING' },
      data: {
        status,
        finishedAt: new Date(),
        ...(code ? { errorCode: code, errorMessage: MESSAGES[code] } : {}),
      },
    });
    if (moved.count > 0) {
      const counts = await db.discoveryRun.findFirst({
        where: { id: ref.runId, workspaceId: ref.workspaceId },
        select: { companiesProcessed: true, resultsNew: true, resultsDuplicate: true },
      });
      this.logger.info(
        { workspaceId: ref.workspaceId, runId: ref.runId, status, ...counts },
        'Discovery finished',
      );
      this.emit(ref, status);
    }
    return status === 'COMPLETED' ? 'completed' : 'canceled';
  }

  private emit(
    ref: Pick<DiscoveryJobRef, 'workspaceId' | 'runId'> & { actorUserId?: string | null },
    status: DiscoveryFinishedEvent['status'],
  ): void {
    const event: DiscoveryFinishedEvent = {
      workspaceId: ref.workspaceId,
      discoveryRunId: ref.runId,
      status,
      actorUserId: ref.actorUserId ?? null,
    };
    this.events.emit(DISCOVERY_FINISHED, event);
  }

  /** The candidate companies, fixed on the first attempt so retries resume on the same list. */
  private async candidates(
    db: TenantClient,
    ref: DiscoveryJobRef,
    plan: SearchPlan,
    ctx: ProviderCallContext,
    run: { candidates: Prisma.JsonValue | null; dataSourceId: string | null },
  ): Promise<{ list: Candidate[]; dataSourceId: string | null }> {
    const stored = CandidatesSchema.safeParse(run.candidates);
    if (run.candidates !== null && stored.success) {
      return { list: stored.data, dataSourceId: run.dataSourceId };
    }
    const result = await this.caller.call(ctx, {
      name: 'company.search',
      rpm: 50,
      yieldsData: true,
      run: (adapter, http) => {
        if (!adapter.companySearch) throw new Error(`${ctx.provider} cannot search companies`);
        return adapter.companySearch.searchCompanies(http, plan.company, plan.maxCompanies);
      },
      units: (v) => v.companies.length,
    });
    const list: Candidate[] = result.value.companies.slice(0, plan.maxCompanies).map((c) => ({
      domain: c.domain,
      name: c.name,
      personalEmails: c.personalEmails,
    }));
    await db.discoveryRun.updateMany({
      where: {
        id: ref.runId,
        workspaceId: ref.workspaceId,
        status: 'RUNNING',
        candidates: { equals: Prisma.AnyNull },
      },
      data: { candidates: list, companiesTotal: list.length, dataSourceId: result.dataSourceId },
    });
    // A concurrent delivery may have stored its list first: use whatever is stored.
    const now = await db.discoveryRun.findFirst({
      where: { id: ref.runId, workspaceId: ref.workspaceId },
      select: { candidates: true, dataSourceId: true },
    });
    const parsed = CandidatesSchema.safeParse(now?.candidates);
    return parsed.success
      ? { list: parsed.data, dataSourceId: now?.dataSourceId ?? null }
      : { list, dataSourceId: result.dataSourceId };
  }

  private async personas(
    db: TenantClient,
    workspaceId: string,
    icpId: string,
    personaIds: string[],
  ): Promise<PersonaRef[]> {
    const rows = await db.targetSegment.findMany({
      where: { workspaceId, icpId, ...(personaIds.length ? { id: { in: personaIds } } : {}) },
      select: { id: true, titleKeywords: true, seniorities: true, departments: true },
      orderBy: { priority: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id,
      titleKeywords: r.titleKeywords,
      seniorities: r.seniorities.filter((s) => s !== 'UNKNOWN'),
      departments: r.departments as PersonaRef['departments'],
    }));
  }

  /** One company: pre-call skips, the paid people search, then admission. */
  private async company(
    db: TenantClient,
    ref: DiscoveryJobRef,
    icpId: string,
    plan: SearchPlan,
    ctx: ProviderCallContext,
    candidate: Candidate,
    opts: {
      personas: PersonaRef[];
      companyDataSourceId: string | null;
      capacity: number;
      /** Set on our own key: hold credits before the paid search, charge new contacts after. */
      charge: { index: number; actorUserId: string | null } | null;
    },
  ): Promise<CompanyOutcome | typeof NO_CREDITS> {
    const domain = candidate.domain;
    const existing = await db.company.findFirst({
      where: { workspaceId: ref.workspaceId, domain, deletedAt: null },
      select: { id: true, status: true },
    });
    // DISC-03 AC3: excluded and suppressed companies are skipped before any paid call.
    if (companySkipReason(domain, plan.company.excludeDomains, existing?.status ?? null)) {
      return { ...ZERO, excluded: 1 };
    }
    const domainCheck = await this.suppressions.check(ref.workspaceId, { domains: [domain] });
    if (domainCheck.domains.size > 0) return { ...ZERO, suppressed: 1 };

    let hold: CompanyHold | null = null;
    if (opts.charge) {
      hold = await this.hold(
        ref,
        opts.charge,
        contactsToHold(plan.contactsPerCompany, opts.capacity),
      );
      if (!hold) return NO_CREDITS;
    }
    try {
      const outcome = await this.searchAndAdmit(db, ref, icpId, plan, ctx, candidate, {
        ...opts,
        capacity: hold ? Math.min(opts.capacity, hold.contacts) : opts.capacity,
      });
      if (hold) {
        if (outcome.new > 0) {
          await this.credits.settle(ref.workspaceId, hold.reservationId, {
            actualMillicredits: discoveryCharge(outcome.new, PER_CONTACT),
          });
        } else {
          await this.credits.release(ref.workspaceId, hold.reservationId, 'NOT_STARTED');
        }
      }
      return outcome;
    } catch (error) {
      if (hold) await this.credits.release(ref.workspaceId, hold.reservationId, 'FAILED');
      throw error;
    }
  }

  /**
   * Holds credits for up to `contacts` new contacts; with less available, for as many as the
   * balance pays for. Null = not even one (or spending is blocked).
   */
  private async hold(
    ref: DiscoveryJobRef,
    charge: { index: number; actorUserId: string | null },
    contacts: number,
  ): Promise<CompanyHold | null> {
    if (contacts < 1) return null;
    const request = {
      workspaceId: ref.workspaceId,
      action: 'DISCOVERY_CONTACT' as const,
      idempotencyKey: discoveryCreditKey(ref.runId, charge.index),
      actorUserId: charge.actorUserId,
      reference: { type: 'discovery_run', id: ref.runId },
    };
    let held = await this.credits.reserve({ ...request, quantity: contacts });
    if (!held.ok && held.reason === 'INSUFFICIENT') {
      const affordable = affordableContacts(held.availableMillicredits, PER_CONTACT);
      if (affordable >= 1) held = await this.credits.reserve({ ...request, quantity: affordable });
    }
    if (!held.ok) return null;
    return {
      reservationId: held.reservationId,
      contacts: Number(held.millicredits / BigInt(PER_CONTACT)),
    };
  }

  /** The paid people search at one domain, then admission (at most `capacity` new contacts). */
  private async searchAndAdmit(
    db: TenantClient,
    ref: DiscoveryJobRef,
    icpId: string,
    plan: SearchPlan,
    ctx: ProviderCallContext,
    candidate: Candidate,
    opts: { personas: PersonaRef[]; companyDataSourceId: string | null; capacity: number },
  ): Promise<CompanyOutcome> {
    const domain = candidate.domain;
    let result: { value: DomainPeopleResult; dataSourceId: string | null };
    try {
      result = await this.caller.call(ctx, {
        name: 'people.domain_search',
        yieldsData: true,
        run: (adapter, http) => {
          if (!adapter.peopleAtDomain) throw new Error(`${ctx.provider} cannot search people`);
          return adapter.peopleAtDomain.searchDomain(
            http,
            domain,
            plan.people,
            plan.contactsPerCompany,
          );
        },
        units: (v) => v.people.length,
      });
    } catch (error) {
      // One odd domain must not stop the run: skip it (the call is metered with its error).
      if (
        error instanceof ProviderError &&
        (error.kind === 'BAD_REQUEST' || error.kind === 'INVALID_RESPONSE')
      ) {
        this.logger.warn(
          { workspaceId: ref.workspaceId, runId: ref.runId, kind: error.kind },
          'Company skipped',
        );
        return ZERO;
      }
      throw error;
    }
    if (result.value.webmail || result.value.disposable) return { ...ZERO, excluded: 1 };

    const people = dedupeByEmail(result.value.people);
    if (people.length === 0) return ZERO;
    const check = await this.suppressions.check(ref.workspaceId, {
      emails: people.map((p) => p.email),
    });
    const allowed = people.filter((p) => !check.emails.has(p.email));
    const suppressed = people.length - allowed.length;

    const admitted = await db.$transaction(
      async (tx) =>
        this.admit(tx as unknown as TenantClient, ref, icpId, candidate, result.value, allowed, {
          personas: opts.personas,
          companyDataSourceId: opts.companyDataSourceId,
          peopleDataSourceId: result.dataSourceId,
          capacity: opts.capacity,
        }),
      TX_OPTIONS,
    );
    return {
      found: people.length,
      new: admitted.new,
      duplicate: admitted.duplicate,
      suppressed,
      excluded: 0,
      limited: admitted.limited,
    };
  }

  private async admit(
    tx: TenantClient,
    ref: DiscoveryJobRef,
    icpId: string,
    candidate: Candidate,
    found: DomainPeopleResult,
    people: PersonCandidate[],
    opts: {
      personas: PersonaRef[];
      companyDataSourceId: string | null;
      peopleDataSourceId: string | null;
      capacity: number;
    },
  ): Promise<{ new: number; duplicate: number; limited: boolean }> {
    const now = new Date();
    // Another job may have filled the space since the search: only what fits now is stored, and
    // only that is charged.
    const room = await this.entitlements.room(tx, ref.workspaceId, 'contactsStored', () =>
      tx.contact.count({ where: { deletedAt: null } }),
    );
    const capacity = Math.min(opts.capacity, room.left);
    const target: AdmissionTarget = {
      workspaceId: ref.workspaceId,
      lawfulBasis: 'LEGITIMATE_INTEREST',
      source: 'DISCOVERY',
      contactDataSourceId: opts.peopleDataSourceId,
      companyDataSourceId: opts.companyDataSourceId,
      lead: { icpId, personas: opts.personas, discoveryRunId: ref.runId },
      fillBlanks: false,
    };
    const companyId = await upsertCompany(
      tx,
      target,
      { domain: candidate.domain, name: candidate.name ?? found.organization },
      now,
    );
    let added = 0;
    let duplicate = 0;
    let limited = false;
    for (const person of people) {
      const outcome = await admitContact(tx, target, companyId, person, added < capacity, now);
      if (outcome === 'limit') {
        limited = added >= room.left;
        break;
      }
      if (outcome === 'new') added++;
      else duplicate++;
    }
    return { new: added, duplicate, limited };
  }
}

function dedupeByEmail(people: readonly PersonCandidate[]): PersonCandidate[] {
  const seen = new Set<string>();
  return people.filter((p) => {
    const key = normalizeEmail(p.email);
    if (!key.includes('@') || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
