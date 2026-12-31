import { z } from 'zod';

/**
 * Guided onboarding (PRD WS-08, ADR-0043). The step is derived from the records on every read,
 * so leaving and coming back resumes where the user stopped.
 */

/** One-time celebrations (PRD §9 "Success: milestone"). */
export const MILESTONE_KEYS = [
  'FIRST_ICP_ACTIVATED',
  'FIRST_CAMPAIGN_LAUNCHED',
  'FIRST_MEETING_BOOKED',
] as const;
export const MilestoneKeySchema = z.enum(MILESTONE_KEYS);
export type MilestoneKey = z.infer<typeof MilestoneKeySchema>;

export const MilestoneSchema = z.object({
  key: MilestoneKeySchema,
  achievedAt: z.iso.datetime(),
});
export type Milestone = z.infer<typeof MilestoneSchema>;

/**
 * - `verify_email`: no business yet and the user's email is unverified (adding one needs it).
 * - `website`: no business yet.
 * - `analysis`: the first analysis is running or failed.
 * - `review`: analysed, waiting for "Looks right".
 * - `icps`: confirmed; ICPs are being generated or wait to be reviewed and activated.
 * - `done`: the business has an active ICP.
 */
export const ONBOARDING_STEPS = [
  'verify_email',
  'website',
  'analysis',
  'review',
  'icps',
  'done',
] as const;
export const OnboardingStepSchema = z.enum(ONBOARDING_STEPS);
export type OnboardingStep = z.infer<typeof OnboardingStepSchema>;

export const OnboardingQuerySchema = z.object({ profile: z.uuid().optional() });
export type OnboardingQuery = z.infer<typeof OnboardingQuerySchema>;

export const OnboardingStateSchema = z.object({
  step: OnboardingStepSchema,
  /** The business being set up (null before one exists). */
  profileId: z.uuid().nullable(),
  /** The active ICP once `done`. */
  activeIcpId: z.uuid().nullable(),
  /** Prefill for the website step: the workspace name and the website given at signup. */
  suggestedName: z.string(),
  suggestedWebsiteUrl: z.string().nullable(),
  /** Milestones this user has not seen yet. */
  milestones: z.array(MilestoneSchema),
});
export type OnboardingState = z.infer<typeof OnboardingStateSchema>;
