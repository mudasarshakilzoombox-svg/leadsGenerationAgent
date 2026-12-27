/**
 * Website analysis lifecycle (DATABASE_DESIGN `analysis_runs`, BIZ-02 AC2/AC3). Pure.
 *
 * QUEUED → CRAWLING → EXTRACTING → COMPLETED, or FAILED / CANCELED from any non-terminal state.
 * QUEUED → EXTRACTING directly for pasted text. Job retries resume inside a state (the crawled
 * pages are kept, so a failed extract attempt does not crawl again); a user "Retry" after FAILED
 * starts a new analysis.
 */

export const ANALYSIS_STATUSES = [
  'QUEUED',
  'CRAWLING',
  'EXTRACTING',
  'COMPLETED',
  'FAILED',
  'CANCELED',
] as const;
export type AnalysisStatus = (typeof ANALYSIS_STATUSES)[number];

export const TERMINAL_STATUSES: ReadonlySet<AnalysisStatus> = new Set([
  'COMPLETED',
  'FAILED',
  'CANCELED',
]);
export const ACTIVE_STATUSES = [
  'QUEUED',
  'CRAWLING',
  'EXTRACTING',
] as const satisfies readonly AnalysisStatus[];

export function isTerminal(status: AnalysisStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

const TRANSITIONS: Record<AnalysisStatus, readonly AnalysisStatus[]> = {
  QUEUED: ['CRAWLING', 'EXTRACTING', 'FAILED', 'CANCELED'],
  CRAWLING: ['EXTRACTING', 'FAILED', 'CANCELED'],
  EXTRACTING: ['COMPLETED', 'FAILED', 'CANCELED'],
  COMPLETED: [],
  FAILED: [],
  CANCELED: [],
};

export function canTransition(from: AnalysisStatus, to: AnalysisStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** The step labels of the progress view (PRD §9: Reading site → Understanding business → Done). */
export type AnalysisStep = 'queued' | 'reading' | 'understanding' | 'done' | 'failed' | 'canceled';

export function stepOf(status: AnalysisStatus): AnalysisStep {
  switch (status) {
    case 'QUEUED':
      return 'queued';
    case 'CRAWLING':
      return 'reading';
    case 'EXTRACTING':
      return 'understanding';
    case 'COMPLETED':
      return 'done';
    case 'FAILED':
      return 'failed';
    case 'CANCELED':
      return 'canceled';
  }
}

/** Stable error codes of a failed analysis, with the recovery options the UI offers. */
export const ANALYSIS_ERRORS = {
  SITE_BLOCKED: 'The site does not allow automated reading (robots.txt or access denied).',
  SITE_UNREACHABLE: 'The site could not be reached.',
  SITE_UNREADABLE:
    'The site has too little readable text. It may need JavaScript, which we do not run.',
  EXTRACTION_FAILED: 'We could not understand the site content.',
  TIMEOUT: 'The analysis took too long.',
  AI_UNAVAILABLE: 'The analysis service is unavailable right now.',
} as const;
export type AnalysisErrorCode = keyof typeof ANALYSIS_ERRORS;

/** Every failure offers retry, manual entry and pasting text (BIZ-02 AC3). */
export const RECOVERY_OPTIONS = ['retry', 'manual', 'paste'] as const;

/** Fewer readable characters than this across all pages: treat the site as unreadable. */
export const MIN_READABLE_CHARS = 400;

/** Page text is purged this long after the analysis finishes (DATABASE_DESIGN retention). */
export const CONTENT_RETENTION_DAYS = 90;
