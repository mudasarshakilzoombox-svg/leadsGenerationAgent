// Records management (PRD DISC-05, DISC-06, CMP-03, ADR-0049): manual add and edit, bulk actions,
// lead lists and the contacts export. Reads (lists, details) are in dashboard.ts.
import { z } from 'zod';
import { ContactListQuerySchema } from './dashboard.js';
import { LawfulBasisSchema } from './imports.js';
import { CountryCodeSchema, EmployeeRangeSchema, IndustrySchema } from './taxonomy.js';

const id = z.uuid();

const text = (max: number) => z.string().trim().max(max);
/** Optional text: blank → null (clears the field on edit). */
const optionalText = (max: number) =>
  text(max)
    .nullable()
    .optional()
    .transform((v) => (v ? v : v === undefined ? undefined : null));

const EMAIL_MESSAGE = 'Enter a valid business email address.';
const email = z.string().trim().toLowerCase().max(254).pipe(z.email(EMAIL_MESSAGE));
const website = text(300).min(3, 'Enter a website or domain, for example acme.com.');
const linkedinUrl = text(300).regex(/linkedin\.com\//i, 'Enter a LinkedIn profile URL.');

// ------------------------------------------------------------------ contacts

/** PRD DISC-06 AC1: one contact by hand. The lawful basis is required. */
export const CreateContactRequestSchema = z
  .strictObject({
    firstName: optionalText(100),
    lastName: optionalText(100),
    email: email.nullable().optional(),
    title: optionalText(200),
    companyName: optionalText(200),
    companyWebsite: website.nullable().optional(),
    linkedinUrl: linkedinUrl.nullable().optional(),
    country: CountryCodeSchema.nullable().optional(),
    lawfulBasis: LawfulBasisSchema,
    /** Also create a lead for this ACTIVE ICP. */
    icpId: id.nullable().optional(),
  })
  .refine((v) => Boolean(v.email || (v.firstName && v.lastName)), {
    message: 'Enter an email, or a first and last name.',
    path: ['email'],
  });
export type CreateContactRequest = z.infer<typeof CreateContactRequestSchema>;

/** Fields a user may edit on a contact (each change is recorded as MANUAL provenance). */
export const CONTACT_EDIT_FIELDS = [
  'firstName',
  'lastName',
  'email',
  'title',
  'linkedinUrl',
  'country',
] as const;
export type ContactEditField = (typeof CONTACT_EDIT_FIELDS)[number];

export const UpdateContactRequestSchema = z
  .strictObject({
    firstName: optionalText(100),
    lastName: optionalText(100),
    email: email.nullable().optional(),
    title: optionalText(200),
    linkedinUrl: linkedinUrl.nullable().optional(),
    country: CountryCodeSchema.nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Change at least one field.',
  });
export type UpdateContactRequest = z.infer<typeof UpdateContactRequestSchema>;

// ------------------------------------------------------------------ companies

export const CreateCompanyRequestSchema = z.strictObject({
  name: text(200).min(1, 'Enter the company name.'),
  website,
  industry: IndustrySchema.nullable().optional(),
  employeeRange: EmployeeRangeSchema.nullable().optional(),
  hqCountry: CountryCodeSchema.nullable().optional(),
});
export type CreateCompanyRequest = z.infer<typeof CreateCompanyRequestSchema>;

export const COMPANY_EDIT_FIELDS = [
  'name',
  'domain',
  'industry',
  'employeeRange',
  'hqCountry',
  'description',
] as const;
export type CompanyEditField = (typeof COMPANY_EDIT_FIELDS)[number];

export const UpdateCompanyRequestSchema = z
  .strictObject({
    name: text(200).min(1, 'Enter the company name.').optional(),
    website: website.optional(),
    industry: IndustrySchema.nullable().optional(),
    employeeRange: EmployeeRangeSchema.nullable().optional(),
    hqCountry: CountryCodeSchema.nullable().optional(),
    description: optionalText(2000),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Change at least one field.',
  });
export type UpdateCompanyRequest = z.infer<typeof UpdateCompanyRequestSchema>;

// ------------------------------------------------------------------ bulk actions

/** ADR-0049: bulk actions take up to 500 ids and run synchronously. */
export const BULK_MAX_IDS = 500;
/** Deleted records can be restored for 30 days, then they are purged (owner decision 2026-12-03). */
export const RECORD_RESTORE_DAYS = 30;

export const BULK_ACTIONS = ['exclude', 'include', 'delete', 'restore'] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];

