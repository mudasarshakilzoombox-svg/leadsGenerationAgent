import { z } from 'zod';

export const LAWFUL_BASES = ['LEGITIMATE_INTEREST', 'CONSENT', 'CUSTOMER_PROVIDED'] as const;
export const LawfulBasisSchema = z.enum(LAWFUL_BASES);
export type LawfulBasis = z.infer<typeof LawfulBasisSchema>;
