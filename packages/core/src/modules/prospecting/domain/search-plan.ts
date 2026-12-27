import type { IcpDetail, SearchPlan } from '@lga/contracts';

// Search Planner, deterministic part (05-ai-orchestration §3 SEARCH_PLANNER, ADR-0047): an
// ACTIVE ICP and its personas become a search plan in our own vocabulary. The provider adapter
// maps the plan to its filters. The optional AI refinement (`search.plan`) is deferred (owner
// decision 2026-12-02); the user reviews and edits the plan before running.

export const DEFAULT_MAX_COMPANIES = 50;
export const DEFAULT_CONTACTS_PER_COMPANY = 5;

type PlannableIcp = Pick<IcpDetail, 'firmographics' | 'exclusions' | 'personas'>;

const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)];

/** The personas a run searches for: the chosen ones, or all of the ICP's personas. */
export function selectPersonas<P extends { id: string }>(
  personas: readonly P[],
  personaIds: readonly string[] | undefined,
): P[] {
  if (!personaIds?.length) return [...personas];
  const wanted = new Set(personaIds);
  return personas.filter((p) => wanted.has(p.id));
}

export function planFromIcp(icp: PlannableIcp, personaIds?: readonly string[]): SearchPlan {
  const personas = selectPersonas(icp.personas, personaIds);
  const f = icp.firmographics;
  const x = icp.exclusions;
  return {
    company: {
      industries: [...f.industries],
      countries: [...f.countries],
      employeeRanges: [...f.employeeRanges],
      revenueRanges: [...f.revenueRanges],
      technologies: [...f.technologies],
      keywords: [...f.keywords],
      excludeIndustries: [...x.industries],
      excludeCountries: [...x.countries],
      excludeDomains: [...x.domains],
    },
    people: {
      seniorities: unique(personas.flatMap((p) => p.seniorities)).slice(0, 8),
      departments: unique(personas.flatMap((p) => p.departments)).slice(0, 8),
      titleKeywords: unique(personas.flatMap((p) => p.titleKeywords)).slice(0, 30),
    },
    maxCompanies: DEFAULT_MAX_COMPANIES,
    contactsPerCompany: DEFAULT_CONTACTS_PER_COMPANY,
  };
}
