import { z } from 'zod';
import { RoleKeySchema } from './roles.js';

export const MemberSummarySchema = z.object({
  id: z.uuid(),
  userId: z.uuid(),
  name: z.string().nullable(),
  email: z.string(),
  roleKey: RoleKeySchema,
  joinedAt: z.iso.datetime(),
});
export type MemberSummary = z.infer<typeof MemberSummarySchema>;
