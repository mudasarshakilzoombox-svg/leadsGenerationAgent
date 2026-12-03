import type {
  ByokProviderKey,
  CompanyQuery,
  Department,
  PeopleQuery,
  Seniority,
} from '@lga/contracts';
import type { ProviderFailureKind } from '../domain/index.js';
import type { ProviderHttp } from './provider-http.js';

/** What a successful credential test learned (no personal data: no account email or name). */
export interface CredentialCheck {
  /** e.g. the provider plan name, for the success message. */
  plan: string | null;
}

// ---------------------------------------------------------------- capability ports (ADR-0047)
// Inputs and outputs use our own vocabulary (contracts/taxonomy). Each adapter maps to and from
// its provider's terms and trims responses to the fields we store (INTEGRATIONS.md §1.3).

export interface CompanyCandidate {
  /** Lower-case registrable domain. */
  domain: string;
  name: string | null;
  /** Named (non-generic) addresses the provider knows at this domain, when it says. */
  personalEmails: number | null;
}

export interface CompanySearchResult {
  /** Companies the provider matches in total. */
  total: number;
  companies: CompanyCandidate[];
  /** Plan fields this provider could not filter on (for the user's notes). */
  ignored: string[];
}

export interface CompanySearchProvider {
  /** Companies matching the query, at most `limit` (one page). */
  searchCompanies(
    http: ProviderHttp,
    query: CompanyQuery,
    limit: number,
  ): Promise<CompanySearchResult>;
}

export interface PersonCandidate {
  email: string;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  seniority: Seniority | null;
  department: Department | null;
  /** Profile URL from the licensed provider (no LinkedIn scraping; AGENTS.md). */
  linkedinUrl: string | null;
  /** Provider's confidence 0-100, when it gives one. */
  confidence: number | null;
}

export interface DomainPeopleResult {
  domain: string;
  organization: string | null;
  /** The domain is a webmail provider (not a company). */
  webmail: boolean;
  /** The domain is a disposable-email service. */
  disposable: boolean;
  people: PersonCandidate[];
}

export interface PeopleAtDomainProvider {
  /** Named business contacts at one company domain (never generic inboxes). */
  searchDomain(
    http: ProviderHttp,
    domain: string,
    people: PeopleQuery,
    limit: number,
  ): Promise<DomainPeopleResult>;
}

export interface SearchQuotaProvider {
  /** Searches left on the customer's provider plan this period, or null when unknown. */
  searchesRemaining(http: ProviderHttp): Promise<number | null>;
}

/**
 * A vendor adapter (INTEGRATIONS.md §1.1). Every adapter can test a credential; capability
 * ports are optional and declared per provider.
 */
export interface ProviderAdapter {
  readonly key: ByokProviderKey;
  /** Auth headers for a credential. Keys never go in the URL. */
  authHeaders(secret: string): Record<string, string>;
  /** The provider's error text from an error body, if any. */
  errorMessage(body: unknown): string | null;
  /**
   * Provider-specific failure kind for an error answer, when the generic HTTP mapping is wrong
   * for this provider (e.g. Hunter uses 403 for rate limits). `null` uses the generic mapping.
   */
  classifyFailure?(
    status: number,
    body: unknown,
    retryAfter: string | null,
  ): ProviderFailureKind | null;
  /** A cheap, side-effect-free call that proves the key works. */
  testCredentials(http: ProviderHttp): Promise<CredentialCheck>;
  readonly companySearch?: CompanySearchProvider;
  readonly peopleAtDomain?: PeopleAtDomainProvider;
  readonly searchQuota?: SearchQuotaProvider;
}
