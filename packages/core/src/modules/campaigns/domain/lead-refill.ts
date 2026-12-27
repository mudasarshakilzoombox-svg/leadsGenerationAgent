import {
  DISCOVERY_MAX_COMPANIES,
  LEAD_REFILL_BATCH_DAYS,
  LEAD_REFILL_LOW_DAYS,
  LEAD_REFILL_MIN_NEW_LEADS,
  LEAD_RUN_PREPARING_TIMEOUT_MS,
  LeadRefillSettingSchema,
  type LeadRefillSetting,
} from '@lga/contracts';

/**
 * Lead refill and lead-run rules (PRD CAM-14, CAM-13, ADR-0064), pure. A refill starts when an
 * Active campaign has fewer leads waiting for their first email than LEAD_REFILL_LOW_DAYS of
 * sending, and sizes its search so the worst case stays inside the month's credit cap.
 */

/** The stored refill setting, or null when absent or unreadable (treated as off). */
export function parseLeadRefill(settings: unknown): LeadRefillSetting | null {
  if (!settings || typeof settings !== 'object') return null;
  const raw = (settings as Record<string, unknown>).leadRefill;
  if (raw === undefined) return null;
  const parsed = LeadRefillSettingSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Midnight UTC on the first day of `now`'s month: refill budgets count per UTC month. */
export function refillMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** First day of the next UTC month: when a capped refill can start again. */
export function refillNextMonth(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

export type RefillFacts = {
  setting: LeadRefillSetting | null;
  campaignStatus: string;
  openRun: boolean;
  /** Leads still waiting for their first email (PENDING or ACTIVE at step 0). */
  waiting: number;
  /** Combined daily capacity of the connected senders, capped by the campaign's daily cap. */
  dailyCapacity: number;
  /** Credits this month's refills of the campaign have budgeted. */
  usedThisMonth: number;
  /** Most credits one new lead can use. */
  perLead: number;
};

export type RefillDecision =
  | {
      refill: false;
      why: 'OFF' | 'NOT_ACTIVE' | 'RUN_OPEN' | 'NO_CAPACITY' | 'ENOUGH_LEADS' | 'CAP_REACHED';
    }
  | { refill: true; maxContacts: number; creditBudget: number };

/** Whether to start a refill now, and how big it may be. */
export function decideRefill(f: RefillFacts): RefillDecision {
  if (!f.setting?.enabled || f.setting.stoppedReason) return { refill: false, why: 'OFF' };
  if (f.campaignStatus !== 'ACTIVE') return { refill: false, why: 'NOT_ACTIVE' };
  if (f.openRun) return { refill: false, why: 'RUN_OPEN' };
  if (f.dailyCapacity <= 0) return { refill: false, why: 'NO_CAPACITY' };
  if (f.waiting >= LEAD_REFILL_LOW_DAYS * f.dailyCapacity) {
    return { refill: false, why: 'ENOUGH_LEADS' };
  }
  const perLead = Math.max(1, f.perLead);
  const room = Math.max(0, f.setting.monthlyCreditCap - f.usedThisMonth);
  const maxContacts = Math.min(
    Math.floor(room / perLead),
    LEAD_REFILL_BATCH_DAYS * f.dailyCapacity,
  );
  // Below one company's worth the refill would find too little to be worth a search.
  if (maxContacts < LEAD_REFILL_MIN_NEW_LEADS) return { refill: false, why: 'CAP_REACHED' };
  return { refill: true, maxContacts, creditBudget: Math.ceil(maxContacts * perLead) };
}

/**
 * A search plan's size for at most `maxContacts` people: the worst case (every company yields
 * `contactsPerCompany` new contacts) never exceeds it.
 */
export function sizeRefillPlan(
  maxContacts: number,
  contactsPerCompany: number,
): { maxCompanies: number; contactsPerCompany: number } {
  const perCompany = Math.max(1, Math.min(contactsPerCompany, maxContacts));
  const maxCompanies = Math.max(
    1,
    Math.min(DISCOVERY_MAX_COMPANIES, Math.floor(maxContacts / perCompany)),
  );
  return { maxCompanies, contactsPerCompany: perCompany };
}

/** A refill that added fewer new leads than this means the ICP is nearly used up. */
export function refillTapped(newLeads: number): boolean {
  return newLeads < LEAD_REFILL_MIN_NEW_LEADS;
}

/**
 * The PREPARING stage is done when nothing of the run waits for verification or scoring, or
 * when it waited LEAD_RUN_PREPARING_TIMEOUT_MS (unverified contacts are then skipped).
 */
export function preparingDone(input: {
  pendingVerification: number;
  pendingScoring: number;
  preparingSince: Date | null;
  now: Date;
}): boolean {
  if (input.pendingVerification === 0 && input.pendingScoring === 0) return true;
  if (!input.preparingSince) return false;
  return input.now.getTime() - input.preparingSince.getTime() >= LEAD_RUN_PREPARING_TIMEOUT_MS;
}
