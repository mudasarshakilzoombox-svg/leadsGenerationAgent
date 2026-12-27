import { MERGE_FIELDS, type MergeField } from '@lga/contracts';

/**
 * L0 step templates (APR-02, ADR-0058), pure. `{{firstName}}` or `{{firstName|there}}` with a
 * fallback. A tag that is unknown, or empty with no fallback, is left as written so the draft lint
 * blocks it as a placeholder (AIC-OUT-05) and a person fixes it before it can be approved.
 */
export type MergeValues = Partial<Record<MergeField, string | null>>;

const TAG = /\{\{\s*([A-Za-z]+)\s*(?:\|([^{}]*))?\}\}/g;

export function isMergeField(name: string): name is MergeField {
  return (MERGE_FIELDS as readonly string[]).includes(name);
}

export function renderTemplate(template: string, values: MergeValues): string {
  return template.replace(TAG, (whole, name: string, fallback: string | undefined) => {
    if (!isMergeField(name)) return whole;
    const value = values[name]?.trim();
    if (value) return value;
    const alt = fallback?.trim();
    return alt ? alt : whole;
  });
}

/** Tags in a template that are not merge fields (shown as an error in the editor). */
export function unknownMergeTags(template: string): string[] {
  const out = new Set<string>();
  for (const m of template.matchAll(TAG)) {
    if (!isMergeField(m[1]!)) out.add(m[1]!);
  }
  return [...out];
}
