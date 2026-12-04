// Compliance part 1 (PRD CMP-01, CMP-02, ADR-0051): the suppression list and the recipient
// country policy. The country catalog itself is server code (core platform/compliance); the
// attestation texts live here so the UI shows exactly the text the API records.
// dashboard.ts imports this file (contact rows carry the country policy), so nothing here may
// import dashboard.ts: the list shapes below repeat its `Page` and `ListQuerySchema`.
import { z } from 'zod';
import { CountryCodeSchema } from './taxonomy.js';

const id = z.uuid();
const iso = z.iso.datetime();

// ------------------------------------------------------------------ suppression list

export const SUPPRESSION_REASONS = [
  'UNSUBSCRIBED',
  'HARD_BOUNCE',
  'COMPLAINT',
  'MANUAL',
  'ERASURE_REQUEST',
  'OBJECTION',
  'EXISTING_CUSTOMER',
  'COMPETITOR',
  'INVALID_ADDRESS',
] as const;
export const SuppressionReasonSchema = z.enum(SUPPRESSION_REASONS);
export type SuppressionReason = z.infer<typeof SuppressionReasonSchema>;

/**
 * Entries that record the person's own choice or a legal request (owner decision 2026-12-04):
 * nobody can remove them, so the person is never contacted or re-imported again.
 */
export const PROTECTED_SUPPRESSION_REASONS = [
  'UNSUBSCRIBED',
  'COMPLAINT',
  'ERASURE_REQUEST',
  'OBJECTION',
] as const satisfies readonly SuppressionReason[];

export function isProtectedSuppression(reason: SuppressionReason): boolean {
  return (PROTECTED_SUPPRESSION_REASONS as readonly string[]).includes(reason);
}

/** Reasons a user can choose when adding entries by hand or by CSV. */
export const MANUAL_SUPPRESSION_REASONS = [
  'MANUAL',
  'EXISTING_CUSTOMER',
  'COMPETITOR',
] as const satisfies readonly SuppressionReason[];
export const ManualSuppressionReasonSchema = z.enum(MANUAL_SUPPRESSION_REASONS);

export const SUPPRESSION_KINDS = ['EMAIL', 'DOMAIN'] as const;
export const SuppressionKindSchema = z.enum(SUPPRESSION_KINDS);
export type SuppressionKind = z.infer<typeof SuppressionKindSchema>;

const EMAIL_MESSAGE = 'Enter a valid email address.';
const DOMAIN_MESSAGE = 'Enter a domain such as acme.com.';
export const SuppressionEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email(EMAIL_MESSAGE));
/** A domain. A pasted URL is reduced to its host; leading "www." and a trailing dot are dropped. */
export const SuppressionDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .transform((v) =>
    (v.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0] ?? '')
      .replace(/^www\./, '')
      .replace(/\.$/, ''),
  )
  .pipe(
    z
      .string()
      .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/, {
        message: DOMAIN_MESSAGE,
      }),
  );

export const SuppressionItemSchema = z.object({
  id,
  kind: SuppressionKindSchema,
  /** Null when only the hash is kept (after an erasure request). */
  email: z.string().nullable(),
  domain: z.string().nullable(),
  hashedOnly: z.boolean(),
  reason: SuppressionReasonSchema,
  protected: z.boolean(),
  note: z.string().nullable(),
  /** Where the entry came from: `manual`, `csv`, `email_verification`, ... */
  sourceType: z.string().nullable(),
  createdAt: iso,
});
export type SuppressionItem = z.infer<typeof SuppressionItemSchema>;
export const SuppressionListSchema = z.object({
  data: z.array(SuppressionItemSchema),
  nextCursor: z.string().nullable(),
});
export type SuppressionList = z.infer<typeof SuppressionListSchema>;

export const SuppressionListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
  q: z
    .string()
    .trim()
    .max(254)
    .optional()
    .transform((v) => (v ? v : undefined)),
  kind: SuppressionKindSchema.optional(),
  reason: SuppressionReasonSchema.optional(),
});
export type SuppressionListQuery = z.infer<typeof SuppressionListQuerySchema>;

