'use client';

import { type LawfulBasis } from '@lga/contracts';

export const LAWFUL_BASIS_OPTIONS: Array<{ value: LawfulBasis; label: string; help: string }> = [
  {
    value: 'LEGITIMATE_INTEREST',
    label: 'Legitimate interest',
    help: 'B2B contacts you may reasonably approach about relevant offers.',
  },
  {
    value: 'CONSENT',
    label: 'Consent',
    help: 'These people agreed to hear from you (for example an opt-in form).',
  },
  {
    value: 'CUSTOMER_PROVIDED',
    label: 'Our own customer data',
    help: 'Customers or contacts from your own CRM or business relationships.',
  },
];
