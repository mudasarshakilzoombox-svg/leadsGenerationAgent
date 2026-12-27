/**
 * "Approve all that pass" (PRD APR-01 AC5, ADR-0064), pure. A draft passes the quality bar when a
 * person may approve it together with others without reading it: it needs review, has no lint
 * issue at all (no block, no warning) and the injection check did not fire on its inputs.
 */
export type DraftQualityFacts = {
  status: string;
  hasBlockingIssues: boolean;
  lintIssueCount: number;
  injectionSuspected: boolean;
};

export function passesQualityBar(d: DraftQualityFacts): boolean {
  return (
    d.status === 'NEEDS_REVIEW' &&
    !d.hasBlockingIssues &&
    d.lintIssueCount === 0 &&
    !d.injectionSuspected
  );
}

/** Asking again is needed when the count grew by more than 10% since the user confirmed it. */
export function passingCountChanged(expected: number, actual: number): boolean {
  // Integer math: 100 × 1.1 is 110.00000000000001 in floating point.
  return actual * 10 > expected * 11;
}
