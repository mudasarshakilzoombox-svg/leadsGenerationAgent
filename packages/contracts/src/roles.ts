import { z } from 'zod';

export const ROLE_KEY_VALUES = ['OWNER', 'ADMIN', 'MEMBER', 'READ_ONLY'] as const;
export const RoleKeySchema = z.enum(ROLE_KEY_VALUES);
export type RoleKeyValue = z.infer<typeof RoleKeySchema>;
