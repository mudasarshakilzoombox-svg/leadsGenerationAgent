import { z } from 'zod';
import { DataCredentialSourceSchema } from './integrations.js';
import {
  CountryCodeSchema,
  DepartmentSchema,
  EmployeeRangeSchema,
  IndustrySchema,
  RevenueRangeSchema,
  SenioritySchema,
} from './taxonomy.js';

/**
 * Prospect discovery (PRD DISC-02, DISC-03, ADR-0047). A run turns an ACTIVE ICP into a search
 * plan in our own vocabulary; the data-provider adapter maps the plan to its filters. The user
 * reviews and edits the plan, sees the estimate, confirms large runs, then the run imports
 * companies, contacts and leads in the background. Discovery costs 0 platform credits (PRD
 * §8.4): the provider bills the customer's own plan.
 */

const id = z.uuid();
const iso = z.iso.datetime();
const chip = z.string().trim().min(1).max(60);
const DOMAIN = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** One run searches at most this many companies (Hunter Discover returns ≤ 100 per request). */
export const DISCOVERY_MAX_COMPANIES = 100;
/** People fetched per company (Hunter's free plans allow ≤ 10 per domain search). */
export const DISCOVERY_MAX_CONTACTS_PER_COMPANY = 10;
/** Runs estimated above this many contacts need explicit confirmation (PRD DISC-02 AC3). */
export const DISCOVERY_CONFIRM_THRESHOLD = 500;

export const CompanyQuerySchema = z.strictObject({
  industries: z.array(IndustrySchema).max(20),
  countries: z.array(CountryCodeSchema).max(60),
  employeeRanges: z.array(EmployeeRangeSchema).max(8),
  /** Kept from the ICP; a provider that cannot filter on it reports it as ignored. */
  revenueRanges: z.array(RevenueRangeSchema).max(7),
  /** Kept from the ICP; a provider that cannot filter on it reports it as ignored. */
  technologies: z.array(chip).max(20),
  keywords: z.array(chip).max(20),
  excludeIndustries: z.array(IndustrySchema).max(20),
  excludeCountries: z.array(CountryCodeSchema).max(60),
  excludeDomains: z
    .array(z.string().trim().toLowerCase().regex(DOMAIN, 'Enter a domain like example.com.'))
    .max(200),
});
export type CompanyQuery = z.infer<typeof CompanyQuerySchema>;

export const PeopleQuerySchema = z.strictObject({
  seniorities: z.array(SenioritySchema).max(8),
  departments: z.array(DepartmentSchema).max(8),
  titleKeywords: z.array(z.string().trim().min(1).max(80)).max(30),
});
export type PeopleQuery = z.infer<typeof PeopleQuerySchema>;

export const SearchPlanSchema = z.strictObject({
  company: CompanyQuerySchema,
  people: PeopleQuerySchema,
  maxCompanies: z.int().min(1).max(DISCOVERY_MAX_COMPANIES),
  contactsPerCompany: z.int().min(1).max(DISCOVERY_MAX_CONTACTS_PER_COMPANY),
});
export type SearchPlan = z.infer<typeof SearchPlanSchema>;

export const DiscoveryEstimateSchema = z.object({
  /** Companies the provider matches in total. */
  companiesMatching: z.int().nonnegative(),
  /** Companies this run will search (capped by `maxCompanies`). */
  companiesToSearch: z.int().nonnegative(),
  /** Upper bound of contacts this run can add (persona filters may lower it). */
  contacts: z.int().nonnegative(),
  /** Platform credits verifying them would use later (PRD DISC-02 AC2); not charged by discovery. */
  verificationCredits: z.number().nonnegative(),
  /**
   * Whose key the run uses (ADR-0055): the workspace's own (`BYOK`, 0 credits) or ours
   * (`PLATFORM`). Estimates stored before ADR-0055 were all BYOK.
   */
  credentialSource: DataCredentialSourceSchema.default('BYOK'),
  /**
   * On our key: the most credits the run can use (1 per new contact found, so at most
   * `contacts`); 0 on the workspace's own key.
   */
  discoveryCredits: z.number().nonnegative().default(0),
  /**
   * What the run may use from the provider plan, in `providerUnit`: Hunter counts one search per
   * company, Apollo one credit per email revealed (ADR-0056).
   */
  providerSearches: z.int().nonnegative(),
  providerUnit: z.enum(['SEARCH', 'CREDIT']).default('SEARCH'),
  /** What the provider says the customer's plan has left this period; null on our key. */
  providerSearchesRemaining: z.int().nonnegative().nullable(),
  /** Plan fields this provider cannot filter on (shown as notes). */
  ignored: z.array(z.string()),
  requiresConfirmation: z.boolean(),
  threshold: z.int().positive(),
  estimatedAt: iso,
});
export type DiscoveryEstimate = z.infer<typeof DiscoveryEstimateSchema>;

