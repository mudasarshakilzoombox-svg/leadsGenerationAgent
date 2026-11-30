/**
 * Re-analysis merge rules (BIZ-03 AC2, AIC-ACT-WEB): a new extraction never overwrites what a
 * user edited, never deletes user content and never resurrects what was archived. Pure.
 */

export const PROOF_POINT_KINDS = [
  'metric',
  'customer',
  'testimonial',
  'award',
  'certification',
  'other',
] as const;
export type ProofPointKind = (typeof PROOF_POINT_KINDS)[number];

export interface ProofPoint {
  text: string;
  kind: ProofPointKind;
  /** The page the proof point was found on (BIZ-03 AC1); null when a user added it. */
  sourceUrl: string | null;
  /** Not found in the cited page text (AIC-OUT-15): shown for the user to check. */
  unverified?: boolean;
}

export interface ToneOfVoice {
  description: string;
  traits: string[];
}

/** The reviewable profile fields (BIZ-03 AC1). Keys double as `edited_fields` values. */
export interface ProfileFields {
  summary: string | null;
  valueProposition: string | null;
  industriesServed: string[];
  targetMarkets: string[];
  differentiators: string[];
  proofPoints: ProofPoint[];
  toneOfVoice: ToneOfVoice | null;
}

export const EDITABLE_FIELDS = [
  'summary',
  'valueProposition',
  'industriesServed',
  'targetMarkets',
  'differentiators',
  'proofPoints',
  'toneOfVoice',
] as const satisfies ReadonlyArray<keyof ProfileFields>;
export type EditableField = (typeof EDITABLE_FIELDS)[number];

export function isEditableField(value: string): value is EditableField {
  return (EDITABLE_FIELDS as readonly string[]).includes(value);
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') {
    const tone = value as Partial<ToneOfVoice>;
    return !tone.description?.trim() && !(tone.traits?.length ?? 0);
  }
  return false;
}

/**
 * Per field: edited by a user → keep; otherwise take the new value, unless the new extraction
 * found nothing (then keep the old value rather than blanking it).
 */
export function mergeProfileFields(
  current: ProfileFields,
  editedFields: readonly string[],
  incoming: ProfileFields,
): { fields: ProfileFields; changed: EditableField[]; kept: EditableField[] } {
  const edited = new Set(editedFields);
  const fields: ProfileFields = { ...current };
  const changed: EditableField[] = [];
  const kept: EditableField[] = [];
  for (const key of EDITABLE_FIELDS) {
    if (edited.has(key)) {
      kept.push(key);
      continue;
    }
    const next = incoming[key];
    if (isEmpty(next)) continue;
    if (JSON.stringify(next) !== JSON.stringify(current[key])) changed.push(key);
    (fields as unknown as Record<string, unknown>)[key] = next;
  }
  return { fields, changed, kept };
}

/**
 * Which fields a user edit touched: values that differ from the stored ones. Those are added to
 * `edited_fields` so the next re-analysis keeps them.
 */
export function editedKeys(current: ProfileFields, patch: Partial<ProfileFields>): EditableField[] {
  return EDITABLE_FIELDS.filter(
    (key) => key in patch && JSON.stringify(patch[key]) !== JSON.stringify(current[key]),
  );
}

export interface OfferingSnapshot {
  id: string;
  name: string;
  origin: 'AI' | 'USER';
  archived: boolean;
  sortOrder: number;
}

export interface IncomingOffering {
  name: string;
  type: 'PRODUCT' | 'SERVICE';
  description: string | null;
  keyFeatures: string[];
  useCases: string[];
}

export interface OfferingPlan {
  create: Array<IncomingOffering & { sortOrder: number }>;
  update: Array<{ id: string; data: IncomingOffering }>;
  archive: string[];
}

/** Case, punctuation and spacing insensitive name key. */
export function offeringKey(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * - USER offerings and archived ones are never touched, and their names are never duplicated.
 * - Active AI offerings matched by name are updated; unmatched ones are archived, not deleted.
 * - New names are appended after the current last position.
 */
export function planOfferings(
  current: OfferingSnapshot[],
  incoming: IncomingOffering[],
): OfferingPlan {
  const plan: OfferingPlan = { create: [], update: [], archive: [] };
  const byKey = new Map(current.map((o) => [offeringKey(o.name), o]));
  const matched = new Set<string>();
  let nextSort = current.reduce((max, o) => Math.max(max, o.sortOrder), -1) + 1;
  const seenIncoming = new Set<string>();

  for (const offering of incoming) {
    const key = offeringKey(offering.name);
    if (!key || seenIncoming.has(key)) continue;
    seenIncoming.add(key);
    const existing = byKey.get(key);
    if (!existing) {
      plan.create.push({ ...offering, sortOrder: nextSort++ });
      continue;
    }
    matched.add(existing.id);
    if (existing.origin === 'AI' && !existing.archived)
      plan.update.push({ id: existing.id, data: offering });
  }
  for (const o of current) {
    if (o.origin === 'AI' && !o.archived && !matched.has(o.id)) plan.archive.push(o.id);
  }
  return plan;
}
