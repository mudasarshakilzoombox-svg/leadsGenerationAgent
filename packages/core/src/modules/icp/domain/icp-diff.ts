/**
 * Compare two ICP versions field by field (the history view's "Compare with previous").
 * Pure; works on any plain JSON-shaped values.
 */

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

const COMPARED = [
  'name',
  'offeringIds',
  'firmographics.industries',
  'firmographics.employeeRanges',
  'firmographics.revenueRanges',
  'firmographics.countries',
  'firmographics.technologies',
  'firmographics.keywords',
  'exclusions.industries',
  'exclusions.countries',
  'exclusions.domains',
  'painPoints',
  'buyingTriggers',
  'rationale',
  'personas',
] as const;

function get(value: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (v, key) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined),
      value,
    );
}

/** Personas are compared without their ids (a new version copies them with new ids). */
function comparable(field: string, value: unknown): string {
  if (field === 'personas' && Array.isArray(value))
    return JSON.stringify(
      value.map((p) => {
        const { id: _id, ...rest } = p as Record<string, unknown>;
        return rest;
      }),
    );
  return JSON.stringify(value ?? null);
}

export function diffIcps(before: unknown, after: unknown): FieldChange[] {
  return COMPARED.flatMap((field) => {
    const a = get(before, field);
    const b = get(after, field);
    return comparable(field, a) === comparable(field, b) ? [] : [{ field, before: a, after: b }];
  });
}
