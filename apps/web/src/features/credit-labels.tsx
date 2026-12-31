'use client';

import { humanize } from '@/lib/format';

/** Product names for the credit actions (PRD §8.4); unknown keys fall back to humanize. */
const ACTION_LABEL: Record<string, string> = {
  VERIFICATION: 'Email verification',
  AI_DRAFT: 'AI draft',
  AI_REPLY: 'AI suggested reply',
  RESEARCH: 'Research',
  WEBSITE_ANALYSIS: 'Website analysis',
  ICP_GENERATION: 'ICP generation',
  SCORE_ADJUST: 'Score adjustment',
  DISCOVERY_CONTACT: 'Lead found by discovery',
  EMAIL_FINDER: 'Email found',
  COMPANY_ENRICHMENT: 'Company details filled',
  ADJUSTMENT_ADDED: 'Added by Support',
  ADJUSTMENT_REMOVED: 'Removed by Support',
};

export const creditActionLabel = (action: string): string =>
  ACTION_LABEL[action] ?? humanize(action);
