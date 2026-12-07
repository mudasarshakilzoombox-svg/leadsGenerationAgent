/**
 * Mailbox rotation (CAM-07, ADR-0057), pure. New leads are shared among the campaign's sender
 * mailboxes in proportion to weight × available capacity; once assigned, a lead keeps its sender
 * for every step. P3.4 assigns senders at activation; P3.2 shows the combined capacity.
 */
export type RotationMailbox = {
  id: string;
  /** 1–10, set per campaign. */
  weight: number;
  /** Sends still available today (effective daily limit minus sent), never negative. */
  available: number;
};

/**
 * Assigns each lead to a mailbox (smooth weighted round robin, deterministic for the same
 * input). Leads that already have a sender keep it. When no mailbox has capacity left, the
 * weights alone decide so leads still get a sticky sender for later days.
 */
export function distributeByCapacity(
  leads: ReadonlyArray<{ id: string; mailboxId: string | null }>,
  mailboxes: readonly RotationMailbox[],
): Map<string, string> {
  const result = new Map<string, string>();
  const known = new Set(mailboxes.map((m) => m.id));
  const anyCapacity = mailboxes.some((m) => m.available > 0);
  const shares = mailboxes.map((m) => ({
    id: m.id,
    share: Math.max(0, m.weight) * (anyCapacity ? Math.max(0, m.available) : 1),
  }));
  const total = shares.reduce((s, m) => s + m.share, 0);
  const current = new Map(shares.map((m) => [m.id, 0]));

  for (const lead of leads) {
    if (lead.mailboxId && known.has(lead.mailboxId)) {
      result.set(lead.id, lead.mailboxId);
      continue;
    }
    if (total === 0) continue;
    let best: string | null = null;
    let bestValue = -Infinity;
    for (const m of shares) {
      if (m.share === 0) continue;
      const value = (current.get(m.id) ?? 0) + m.share;
      current.set(m.id, value);
      if (value > bestValue) {
        bestValue = value;
        best = m.id;
      }
    }
    if (!best) continue;
    current.set(best, (current.get(best) ?? 0) - total);
    result.set(lead.id, best);
  }
  return result;
}

/** Combined daily capacity of the senders, capped by the campaign's daily cap (CAM-06 AC2). */
export function combinedDailyCapacity(
  mailboxLimits: readonly number[],
  campaignDailyCap: number | null,
): number {
  const sum = mailboxLimits.reduce((s, n) => s + Math.max(0, n), 0);
  return campaignDailyCap === null ? sum : Math.min(sum, campaignDailyCap);
}
