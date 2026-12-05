import {
  COUNTRY_CODES,
  DEPARTMENTS,
  EMPLOYEE_RANGES,
  type Exclusions,
  type Firmographics,
  type IcpDetail,
  type IcpGeneration,
  type IcpVersion,
  INDUSTRIES,
  REVENUE_RANGES,
  SENIORITIES,
} from '@lga/contracts';
import { MILLICREDITS_PER_CREDIT } from '../../../platform/billing/plans.js';
import { weightsOf } from '../../scoring/domain/index.js';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
/** Values from JSON columns are filtered to the vocabulary (older or seeded rows may differ). */
const among = <T extends string>(values: unknown, allowed: readonly T[]): T[] =>
  strings(values).filter((v): v is T => (allowed as readonly string[]).includes(v));

export function firmographicsOf(value: unknown): Firmographics {
  const f = isRecord(value) ? value : {};
  return {
    industries: among(f.industries, INDUSTRIES),
    employeeRanges: among(f.employeeRanges, EMPLOYEE_RANGES),
    revenueRanges: among(f.revenueRanges, REVENUE_RANGES),
    countries: among(f.countries, COUNTRY_CODES),
    technologies: strings(f.technologies),
    keywords: strings(f.keywords),
  };
}

export function exclusionsOf(value: unknown): Exclusions {
  const e = isRecord(value) ? value : {};
  return {
    industries: among(e.industries, INDUSTRIES),
    countries: among(e.countries, COUNTRY_CODES),
    domains: strings(e.domains),
  };
}

export const icpSelect = {
  id: true,
  lineageId: true,
  businessProfileId: true,
  name: true,
  status: true,
  version: true,
  previousVersionId: true,
  offeringIds: true,
  firmographics: true,
  exclusions: true,
  painPoints: true,
  buyingTriggers: true,
  rationale: true,
  scoringWeights: true,
  origin: true,
  activatedAt: true,
  createdAt: true,
  updatedAt: true,
  rowVersion: true,
  targetSegments: {
    orderBy: { priority: 'asc' as const },
    select: {
      id: true,
      name: true,
      titleKeywords: true,
      seniorities: true,
      departments: true,
      painPoints: true,
      goals: true,
    },
  },
} as const;

export interface IcpRow {
  id: string;
  lineageId: string;
  businessProfileId: string;
  name: string;
  status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  version: number;
  previousVersionId: string | null;
  offeringIds: string[];
  firmographics: unknown;
  exclusions: unknown;
  painPoints: unknown;
  buyingTriggers: unknown;
  rationale: string | null;
  scoringWeights: unknown;
  origin: 'AI' | 'USER';
  activatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  rowVersion: number;
  targetSegments: Array<{
    id: string;
    name: string;
    titleKeywords: string[];
    seniorities: string[];
    departments: string[];
    painPoints: unknown;
    goals: unknown;
  }>;
}

export function toIcpDetail(row: IcpRow, draftVersionId: string | null = null): IcpDetail {
  return {
    id: row.id,
    lineageId: row.lineageId,
    businessProfileId: row.businessProfileId,
    name: row.name,
    status: row.status,
    version: row.version,
    previousVersionId: row.previousVersionId,
    offeringIds: row.offeringIds,
    firmographics: firmographicsOf(row.firmographics),
    exclusions: exclusionsOf(row.exclusions),
    painPoints: strings(row.painPoints),
    buyingTriggers: strings(row.buyingTriggers),
    rationale: row.rationale,
    personas: row.targetSegments.map((s) => ({
      id: s.id,
      name: s.name,
      titleKeywords: s.titleKeywords.length ? s.titleKeywords : [s.name],
      seniorities: among(s.seniorities, SENIORITIES),
      departments: among(s.departments, DEPARTMENTS),
      painPoints: strings(s.painPoints),
      goals: strings(s.goals),
    })),
    scoringWeights: weightsOf(row.scoringWeights),
    origin: row.origin,
    activatedAt: row.activatedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    rowVersion: row.rowVersion,
    draftVersionId,
  };
}

export function toIcpVersion(row: {
  id: string;
  version: number;
  status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  name: string;
  activatedAt: Date | null;
  createdAt: Date;
}): IcpVersion {
  return {
    id: row.id,
    version: row.version,
    status: row.status,
    name: row.name,
    activatedAt: row.activatedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export const generationSelect = {
  id: true,
  businessProfileId: true,
  status: true,
  trigger: true,
  icpIds: true,
  creditsMilli: true,
  errorCode: true,
  errorMessage: true,
  createdAt: true,
  finishedAt: true,
} as const;

export function toIcpGeneration(row: {
  id: string;
  businessProfileId: string;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  trigger: 'AUTO' | 'MANUAL';
  icpIds: string[];
  creditsMilli: number;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}): IcpGeneration {
  const step = {
    QUEUED: 'queued',
    RUNNING: 'proposing',
    COMPLETED: 'done',
    FAILED: 'failed',
  } as const;
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    status: row.status,
    trigger: row.trigger,
    step: step[row.status],
    icpIds: row.icpIds,
    credits: row.creditsMilli / MILLICREDITS_PER_CREDIT,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}
