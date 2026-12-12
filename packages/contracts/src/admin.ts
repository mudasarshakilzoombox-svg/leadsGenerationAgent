// Super Admin tools (PRD SA-02, SA-03; ADR-0062). The HTTP routes are denied in staging and
// production until MFA (P6.1); operators use the worker CLI there.
import { z } from 'zod';
import { SendingStandingSchema } from './auth.js';

const id = z.uuid();
const iso = z.iso.datetime();
const reason = z.string().trim().min(3, 'Give a reason.').max(500);

export const KILL_SWITCH_SCOPES = [
  'SENDING_GLOBAL',
  'SENDING_WORKSPACE',
  'SENDING_MAILBOX',
  'AI_GLOBAL',
  'AI_WORKSPACE',
  'AI_TASK',
  'PROVIDER',
] as const;
export type KillSwitchScope = (typeof KILL_SWITCH_SCOPES)[number];

export const KillSwitchSchema = z.object({
  id,
  scope: z.enum(KILL_SWITCH_SCOPES),
  workspaceId: id.nullable(),
  /** Mailbox id, AI task key or provider key, depending on the scope. */
  target: z.string().nullable(),
  reason: z.string(),
  setByUserId: id.nullable(),
  setAt: iso,
  clearedAt: iso.nullable(),
  clearedByUserId: id.nullable(),
});
export type KillSwitch = z.infer<typeof KillSwitchSchema>;

export const KillSwitchListQuerySchema = z.object({
  includeCleared: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

/** POST /admin/kill-switches. */
export const SetKillSwitchRequestSchema = z.strictObject({
  scope: z.enum(KILL_SWITCH_SCOPES),
  workspaceId: id.nullable().optional(),
  target: z.string().trim().min(1).max(64).nullable().optional(),
  reason,
});
export type SetKillSwitchRequest = z.infer<typeof SetKillSwitchRequestSchema>;

export const SetKillSwitchResultSchema = z.object({
  killSwitch: KillSwitchSchema,
  /** False when the same switch was already on (nothing changed). */
  created: z.boolean(),
});
export type SetKillSwitchResult = z.infer<typeof SetKillSwitchResultSchema>;

/** PATCH /admin/workspaces/:id/standing. */
export const SetStandingRequestSchema = z.strictObject({
  standing: SendingStandingSchema,
  reason,
});
export type SetStandingRequest = z.infer<typeof SetStandingRequestSchema>;

export const SetStandingResultSchema = z.object({
  previous: SendingStandingSchema,
  standing: SendingStandingSchema,
  changed: z.boolean(),
  campaignsPaused: z.number().int(),
});
export type SetStandingResult = z.infer<typeof SetStandingResultSchema>;
