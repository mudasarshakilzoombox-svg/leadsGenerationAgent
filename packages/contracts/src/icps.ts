import { z } from 'zod';
import { CountryCodeSchema } from './country-codes.js';
import {
  DepartmentSchema,
  EmployeeRangeSchema,
  IndustrySchema,
  RevenueRangeSchema,
  SenioritySchema,
} from './taxonomy.js';
import { ScoringWeightsSchema } from './scoring.js';

/**
 * Ideal customer profiles (PRD ICP-01 to ICP-03, ADR-0042). Every version of one ICP shares a
 * `lineageId`; at most one version per lineage is ACTIVE. Editing an ACTIVE version creates a
 * new DRAFT version; the active one stays live until the new one is activated.
 */

const text = (max: number) => z.string().trim().min(1).max(max);
const chips = (maxItems: number, max: number) => z.array(text(max)).max(maxItems);
const DOMAIN = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export const ICP_STATUS_VALUES = ['DRAFT', 'ACTIVE', 'ARCHIVED'] as const;
export const IcpStatusSchema = z.enum(ICP_STATUS_VALUES);
export type IcpStatus = z.infer<typeof IcpStatusSchema>;

export const FirmographicsSchema = z.strictObject({
  industries: z.array(IndustrySchema).max(20),
  employeeRanges: z.array(EmployeeRangeSchema).max(8),
  revenueRanges: z.array(RevenueRangeSchema).max(7),
  /** Any country the client chooses (owner decision 2026-11-30, ADR-0042). */
  countries: z.array(CountryCodeSchema).max(60),
  technologies: chips(20, 60),
  keywords: chips(20, 60),
});
export type Firmographics = z.infer<typeof FirmographicsSchema>;

export const ExclusionsSchema = z.strictObject({
  industries: z.array(IndustrySchema).max(20),
  countries: z.array(CountryCodeSchema).max(60),
  domains: z
    .array(z.string().trim().toLowerCase().regex(DOMAIN, 'Enter a domain like example.com.'))
    .max(200),
});
export type Exclusions = z.infer<typeof ExclusionsSchema>;

export const PersonaSchema = z.strictObject({
  /** Present for an existing persona; omitted for a new one. */
  id: z.uuid().optional(),
  name: text(120),
  titleKeywords: chips(15, 80).min(1, 'Add at least one job title.'),
  seniorities: z.array(SenioritySchema).max(8),
  departments: z.array(DepartmentSchema).max(8),
  painPoints: chips(8, 200),
  goals: chips(8, 200),
});
export type Persona = z.infer<typeof PersonaSchema>;

