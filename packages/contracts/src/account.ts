import { z } from 'zod';
import { RoleKeySchema } from './roles.js';
import { OAuthProviderSchema, DisplayNameSchema, PasswordSchema, EmailSchema } from './auth.js';
import { TimezoneSchema } from './timezone.js';

export const UserSummarySchema = z.object({
  id: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  emailVerified: z.boolean(),
  /** Cosmetic: shows the admin entry. Admin data is gated by the admin API (MFA, IP allowlist). */
  isPlatformAdmin: z.boolean(),
  locale: z.string().nullable(),
  timezone: z.string().nullable(),
  /** False for accounts created with Google/Microsoft that never set a password. */
  hasPassword: z.boolean(),
});
export type UserSummary = z.infer<typeof UserSummarySchema>;

/** Account standing (SA-02, ADR-0062): set by Super Admins or the daily auto-flag. */
export const SENDING_STANDINGS = ['GOOD', 'WARNING', 'RESTRICTED', 'SUSPENDED'] as const;
export const SendingStandingSchema = z.enum(SENDING_STANDINGS);
export type SendingStanding = z.infer<typeof SendingStandingSchema>;

export const MembershipSummarySchema = z.object({
  membershipId: z.uuid(),
  workspace: z.object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    status: z.string(),
    planKey: z.string(),
    /** Set while the workspace is PENDING_DELETION (PRD WS-07): the shell shows a restore banner. */
    purgeAfter: z.iso.datetime().nullable().optional(),
    /** Account standing and its reason (SA-02): the shell shows a banner unless GOOD. */
    sendingStanding: SendingStandingSchema.optional(),
    standingReason: z.string().nullable().optional(),
    /** A platform kill switch stops this workspace's sending (SA-03). */
    sendingPaused: z.boolean().optional(),
    /** Plan state for the header and banners (BIL-01, BIL-05, ADR-0069). */
    trialEndsAt: z.iso.datetime().nullable().optional(),
    readOnlyReason: z.enum(['TRIAL_ENDED', 'CANCELED']).nullable().optional(),
    /** Past due only: sending and credits stop then. */
    gracePeriodEndsAt: z.iso.datetime().nullable().optional(),
  }),
  roleKey: RoleKeySchema,
  permissions: z.array(z.string()),
});
export type MembershipSummary = z.infer<typeof MembershipSummarySchema>;

/** The support session of this browser (SA-05, ADR-0071). */
export const ActiveSupportSchema = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  expiresAt: z.iso.datetime(),
  /** Set while changes are allowed. */
  writeUntil: z.iso.datetime().nullable(),
});
export type ActiveSupport = z.infer<typeof ActiveSupportSchema>;

export const MeResponseSchema = z.object({
  user: UserSummarySchema,
  /** During a support session: only that workspace, with what Support may do there. */
  memberships: z.array(MembershipSummarySchema),
  support: ActiveSupportSchema.nullable().optional(),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

export const SessionSummarySchema = z.object({
  id: z.uuid(),
  current: z.boolean(),
  userAgent: z.string().nullable(),
  ip: z.string().nullable(),
  createdAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const AuthIdentitySchema = z.object({
  id: z.uuid(),
  provider: OAuthProviderSchema,
  email: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type AuthIdentitySummary = z.infer<typeof AuthIdentitySchema>;
export const AuthIdentitiesResponseSchema = z.object({ data: z.array(AuthIdentitySchema) });

export const UpdateProfileRequestSchema = z
  .strictObject({
    name: DisplayNameSchema.optional(),
    timezone: TimezoneSchema.nullable().optional(),
  })
  .refine((v) => v.name !== undefined || v.timezone !== undefined, {
    error: 'Nothing to update.',
  });
export type UpdateProfileRequest = z.infer<typeof UpdateProfileRequestSchema>;

export const ChangePasswordRequestSchema = z.strictObject({
  currentPassword: z.string().min(1).max(1024),
  newPassword: PasswordSchema,
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;

export const ChangeEmailRequestSchema = z.strictObject({ newEmail: EmailSchema });
export type ChangeEmailRequest = z.infer<typeof ChangeEmailRequestSchema>;
