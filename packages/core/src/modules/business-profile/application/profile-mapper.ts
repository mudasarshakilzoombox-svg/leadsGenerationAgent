import type {
  AnalysisRun,
  BrandVoice,
  BusinessProfileDetail,
  EditableProfileField,
  OfferingSummary,
} from '@lga/contracts';
import { CREDIT_COSTS_MILLI, MILLICREDITS_PER_CREDIT } from '../../../platform/billing/plans.js';
import type { BusinessProfileExtraction } from '../../../platform/ai/prompts/website-extract/v1.js';
import {
  type AnalysisStatus,
  isEditableField,
  MAX_PAGES,
  offeringKey,
  PROOF_POINT_KINDS,
  type ProfileFields,
  type ProofPoint,
  RECOVERY_OPTIONS,
  stepOf,
  type ToneOfVoice,
} from '../domain/index.js';

/** What `website_analyses.extraction` holds (validated output plus review markers). */
export interface StoredExtraction {
  output: BusinessProfileExtraction;
  unverified: { offerings: string[]; proofPoints: number[] };
  aiRunId: string | null;
  /** Page id (p1, p2, …) → URL, to turn cited page ids into source links. */
  pageUrls: Record<string, string>;
  /** Set when every page was unchanged and a previous extraction was reused (no LLM call). */
  reusedFromAnalysisId?: string;
  injectionSuspected: boolean;
}

export const profileSelect = {
  id: true,
  name: true,
  websiteUrl: true,
  domain: true,
  status: true,
  summary: true,
  valueProposition: true,
  industriesServed: true,
  targetMarkets: true,
  differentiators: true,
  proofPoints: true,
  brandVoice: true,
  editedFields: true,
  lastAnalyzedAt: true,
  archivedAt: true,
  rowVersion: true,
} as const;

export interface ProfileRow {
  id: string;
  name: string;
  websiteUrl: string;
  domain: string;
  status: BusinessProfileDetail['status'];
  summary: string | null;
  valueProposition: string | null;
  industriesServed: string[];
  targetMarkets: string[];
  differentiators: unknown;
  proofPoints: unknown;
  brandVoice: unknown;
  editedFields: string[];
  lastAnalyzedAt: Date | null;
  archivedAt: Date | null;
  rowVersion: number;
}

export const analysisSelect = {
  id: true,
  businessProfileId: true,
  status: true,
  source: true,
  pagesDiscovered: true,
  pagesFetched: true,
  errorCode: true,
  errorMessage: true,
  creditsMilli: true,
  startedAt: true,
  finishedAt: true,
  createdAt: true,
} as const;

export interface AnalysisRow {
  id: string;
  businessProfileId: string;
  status: AnalysisStatus;
  source: 'CRAWL' | 'PASTED_TEXT';
  pagesDiscovered: number;
  pagesFetched: number;
  errorCode: string | null;
  errorMessage: string | null;
  creditsMilli: number;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
}

export const offeringSelect = {
  id: true,
  type: true,
  name: true,
  description: true,
  keyFeatures: true,
  useCases: true,
  pricingNotes: true,
  targetCustomerNotes: true,
  origin: true,
  sortOrder: true,
  archivedAt: true,
} as const;

export interface OfferingRow {
  id: string;
  type: 'PRODUCT' | 'SERVICE';
  name: string;
  description: string | null;
  keyFeatures: unknown;
  useCases: unknown;
  pricingNotes: string | null;
  targetCustomerNotes: string | null;
  origin: 'AI' | 'USER';
  sortOrder: number;
  archivedAt: Date | null;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** JSON columns may hold older shapes (seed data, earlier versions): normalise, never trust. */
function proofPointsOf(value: unknown): ProofPoint[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): ProofPoint[] => {
    if (!isRecord(item) || typeof item.text !== 'string' || !item.text.trim()) return [];
    const kind = (PROOF_POINT_KINDS as readonly unknown[]).includes(item.kind)
      ? (item.kind as ProofPoint['kind'])
      : 'other';
    const sourceUrl =
      typeof item.sourceUrl === 'string' && /^https?:\/\//.test(item.sourceUrl)
        ? item.sourceUrl
        : null;
    return [
      {
        text: item.text,
        kind,
        sourceUrl,
        ...(item.unverified === true ? { unverified: true } : {}),
      },
    ];
  });
}

function toneOf(brandVoice: unknown): ToneOfVoice | null {
  const tone = isRecord(brandVoice) ? brandVoice.tone : undefined;
  if (typeof tone === 'string') return tone.trim() ? { description: tone, traits: [] } : null;
  if (!isRecord(tone)) return null;
  return {
    description: typeof tone.description === 'string' ? tone.description : '',
    traits: strings(tone.traits),
  };
}

