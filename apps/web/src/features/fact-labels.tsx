'use client';

import { type ResearchFactType } from '@lga/contracts';

// ------------------------------------------------------------------ homepage facts card (ENR-04)

export const TYPE_LABEL: Record<ResearchFactType, string> = {
  NEWS: 'News',
  HIRING: 'Hiring',
  FUNDING: 'Funding',
  PRODUCT_LAUNCH: 'Product launch',
  TECH_STACK: 'Technology',
  CONTENT: 'Content',
  PARTNERSHIP: 'Partnership',
  AWARD: 'Award',
  OTHER: 'Other',
};
