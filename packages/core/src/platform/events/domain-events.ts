/**
 * In-process domain events (AGENTS.md rule 4, `@nestjs/event-emitter`): a downstream module
 * reacts to an upstream one without importing it. Emitted after the transaction commits.
 * Payloads carry ids only.
 */

/** "Looks right" on a business profile (BIZ-03 AC3): the ICP Strategist starts (ICP-01 AC1). */
export const BUSINESS_PROFILE_CONFIRMED = 'business_profile.confirmed';

export interface BusinessProfileConfirmedEvent {
  workspaceId: string;
  businessProfileId: string;
  actorUserId: string | null;
  requestId: string;
}