/** BIZ-05 user-set brand voice from `brand_voice` (the tone is read by `fieldsOf`). */
export function brandVoiceOf(value: unknown): BrandVoice {
  const voice = isRecord(value) ? value : {};
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);
  return {
    avoidPhrases: strings(voice.avoidPhrases),
    preferredCta: text(voice.preferredCta),
    signature: text(voice.signature),
  };
}

/** A stored extraction in the current shape, or null (older shapes are ignored). */
export function parseStoredExtraction(value: unknown): StoredExtraction | null {
  if (!isRecord(value) || !isRecord(value.output) || !isRecord(value.unverified)) return null;
  const { output, unverified } = value;
  if (typeof output.summary !== 'string' || !Array.isArray(output.offerings)) return null;
  if (!Array.isArray(unverified.offerings) || !Array.isArray(unverified.proofPoints)) return null;
  return value as unknown as StoredExtraction;
}

export function fieldsOf(row: ProfileRow): ProfileFields {
  return {
    summary: row.summary,
    valueProposition: row.valueProposition,
    industriesServed: row.industriesServed,
    targetMarkets: row.targetMarkets,
    differentiators: strings(row.differentiators),
    proofPoints: proofPointsOf(row.proofPoints),
    toneOfVoice: toneOf(row.brandVoice),
  };
}

/** Profile fields → column values (tone lives inside `brand_voice`, next to P1.2's fields). */
export function columnsOf(fields: ProfileFields, brandVoice: unknown) {
  const voice = { ...((brandVoice ?? {}) as Record<string, unknown>) };
  if (fields.toneOfVoice) voice.tone = fields.toneOfVoice;
  else delete voice.tone;
  return {
    summary: fields.summary,
    valueProposition: fields.valueProposition,
    industriesServed: fields.industriesServed,
    targetMarkets: fields.targetMarkets,
    differentiators: fields.differentiators,
    proofPoints: fields.proofPoints as unknown as object[],
    brandVoice: voice as object,
  };
}

export function toAnalysisRun(row: AnalysisRow): AnalysisRun {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    status: row.status,
    step: stepOf(row.status),
    source: row.source,
    pagesDiscovered: row.pagesDiscovered,
    pagesFetched: row.pagesFetched,
    maxPages: row.source === 'PASTED_TEXT' ? 1 : MAX_PAGES,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    options: row.status === 'FAILED' ? [...RECOVERY_OPTIONS] : [],
    credits: row.creditsMilli / MILLICREDITS_PER_CREDIT,
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** PRD §8.4: the first completed analysis of a profile is free; later ones cost 20 credits. */
export function nextAnalysisCost(completedAnalyses: number): { credits: number; free: boolean } {
  return completedAnalyses === 0
    ? { credits: 0, free: true }
    : { credits: CREDIT_COSTS_MILLI.WEBSITE_ANALYSIS / MILLICREDITS_PER_CREDIT, free: false };
}

export function toDetail(input: {
  profile: ProfileRow;
  offerings: OfferingRow[];
  latest: AnalysisRow | null;
  unverifiedOfferingNames: string[];
  completedAnalyses: number;
}): BusinessProfileDetail {
  const fields = fieldsOf(input.profile);
  const unverified = new Set(input.unverifiedOfferingNames.map(offeringKey));
  const offerings: OfferingSummary[] = [...input.offerings]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((o) => toOfferingSummary(o, unverified));
  return {
    id: input.profile.id,
    name: input.profile.name,
    websiteUrl: input.profile.websiteUrl,
    domain: input.profile.domain,
    status: input.profile.status,
    ...fields,
    editedFields: input.profile.editedFields.filter((f): f is EditableProfileField =>
      isEditableField(f),
    ),
    brandVoice: brandVoiceOf(input.profile.brandVoice),
    offerings,
    lastAnalyzedAt: input.profile.lastAnalyzedAt?.toISOString() ?? null,
    archivedAt: input.profile.archivedAt?.toISOString() ?? null,
    rowVersion: input.profile.rowVersion,
    latestAnalysis: input.latest ? toAnalysisRun(input.latest) : null,
    nextAnalysis: nextAnalysisCost(input.completedAnalyses),
  };
}

export function toOfferingSummary(
  o: OfferingRow,
  unverifiedNames: ReadonlySet<string> = new Set(),
): OfferingSummary {
  return {
    id: o.id,
    type: o.type,
    name: o.name,
    description: o.description,
    keyFeatures: strings(o.keyFeatures),
    useCases: strings(o.useCases),
    pricingNotes: o.pricingNotes,
    targetCustomerNotes: o.targetCustomerNotes,
    origin: o.origin,
    archived: o.archivedAt !== null,
    sortOrder: o.sortOrder,
    unverified: o.origin === 'AI' && !o.archivedAt && unverifiedNames.has(offeringKey(o.name)),
  };
}