export const BulkRequestSchema = z.strictObject({
  action: z.enum(BULK_ACTIONS),
  ids: z
    .array(id)
    .min(1, 'Select at least one record.')
    .max(BULK_MAX_IDS, `Select at most ${BULK_MAX_IDS} records at a time.`)
    .transform((ids) => [...new Set(ids)]),
  /** `exclude` only: why (shown on the record). */
  reason: optionalText(200),
});
export type BulkRequest = z.infer<typeof BulkRequestSchema>;

export const BULK_SKIP_REASONS = {
  NOT_FOUND: 'Not found',
  ALREADY: 'Already in that state',
  EMAIL_TAKEN: 'Another contact now has this email',
  DOMAIN_TAKEN: 'Another company now has this domain',
  RESTORE_EXPIRED: 'Deleted more than 30 days ago',
  SUPPRESSED: 'On the suppression list',
  CONTACT_LIMIT: 'Over the contact limit of your plan',
} as const;
export type BulkSkipReason = keyof typeof BULK_SKIP_REASONS;

export const BulkResultSchema = z.object({
  action: z.enum(BULK_ACTIONS),
  updated: z.number().int(),
  skipped: z.array(
    z.object({
      id,
      reason: z.enum(Object.keys(BULK_SKIP_REASONS) as [BulkSkipReason, ...BulkSkipReason[]]),
    }),
  ),
  /** Contacts of restored companies that stay deleted because the plan's contact limit is reached. */
  contactsNotRestored: z.number().int(),
});
export type BulkResult = z.infer<typeof BulkResultSchema>;

// ------------------------------------------------------------------ lead lists

export const CreateLeadListRequestSchema = z.strictObject({
  name: text(100).min(1, 'Enter a list name.'),
  description: optionalText(500),
});
export type CreateLeadListRequest = z.infer<typeof CreateLeadListRequestSchema>;

export const UpdateLeadListRequestSchema = z
  .strictObject({
    name: text(100).min(1, 'Enter a list name.').optional(),
    description: optionalText(500),
  })
  .refine((v) => v.name !== undefined || v.description !== undefined, {
    message: 'Change at least one field.',
  });
export type UpdateLeadListRequest = z.infer<typeof UpdateLeadListRequestSchema>;

/**
 * Owner decision 2026-12-03: add leads directly (Find Leads), or contacts for an ICP (Contacts):
 * contacts without a lead for that ICP get one first.
 */
export const AddListMembersRequestSchema = z.union([
  z.strictObject({ leadIds: z.array(id).min(1).max(BULK_MAX_IDS) }),
  z.strictObject({ contactIds: z.array(id).min(1).max(BULK_MAX_IDS), icpId: id }),
]);
export type AddListMembersRequest = z.infer<typeof AddListMembersRequestSchema>;

export const AddListMembersResultSchema = z.object({
  added: z.number().int(),
  alreadyInList: z.number().int(),
  leadsCreated: z.number().int(),
  /** Contacts that are deleted, excluded, suppressed or not found (not added). */
  skipped: z.number().int(),
});
export type AddListMembersResult = z.infer<typeof AddListMembersResultSchema>;

export const RemoveListMembersRequestSchema = z.strictObject({
  leadIds: z.array(id).min(1).max(BULK_MAX_IDS),
});
export type RemoveListMembersRequest = z.infer<typeof RemoveListMembersRequestSchema>;

export const LeadListSchema = z.object({
  id,
  name: z.string(),
  description: z.string().nullable(),
  membersCount: z.number().int(),
  createdAt: z.iso.datetime(),
});
export type LeadList = z.infer<typeof LeadListSchema>;

// ------------------------------------------------------------------ export

/** ADR-0049: Owner/Admin, recent re-auth, 10 per hour, streamed (no file kept). */
export const EXPORT_LIMIT_PER_HOUR = 10;
/** The grid's filters (no cursor or page size): the export covers every active match. */
export const ContactExportRequestSchema = ContactListQuerySchema.omit({
  cursor: true,
  limit: true,
  deleted: true,
});
export type ContactExportRequest = z.infer<typeof ContactExportRequestSchema>;

export const CONTACT_EXPORT_COLUMNS = [
  'First name',
  'Last name',
  'Full name',
  'Email',
  'Email status',
  'Title',
  'Seniority',
  'Company',
  'Company domain',
  'Country',
  'LinkedIn URL',
  'Status',
  'Source',
  'Lawful basis',
  'Added',
] as const;
