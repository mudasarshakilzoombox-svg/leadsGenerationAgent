import type {
  CompanyQuery,
  Department,
  EmployeeRange,
  Industry,
  PeopleQuery,
  ProviderKey,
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

// ---------------------------------------------------------------- enrichment ports (ADR-0050)

export interface FoundEmail {
  email: string;
  /** Provider's confidence 0-100, when it gives one. */
  confidence: number | null;
}

export interface EmailFinderProvider {
  /** The most likely business address of a named person at a company domain, or null. */
  findEmail(
    http: ProviderHttp,
    person: { firstName: string; lastName: string; domain: string },
  ): Promise<FoundEmail | null>;
}

/** Firmographics in our vocabulary; null where the provider does not say (never guessed). */
export interface CompanyProfile {
  name: string | null;
  industry: Industry | null;
  employeeRange: EmployeeRange | null;
  employeeCount: number | null;
  /** ISO 3166-1 alpha-2. */
  hqCountry: string | null;
  hqRegion: string | null;
  hqCity: string | null;
  description: string | null;
  foundedYear: number | null;
  technologies: string[];
}

export interface CompanyEnrichmentProvider {
  /** What the provider knows about the company at this domain, or null when unknown. */
  enrichCompany(http: ProviderHttp, domain: string): Promise<CompanyProfile | null>;
}

/** A verifier's answer mapped to our result (INTEGRATIONS.md §5, ADR-0050). */
export type VerificationResult =
  'VALID' | 'INVALID' | 'CATCH_ALL' | 'UNKNOWN' | 'DISPOSABLE' | 'ROLE';

export interface EmailCheck {
  result: VerificationResult;
  /** The provider's own detail (e.g. `mailbox_not_found`), for support. */
  subStatus: string | null;
  /** The provider's result flags only, trimmed for storage (no other personal data). */
  raw: Record<string, string | boolean | null>;
}

export interface EmailVerifierProvider {
  /** Verifies one address through the provider's API (never SMTP probing from our servers). */
  verifyEmail(http: ProviderHttp, email: string): Promise<EmailCheck>;
}

// ---------------------------------------------------------------- mailbox ports (ADR-0054)

/** Our OAuth app at the provider (from the server env), and where the provider sends users back. */
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/** A token answer. Secrets: kept in memory, sealed by the vault, never logged. */
export interface OAuthTokenSet {
  accessToken: string;
  /** null when the provider kept the previous refresh token (Google refreshes). */
  refreshToken: string | null;
  expiresInSeconds: number;
  /** Granted scopes as the provider reports them (space-separated in the answer). */
  scopes: string[];
}

export interface MailboxOAuthPort {
  /** The authorization code grant with PKCE (RFC 6749 §4.1, RFC 7636). */
  exchangeCode(
    http: ProviderHttp,
    client: OAuthClient,
    grant: { code: string; codeVerifier: string },
  ): Promise<OAuthTokenSet>;
  /** A new access token; `invalid_grant` (revoked, expired) is an AUTH failure. */
  refresh(http: ProviderHttp, client: OAuthClient, refreshToken: string): Promise<OAuthTokenSet>;
  /** Revokes a token at the provider, when it has a revocation endpoint (Google). */
  revoke?(http: ProviderHttp, token: string): Promise<void>;
}

/** The mailbox behind an access token (no name or other profile data). */
export interface MailboxAccount {
  /** Stable account id at the provider (Graph user id; for Gmail the normalised address). */
  id: string;
  email: string;
  /** Gmail `historyId`: the sync cursor starts here, so old mail is never imported. */
  historyId: string | null;
}

export interface MailboxApiPort {
  /** Who the token belongs to (Graph `/me`, Gmail `users.getProfile`). */
  account(http: ProviderHttp): Promise<MailboxAccount>;
  /** Reads the inbox folder or label: proves read access without reading any message. */
  checkInbox(http: ProviderHttp): Promise<void>;
  /**
   * Sends one raw RFC 5322 message as the mailbox (ADR-0060). Called with a single attempt: a
   * send is never repeated by the wrapper, and a timeout means "maybe sent".
   */
  sendMime?(http: ProviderHttp, message: OutboundMime): Promise<SentMime>;
  /** Whether a message with this RFC Message-ID (with angle brackets) is in the sent mail. */
  findSent?(http: ProviderHttp, rfcMessageId: string): Promise<boolean>;
  /**
   * New inbox messages since a cursor (inbox sync, ADR-0063), oldest first, with the cursor to
   * store once they are processed. A lost cursor (Graph 410, Gmail 404) restarts from
   * `resyncSince` and says so; the caller's dedupe makes the replay safe.
   */
  inboxChanges?(
    http: ProviderHttp,
    cursor: InboxCursor | null,
    opts: {
      limit: number;
      /** Where a lost cursor restarts (now − 3 days, 07 §7.1). */
      resyncSince: Date;
      /** Where a missing cursor starts: no old mail is imported. */
      now: Date;
    },
  ): Promise<InboxChanges>;
  /** One message as raw RFC 5322 bytes; only its headers when it is too large (`truncated`). */
  rawMessage?(http: ProviderHttp, id: string): Promise<{ raw: Buffer; truncated: boolean }>;
}

/** A provider's inbox sync position, stored as JSON in `inbox_connections.sync_cursor`. */
export type InboxCursor = Readonly<Record<string, unknown>>;

export interface InboxChanges {
  messages: { id: string; threadId: string | null; receivedAt: Date | null }[];
  cursor: InboxCursor;
  /** The stored cursor was lost and sync restarted from `resyncSince`. */
  resynced: boolean;
  /** More changes wait: sync again right away. */
  more: boolean;
}

/** One outbound message for a mail API: the raw RFC 5322 bytes and the provider thread, if any. */
export interface OutboundMime {
  raw: Buffer;
  /** Gmail thread id of the conversation, so follow-ups stay in the sender's thread. */
  threadId: string | null;
}

export interface SentMime {
  /** The provider's id for the sent message, when its answer has one (Gmail; Graph answers 202). */
  providerMessageId: string | null;
  providerThreadId: string | null;
}

// ---------------------------------------------------------------- payments (ADR-0019, ADR-0069)
// Provider answers trimmed to what billing needs: ids, amounts, dates and states. Never a payer's
// name, address or card.

export interface PaymentLine {
  priceId: string;
  quantity: number;
}

/** What we attached when the checkout was created; it proves whose payment this is. */
export interface PaymentRef {
  workspaceId: string | null;
  checkoutId: string | null;
}

export interface PaymentSubscription {
  id: string;
  customerId: string;
  status: 'ACTIVE' | 'PAST_DUE' | 'CANCELED' | 'INCOMPLETE' | 'UNPAID';
  items: Array<PaymentLine & { itemId: string }>;
  periodStart: Date;
  periodEnd: Date;
  /** It ends then instead of renewing. */
  cancelAt: Date | null;
  endedAt: Date | null;
  latestInvoiceId: string | null;
  scheduleId: string | null;
  /** A change that waits for its payment. */
  hasPendingUpdate: boolean;
  ref: PaymentRef;
}

export interface PaymentInvoice {
  id: string;
  customerId: string | null;
  subscriptionId: string | null;
  status: 'DRAFT' | 'OPEN' | 'PAID' | 'UNCOLLECTIBLE' | 'VOID';
  /** The provider's reason: first payment, renewal, change, or something else. */
  reason: 'CREATE' | 'CYCLE' | 'UPDATE' | 'OTHER';
  amountPaidMinor: number;
  amountDueMinor: number;
  currency: string;
  createdAt: Date;
  attempts: number;
  /** Where the customer can pay an open invoice. */
  payUrl: string | null;
  lines: Array<{
    priceId: string;
    amountMinor: number;
    quantity: number;
    start: Date;
    end: Date;
    proration: boolean;
  }>;
  ref: PaymentRef;
}

export interface PaymentCheckout {
  id: string;
  /** null once it is finished or expired. */
  url: string | null;
  status: 'OPEN' | 'COMPLETE' | 'EXPIRED';
  /** The money has arrived (delayed methods finish the page first and pay later). */
  paid: boolean;
  customerId: string | null;
  subscriptionId: string | null;
  paymentId: string | null;
  amountMinor: number | null;
  currency: string | null;
  createdAt: Date;
  ref: PaymentRef;
}

export interface PaymentCharge {
  id: string;
  paymentId: string | null;
  customerId: string | null;
  currency: string;
  amountMinor: number;
  refundedMinor: number;
  /** Refunded in full. */
  refunded: boolean;
}

export interface NewCheckout {
  mode: 'SUBSCRIPTION' | 'PACK';
  lines: PaymentLine[];
  ref: { workspaceId: string; checkoutId: string };
  /** The workspace's customer at the provider, when it has one. */
  customerId: string | null;
  successUrl: string;
  cancelUrl: string;
  expiresAt: Date;
}

/** Lines of a changed subscription: an existing item keeps its id; quantity 0 switches it off. */
export type ChangedItem = PaymentLine & { itemId: string | null };

export interface PaymentsPort {
  createCheckout(http: ProviderHttp, key: string, input: NewCheckout): Promise<PaymentCheckout>;
  getCheckout(http: ProviderHttp, id: string): Promise<PaymentCheckout>;
  /** The checkout a payment came from, if any. */
  findCheckout(http: ProviderHttp, paymentId: string): Promise<PaymentCheckout | null>;
  expireCheckout(http: ProviderHttp, key: string, id: string): Promise<PaymentCheckout>;
  createPortal(
    http: ProviderHttp,
    key: string,
    input: { customerId: string; returnUrl: string },
  ): Promise<{ url: string }>;
  getSubscription(http: ProviderHttp, id: string): Promise<PaymentSubscription>;
  /** What a change would cost now, tax included. */
  previewChange(
    http: ProviderHttp,
    input: { subscriptionId: string; items: ChangedItem[]; pricedAt: number },
  ): Promise<{ dueNowMinor: number; currency: string }>;
  /** Charges the difference now; the change applies only when that payment succeeds. */
  changeNow(
    http: ProviderHttp,
    key: string,
    input: { subscriptionId: string; items: ChangedItem[]; pricedAt: number },
  ): Promise<PaymentSubscription>;
  /** Plans the change for the end of the paid period. Returns the schedule id. */
  changeAtPeriodEnd(
    http: ProviderHttp,
    key: string,
    input: { subscription: PaymentSubscription; lines: PaymentLine[]; yearly: boolean },
  ): Promise<string>;
  releaseSchedule(http: ProviderHttp, key: string, scheduleId: string): Promise<void>;
  setCancelAtPeriodEnd(
    http: ProviderHttp,
    key: string,
    id: string,
    cancel: boolean,
  ): Promise<PaymentSubscription>;
  cancelNow(http: ProviderHttp, key: string, id: string): Promise<PaymentSubscription>;
  getInvoice(http: ProviderHttp, id: string): Promise<PaymentInvoice>;
  /** Newest first. */
  paidInvoices(http: ProviderHttp, subscriptionId: string): Promise<PaymentInvoice[]>;
  getCharge(http: ProviderHttp, id: string): Promise<PaymentCharge>;
}

/**
 * A vendor adapter (INTEGRATIONS.md §1.1). Every adapter can test a credential; capability
 * ports are optional and declared per provider.
 */
export interface ProviderAdapter {
  readonly key: ProviderKey;
  /** Auth headers for a credential. */
  authHeaders(secret: string): Record<string, string>;
  /**
   * Query parameters for a credential, for providers that only accept the key in the URL
   * (MillionVerifier). Avoid when headers work: the URL is redacted from every error and log.
   */
  authQuery?(secret: string): Record<string, string>;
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
  readonly emailFinder?: EmailFinderProvider;
  readonly companyEnrichment?: CompanyEnrichmentProvider;
  readonly emailVerifier?: EmailVerifierProvider;
  readonly mailboxOAuth?: MailboxOAuthPort;
  readonly mailboxApi?: MailboxApiPort;
  readonly payments?: PaymentsPort;
}
