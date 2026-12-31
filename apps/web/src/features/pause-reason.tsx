'use client';

// Campaign controls on the campaign page (SND-07, ADR-0062): Pause and Resume with If-Match, the
// paused-reason banner, and the leads card with Stop and Remove.
import { CAMPAIGN_PAUSE_REASONS, type CampaignPauseReason } from '@lga/contracts';

/** The pause reason as a known value, or null (older rows or a reason added later). */
export function pauseReason(value: string | null | undefined): CampaignPauseReason | null {
  return (CAMPAIGN_PAUSE_REASONS as readonly string[]).includes(value ?? '')
    ? (value as CampaignPauseReason)
    : null;
}