export const DISCOVERY_RUN_STATUSES = [
  'PLANNED',
  'AWAITING_CONFIRMATION',
  'QUEUED',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELED',
] as const;
export const DiscoveryRunStatusSchema = z.enum(DISCOVERY_RUN_STATUSES);
export type DiscoveryRunStatus = z.infer<typeof DiscoveryRunStatusSchema>;

export const DiscoveryProgressSchema = z.object({
  companiesTotal: z.int().nonnegative(),
  companiesProcessed: z.int().nonnegative(),
  /** People the provider returned. */
  found: z.int().nonnegative(),
  /** New contacts added. */
  new: z.int().nonnegative(),
  /** Already in the workspace (not duplicated). */
  duplicates: z.int().nonnegative(),
  /** Skipped: on a suppression list. */
  suppressed: z.int().nonnegative(),
  /** Skipped: ICP exclusions, excluded companies, webmail or disposable domains. */
  excluded: z.int().nonnegative(),
  percent: z.int().min(0).max(100),
});
export type DiscoveryProgress = z.infer<typeof DiscoveryProgressSchema>;

export const DiscoveryRunSchema = z.object({
  id,
  businessProfileId: id,
  icp: z.object({ id, name: z.string() }),
  personaIds: z.array(id),
  provider: z.string(),
  /** Whose key the run uses (ADR-0055). */
  credentialSource: DataCredentialSourceSchema,
  status: DiscoveryRunStatusSchema,
  plan: SearchPlanSchema,
  estimate: DiscoveryEstimateSchema.nullable(),
  /** Why the last estimate failed (provider error), if it did. */
  estimateError: z.object({ code: z.string(), message: z.string() }).nullable(),
  progress: DiscoveryProgressSchema,
  cancelRequested: z.boolean(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: iso,
  startedAt: iso.nullable(),
  finishedAt: iso.nullable(),
});
export type DiscoveryRun = z.infer<typeof DiscoveryRunSchema>;

export const CreateDiscoveryRunRequestSchema = z.strictObject({
  icpId: id,
  /** Personas to search for; all of the ICP's personas when omitted. */
  personaIds: z.array(id).max(10).optional(),
});
export type CreateDiscoveryRunRequest = z.infer<typeof CreateDiscoveryRunRequestSchema>;

export const UpdateDiscoveryRunRequestSchema = z.strictObject({ plan: SearchPlanSchema });
export type UpdateDiscoveryRunRequest = z.infer<typeof UpdateDiscoveryRunRequestSchema>;

export const StartDiscoveryRunRequestSchema = z.strictObject({
  /** Required when the estimate is above the confirmation threshold. */
  confirmed: z.boolean().default(false),
});
export type StartDiscoveryRunRequest = z.input<typeof StartDiscoveryRunRequestSchema>;

export const DiscoveryRunQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
  cursor: z.string().min(1).max(512).optional(),
});
export type DiscoveryRunQuery = z.infer<typeof DiscoveryRunQuerySchema>;

export const DiscoveryRunPageSchema = z.object({
  data: z.array(DiscoveryRunSchema),
  nextCursor: z.string().nullable(),
});
export type DiscoveryRunPage = z.infer<typeof DiscoveryRunPageSchema>;
