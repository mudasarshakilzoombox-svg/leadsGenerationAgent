import type { CampaignStatus } from '@lga/contracts';

/**
 * Campaign lifecycle (ARCHITECTURE §7.6, ADR-0057). Pure: the application layer applies the
 * result with a guarded write and audits it. Permissions (who may launch or approve) are checked
 * by the caller, not here.
 */
export type CampaignEvent =
  | { type: 'SUBMIT' }
  | { type: 'APPROVE'; startNow: boolean }
  | { type: 'REJECT' }
  /** Leads, sequence or mailboxes changed after submission or approval (ADR-0017, APR-04 AC3). */
  | { type: 'CONFIG_CHANGED' }
  /** The user takes a submitted or scheduled campaign back to Draft. */
  | { type: 'UNSCHEDULE' }
  | { type: 'LAUNCH'; startNow: boolean }
  | { type: 'START_REACHED' }
  | { type: 'PAUSE' }
  | { type: 'RESUME' }
  | { type: 'COMPLETE' }
  | { type: 'ARCHIVE' };

export type CampaignEventType = CampaignEvent['type'];

export const CAMPAIGN_EVENT_TYPES: readonly CampaignEventType[] = [
  'SUBMIT',
  'APPROVE',
  'REJECT',
  'CONFIG_CHANGED',
  'UNSCHEDULE',
  'LAUNCH',
  'START_REACHED',
  'PAUSE',
  'RESUME',
  'COMPLETE',
  'ARCHIVE',
];

/** The next status, or null when the event is not allowed in this status. */
export function campaignTransition(
  status: CampaignStatus,
  event: CampaignEvent,
): CampaignStatus | null {
  switch (status) {
    case 'DRAFT':
      switch (event.type) {
        case 'SUBMIT':
          return 'PENDING_APPROVAL';
        case 'LAUNCH':
          return event.startNow ? 'ACTIVE' : 'SCHEDULED';
        case 'ARCHIVE':
          return 'ARCHIVED';
        default:
          return null;
      }
    case 'PENDING_APPROVAL':
      switch (event.type) {
        case 'APPROVE':
          return event.startNow ? 'ACTIVE' : 'SCHEDULED';
        case 'REJECT':
        case 'CONFIG_CHANGED':
        case 'UNSCHEDULE':
          return 'DRAFT';
        default:
          return null;
      }
    case 'SCHEDULED':
      switch (event.type) {
        case 'START_REACHED':
          return 'ACTIVE';
        case 'CONFIG_CHANGED':
        case 'UNSCHEDULE':
          return 'DRAFT';
        default:
          return null;
      }
    case 'ACTIVE':
      switch (event.type) {
        case 'PAUSE':
          return 'PAUSED';
        case 'COMPLETE':
          return 'COMPLETED';
        default:
          return null;
      }
    case 'PAUSED':
      switch (event.type) {
        case 'RESUME':
          return 'ACTIVE';
        case 'COMPLETE':
          return 'COMPLETED';
        default:
          return null;
      }
    case 'COMPLETED':
      return event.type === 'ARCHIVE' ? 'ARCHIVED' : null;
    case 'ARCHIVED':
      return null;
  }
}

/** What a user may change on a campaign in a given status (ADR-0057). */
export type CampaignEditable = {
  /** Name, schedule, daily cap, autonomy and catch-all. */
  settings: boolean;
  /** Business profile, ICP and offering. */
  basics: boolean;
  /** Sequence steps and sender mailboxes (part of the approval's config hash). */
  config: boolean;
  /** Adding leads (CAM-02 AC3 allows it while Active). */
  addLeads: boolean;
  /** Removing leads that were never contacted. */
  removeLeads: boolean;
};

const NOTHING: CampaignEditable = {
  settings: false,
  basics: false,
  config: false,
  addLeads: false,
  removeLeads: false,
};

export function editableIn(status: CampaignStatus): CampaignEditable {
  switch (status) {
    case 'DRAFT':
      return { settings: true, basics: true, config: true, addLeads: true, removeLeads: true };
    case 'PENDING_APPROVAL':
    case 'SCHEDULED':
      // Allowed, but a change to leads, sequence or mailboxes sends it back to Draft.
      return { settings: true, basics: false, config: true, addLeads: true, removeLeads: true };
    case 'ACTIVE':
    case 'PAUSED':
      // Never-contacted leads may be removed without a new approval (SND-07, ADR-0062).
      return { settings: true, basics: false, config: false, addLeads: true, removeLeads: true };
    case 'COMPLETED':
    case 'ARCHIVED':
      return NOTHING;
  }
}

/** Statuses where a change to leads, sequence or mailboxes needs a new approval. */
export function needsReapprovalOnChange(status: CampaignStatus): boolean {
  return status === 'PENDING_APPROVAL' || status === 'SCHEDULED';
}

/** Campaigns that are being set up and show in "add to campaign" pickers. */
export function acceptsNewLeads(status: CampaignStatus): boolean {
  return editableIn(status).addLeads;
}
