import { createHash } from 'node:crypto';

/**
 * The launch approval's config hash (ADR-0017, ADR-0058), pure. It covers what an approver
 * approves: the live enrollments, the ordered steps and the senders with their weights. Approve
 * recomputes it; a mismatch means the campaign changed after submission (APPROVAL_STALE).
 */
export type ConfigHashInput = {
  enrollmentIds: readonly string[];
  steps: ReadonlyArray<{
    stepOrder: number;
    intent: string;
    delayDays: number;
    threadMode: string;
    instructions: string | null;
    subjectTemplate: string | null;
    bodyTemplate: string | null;
  }>;
  senders: ReadonlyArray<{ mailboxId: string; weight: number }>;
  /**
   * Lead refill (ADR-0064): an approver approves the automatic spend too. Only an enabled
   * refill enters the hash, so campaigns without refill keep the hash they had.
   */
  leadRefill?: { enabled: boolean; monthlyCreditCap: number; tiers: readonly string[] } | null;
};

export function campaignConfigHash(input: ConfigHashInput): string {
  const canonical = {
    enrollments: [...input.enrollmentIds].sort(),
    steps: [...input.steps]
      .sort((a, b) => a.stepOrder - b.stepOrder)
      .map((s) => [
        s.stepOrder,
        s.intent,
        s.delayDays,
        s.threadMode,
        s.instructions ?? '',
        s.subjectTemplate ?? '',
        s.bodyTemplate ?? '',
      ]),
    senders: [...input.senders]
      .sort((a, b) => a.mailboxId.localeCompare(b.mailboxId))
      .map((s) => [s.mailboxId, s.weight]),
    ...(input.leadRefill?.enabled
      ? { leadRefill: [input.leadRefill.monthlyCreditCap, [...input.leadRefill.tiers].sort()] }
      : {}),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
