/** The metadata keys that count something, with its word. */
const COUNTS: Record<string, string> = {
  count: 'item',
  updated: 'item',
  rows: 'row',
  contacts: 'contact',
  leads: 'lead',
  credits: 'credit',
  added: 'item',
  removed: 'item',
};
const label = (code: string) => code.toLowerCase().replaceAll('_', ' ');

/**
 * One short line about an audit entry (CMP-06, ADR-0071): the reason Support gave, a change from
 * one state to another, or how many. Everything else in the metadata stays out of the page.
 */
export function auditDetail(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const m = metadata as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof m.from === 'string' && typeof m.to === 'string')
    parts.push(`From ${label(m.from)} to ${label(m.to)}`);
  for (const [key, word] of Object.entries(COUNTS)) {
    const n = m[key];
    if (typeof n === 'number' && Number.isInteger(n)) {
      parts.push(
        `${n > 0 && key === 'credits' ? '+' : ''}${n.toLocaleString('en-US')} ${word}${Math.abs(n) === 1 ? '' : 's'}`,
      );
      break;
    }
  }
  if (typeof m.reason === 'string' && m.reason.includes(' ')) parts.push(`Reason: ${m.reason}`);
  return parts.length ? parts.join('. ') : null;
}