export const UpdateIcpRequestSchema = z
  .strictObject({
    name: text(120),
    offeringIds: z.array(z.uuid()).max(30),
    firmographics: FirmographicsSchema,
    exclusions: ExclusionsSchema,
    painPoints: chips(12, 200),
    buyingTriggers: chips(12, 200),
    rationale: z.string().trim().max(2000).nullable(),
    personas: z.array(PersonaSchema).min(1, 'Keep at least one persona.').max(5),
    /** Score weights for this ICP (SCO-01 AC2). */
    scoringWeights: ScoringWeightsSchema,
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Change at least one field.');
export type UpdateIcpRequest = z.infer<typeof UpdateIcpRequestSchema>;

export const IcpDetailSchema = z.object({
  id: z.uuid(),
  lineageId: z.uuid(),
  businessProfileId: z.uuid(),
  name: z.string(),
  status: IcpStatusSchema,
  version: z.int().positive(),
  previousVersionId: z.uuid().nullable(),
  offeringIds: z.array(z.uuid()),
  firmographics: FirmographicsSchema,
  exclusions: ExclusionsSchema,
  painPoints: z.array(z.string()),
  buyingTriggers: z.array(z.string()),
  rationale: z.string().nullable(),
  personas: z.array(PersonaSchema.extend({ id: z.uuid() })),
  /** The weights in use: the PRD defaults until someone changes them (SCO-01 AC2). */
  scoringWeights: ScoringWeightsSchema,
  origin: z.enum(['AI', 'USER']),
  activatedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  rowVersion: z.int().positive(),
  /** Set when this version is ACTIVE and a newer DRAFT version is being edited. */
  draftVersionId: z.uuid().nullable(),
});
export type IcpDetail = z.infer<typeof IcpDetailSchema>;

export const IcpVersionSchema = z.object({
  id: z.uuid(),
  version: z.int().positive(),
  status: IcpStatusSchema,
  name: z.string(),
  activatedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type IcpVersion = z.infer<typeof IcpVersionSchema>;

export const IcpVersionsSchema = z.object({ data: z.array(IcpVersionSchema) });

// ------------------------------------------------------------------ generation (ICP-01)

/** ICP-01 AC3: optional hints before generating. */
export const IcpHintsSchema = z.strictObject({
  bestCustomers: chips(20, 120).default([]),
  dealSize: z.string().trim().max(120).nullable().default(null),
  countries: z.array(CountryCodeSchema).max(60).default([]),
  excludeCompanies: chips(50, 120).default([]),
  /** Free text for the strategist (AIC-PRE-12: ≤ 500 characters, acceptable-use checked). */
  notes: z.string().trim().max(500).nullable().default(null),
});
export type IcpHints = z.infer<typeof IcpHintsSchema>;
export type IcpHintsInput = z.input<typeof IcpHintsSchema>;

export const GenerateIcpsRequestSchema = z.strictObject({
  hints: IcpHintsSchema.default({
    bestCustomers: [],
    dealSize: null,
    countries: [],
    excludeCompanies: [],
    notes: null,
  }),
});
export type GenerateIcpsRequest = z.input<typeof GenerateIcpsRequestSchema>;

export const ICP_GENERATION_STATUS_VALUES = ['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED'] as const;

export const IcpGenerationSchema = z.object({
  id: z.uuid(),
  businessProfileId: z.uuid(),
  status: z.enum(ICP_GENERATION_STATUS_VALUES),
  trigger: z.enum(['AUTO', 'MANUAL']),
  /** Progress steps: reading → proposing → done (failed). */
  step: z.enum(['queued', 'reading', 'proposing', 'done', 'failed']),
  icpIds: z.array(z.uuid()),
  credits: z.number().nonnegative(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
});
export type IcpGeneration = z.infer<typeof IcpGenerationSchema>;

export const IcpLineageSummarySchema = z.object({
  lineageId: z.uuid(),
  /** The newest version (a DRAFT successor if one is being edited). */
  latest: IcpVersionSchema,
  /** The ACTIVE version, if any. */
  active: IcpVersionSchema.nullable(),
  versions: z.int().positive(),
  personas: z.int().nonnegative(),
  industries: z.array(z.string()),
  countries: z.array(z.string()),
});
export type IcpLineageSummary = z.infer<typeof IcpLineageSummarySchema>;

export const ProfileIcpsSchema = z.object({
  data: z.array(IcpLineageSummarySchema),
  latestGeneration: IcpGenerationSchema.nullable(),
  /** What the next "Generate ICPs" costs (PRD §8.4: the first 3 per profile are free). */
  nextGeneration: z.object({
    credits: z.number().nonnegative(),
    free: z.boolean(),
    freeRemaining: z.int().nonnegative(),
  }),
});
export type ProfileIcps = z.infer<typeof ProfileIcpsSchema>;

/** "Compare with previous" (ICP-03): the fields that changed from the previous version. */
export const IcpCompareSchema = z.object({
  previous: IcpVersionSchema.nullable(),
  changes: z.array(z.object({ field: z.string(), before: z.unknown(), after: z.unknown() })),
});
export type IcpCompare = z.infer<typeof IcpCompareSchema>;