/** PRD CMP-01 AC1: add one address or one domain. */
export const CreateSuppressionRequestSchema = z
  .strictObject({
    email: SuppressionEmailSchema.optional(),
    domain: SuppressionDomainSchema.optional(),
    reason: ManualSuppressionReasonSchema,
    note: z.string().trim().max(500).optional(),
  })
  .refine((v) => Boolean(v.email) !== Boolean(v.domain), {
    message: 'Enter an email address or a domain.',
    path: ['email'],
  });
export type CreateSuppressionRequest = z.infer<typeof CreateSuppressionRequestSchema>;

export const CreateSuppressionResponseSchema = z.object({
  suppression: SuppressionItemSchema,
  alreadySuppressed: z.boolean(),
});
export type CreateSuppressionResponse = z.infer<typeof CreateSuppressionResponseSchema>;

/** CSV upload limits (synchronous processing, ADR-0051). */
export const SUPPRESSION_IMPORT_MAX_BYTES = 1_000_000;
export const SUPPRESSION_IMPORT_MAX_ROWS = 10_000;
export const SUPPRESSION_IMPORT_ERROR_LIMIT = 50;

export const SUPPRESSION_IMPORT_ERRORS = ['INVALID_VALUE'] as const;

/** POST /suppressions/import?reason=: the reason given to every entry of the file. */
export const SuppressionImportQuerySchema = z.object({
  reason: ManualSuppressionReasonSchema.default('MANUAL'),
});
export type SuppressionImportQuery = z.infer<typeof SuppressionImportQuerySchema>;
export const SuppressionImportResultSchema = z.object({
  added: z.number().int().min(0),
  alreadySuppressed: z.number().int().min(0),
  invalid: z.number().int().min(0),
  /** The first rows that could not be read (1-based data rows, header excluded). */
  errors: z.array(
    z.object({ row: z.number().int().min(1), code: z.enum(SUPPRESSION_IMPORT_ERRORS) }),
  ),
});
export type SuppressionImportResult = z.infer<typeof SuppressionImportResultSchema>;

// ------------------------------------------------------------------ country policy

export const COUNTRY_POLICIES = ['ALLOW', 'ALLOW_WITH_WARNING', 'BLOCK_WITHOUT_CONSENT'] as const;
export const CountryPolicySchema = z.enum(COUNTRY_POLICIES);
export type CountryPolicy = z.infer<typeof CountryPolicySchema>;

/** What the policy means for one contact right now (enrollment and SendPolicy SP-07 use it). */
export const COUNTRY_POLICY_STATUSES = ['ALLOWED', 'NEEDS_ATTESTATION', 'BLOCKED'] as const;
export const CountryPolicyStatusSchema = z.enum(COUNTRY_POLICY_STATUSES);
export type CountryPolicyStatus = z.infer<typeof CountryPolicyStatusSchema>;

export const COUNTRY_POLICY_REASONS = [
  'LAUNCH_MARKET',
  'IMPLIED_CONSENT_ATTESTED',
  'IMPLIED_CONSENT_MISSING',
  'WARNING_ATTESTED',
  'WARNING_ATTESTATION_MISSING',
  'OVERRIDE_ATTESTED',
  'CONSENT_ON_RECORD',
  'CONSENT_REQUIRED',
] as const;
export const CountryPolicyReasonSchema = z.enum(COUNTRY_POLICY_REASONS);
export type CountryPolicyReason = z.infer<typeof CountryPolicyReasonSchema>;

export const COMPLIANCE_ATTESTATION_KEYS = ['IMPLIED_CONSENT_CA_AU', 'WARNING_COUNTRIES'] as const;
export const ComplianceAttestationKeySchema = z.enum(COMPLIANCE_ATTESTATION_KEYS);
export type ComplianceAttestationKey = z.infer<typeof ComplianceAttestationKeySchema>;

/**
 * The texts an Admin accepts (PRD CMP-02 AC2, SECURITY §10.2). Changing a text means a new
 * version: earlier acceptances stay on record but no longer count, so the Admin accepts again.
 */
