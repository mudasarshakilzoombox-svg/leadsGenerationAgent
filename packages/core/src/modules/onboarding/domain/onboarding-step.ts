import type { OnboardingStep } from '@lga/contracts';

export interface OnboardingFacts {
  emailVerified: boolean;
  /** The business being set up, or null when the workspace has none. */
  profile: {
    status: 'DRAFT' | 'ANALYZING' | 'READY' | 'FAILED';
    lastAnalyzedAt: Date | null;
  } | null;
  /** Status of the profile's latest website analysis, if any. */
  analysisStatus: string | null;
  /** Statuses of the profile's non-deleted ICP versions. */
  icpStatuses: ReadonlyArray<'DRAFT' | 'ACTIVE' | 'ARCHIVED'>;
}

const RUNNING = new Set(['QUEUED', 'CRAWLING', 'EXTRACTING']);

/**
 * Where the guided setup stands (PRD WS-08, ADR-0043). Derived from the records on every read,
 * never stored, so the flow resumes wherever the user left it.
 */
export function onboardingStep(facts: OnboardingFacts): OnboardingStep {
  const { profile } = facts;
  if (!profile) return facts.emailVerified ? 'website' : 'verify_email';
  if (facts.icpStatuses.includes('ACTIVE')) return 'done';
  switch (profile.status) {
    case 'READY':
      // Confirmed: generating, reviewing or activating ICPs (a re-analysis does not go back).
      return 'icps';
    case 'ANALYZING':
    case 'FAILED':
      return 'analysis';
    case 'DRAFT':
      if (facts.analysisStatus && RUNNING.has(facts.analysisStatus)) return 'analysis';
      // A first analysis that failed shows its recovery options; otherwise review.
      return !profile.lastAnalyzedAt && facts.analysisStatus === 'FAILED' ? 'analysis' : 'review';
  }
}
