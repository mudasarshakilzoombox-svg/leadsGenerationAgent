/**
 * Offering ordering (BIZ-04 AC1). Pure. A reorder request must name exactly the profile's active
 * offerings, each once: anything else is a stale or forged request.
 */
export function validateReorder(
  activeIds: readonly string[],
  requested: readonly string[],
): { ok: true } | { ok: false; reason: 'duplicate' | 'mismatch' } {
  if (new Set(requested).size !== requested.length) return { ok: false, reason: 'duplicate' };
  const active = new Set(activeIds);
  if (requested.length !== active.size || requested.some((id) => !active.has(id)))
    return { ok: false, reason: 'mismatch' };
  return { ok: true };
}

/** sort_order values for the requested order (0, 1, 2, …), keyed by offering id. */
export function sortOrders(requested: readonly string[]): Map<string, number> {
  return new Map(requested.map((id, index) => [id, index]));
}