export const ATTESTATION_TEXTS = {
  IMPLIED_CONSENT_CA_AU: {
    version: '2026-12-04.1',
    title: 'Canada and Australia: implied consent',
    text:
      'Canada (CASL) and Australia (Spam Act) require consent for commercial email. For people in ' +
      'these countries we will only email business addresses that are conspicuously published, ' +
      'for example on their company website, that relate to the person’s role, and that are not ' +
      'published with a statement refusing unsolicited messages. Every email identifies us and ' +
      'includes a working unsubscribe link.',
  },
  WARNING_COUNTRIES: {
    version: '2026-12-04.1',
    title: 'Countries outside the launch markets',
    text:
      'Email rules outside the launch markets (United States, United Kingdom, Ireland, Canada and ' +
      'Australia) differ by country, and some require prior consent even for business email. ' +
      'Before contacting people in these countries, or people whose country is unknown, we have ' +
      'checked that our outreach is lawful there, and we take responsibility for it.',
  },
  COUNTRY_OVERRIDE: {
    version: '2026-12-04.1',
    title: 'Change the policy for one country',
    text:
      'I confirm that we have checked the email rules for this country and that the new setting ' +
      'is lawful for our outreach. We take responsibility for this choice. The change is recorded ' +
      'with my name and the time.',
  },
} as const;

/** Stored in workspaces.settings (DATABASE_DESIGN §4, ADR-0051). */
export const AttestationRecordSchema = z.object({
  attestedByUserId: id,
  attestedAt: iso,
  textVersion: z.string().max(40),
});
export type AttestationRecord = z.infer<typeof AttestationRecordSchema>;

export const CountryPolicyOverrideSchema = AttestationRecordSchema.extend({
  policy: CountryPolicySchema,
});
export type CountryPolicyOverride = z.infer<typeof CountryPolicyOverrideSchema>;

export const CountryPolicyOverridesSchema = z.partialRecord(
  CountryCodeSchema,
  CountryPolicyOverrideSchema,
);
export const ComplianceAttestationsSchema = z.partialRecord(
  ComplianceAttestationKeySchema,
  AttestationRecordSchema,
);

const AcceptanceSchema = z.strictObject({
  accepted: z.literal(true, { message: 'Read and accept the statement first.' }),
  textVersion: z.string().max(40),
});

/** PUT /compliance/country-policy/overrides/:country. */
export const SetCountryOverrideRequestSchema = z.strictObject({
  policy: CountryPolicySchema,
  attestation: AcceptanceSchema,
});
export type SetCountryOverrideRequest = z.infer<typeof SetCountryOverrideRequestSchema>;

/** POST /compliance/country-policy/attestations/:key. */
export const AcceptAttestationRequestSchema = AcceptanceSchema;
export type AcceptAttestationRequest = z.infer<typeof AcceptAttestationRequestSchema>;

export const CountryPolicyEvaluationSchema = z.object({
  policy: CountryPolicySchema,
  status: CountryPolicyStatusSchema,
  reason: CountryPolicyReasonSchema,
  /** The contact has no country: treated as a warning country. */
  unknownCountry: z.boolean(),
  /** Extra guidance for the country (for example GB sole traders). */
  note: z.string().nullable(),
});
export type CountryPolicyEvaluation = z.infer<typeof CountryPolicyEvaluationSchema>;

const PersonStampSchema = z.object({
  at: iso,
  byName: z.string().nullable(),
  textVersion: z.string(),
  /** False when the text changed since it was accepted: accept again. */
  current: z.boolean(),
});

export const CountryPolicyRowSchema = z.object({
  /** ISO code, or `UNKNOWN` for contacts without a country. */
  code: z.union([CountryCodeSchema, z.literal('UNKNOWN')]),
  defaultPolicy: CountryPolicySchema,
  override: CountryPolicyOverrideSchema.pick({ policy: true })
    .extend(PersonStampSchema.shape)
    .nullable(),
  effectivePolicy: CountryPolicySchema,
  /** Status for a contact without CONSENT (BLOCK countries allow CONSENT contacts). */
  status: CountryPolicyStatusSchema,
  reason: CountryPolicyReasonSchema,
  launchMarket: z.boolean(),
  note: z.string().nullable(),
});
export type CountryPolicyRow = z.infer<typeof CountryPolicyRowSchema>;

export const CountryPolicyViewSchema = z.object({
  version: z.string(),
  attestations: z.object({
    IMPLIED_CONSENT_CA_AU: PersonStampSchema.nullable(),
    WARNING_COUNTRIES: PersonStampSchema.nullable(),
  }),
  countries: z.array(CountryPolicyRowSchema),
});
export type CountryPolicyView = z.infer<typeof CountryPolicyViewSchema>;
