import type { DiscoveryRunStatus } from '@lga/contracts';

// Discovery run state machine (ADR-0047). Pure.

/** The plan can be edited and re-estimated only before the run starts. */
export const DISCOVERY_EDITABLE_STATUSES: readonly DiscoveryRunStatus[] = [
  'PLANNED',
  'AWAITING_CONFIRMATION',
];
export const DISCOVERY_ACTIVE_STATUSES: readonly DiscoveryRunStatus[] = ['QUEUED', 'RUNNING'];
export const DISCOVERY_TERMINAL_STATUSES: readonly DiscoveryRunStatus[] = [
  'COMPLETED',
  'FAILED',
  'CANCELED',
];

export function isDiscoveryEditable(status: DiscoveryRunStatus): boolean {
  return DISCOVERY_EDITABLE_STATUSES.includes(status);
}

/** Only an estimated run can start (the user saw what it will do). */
export function canStartDiscovery(status: DiscoveryRunStatus): boolean {
  return status === 'AWAITING_CONFIRMATION';
}

export function canCancelDiscovery(status: DiscoveryRunStatus): boolean {
  return status !== 'COMPLETED' && status !== 'FAILED' && status !== 'CANCELED';
}

export function isDiscoveryTerminal(status: DiscoveryRunStatus): boolean {
  return DISCOVERY_TERMINAL_STATUSES.includes(status);
}

export function discoveryPercent(
  processed: number,
  total: number,
  status: DiscoveryRunStatus,
): number {
  if (status === 'COMPLETED') return 100;
  if (total <= 0) return 0;
  return Math.max(0, Math.min(99, Math.floor((processed / total) * 100)));
}
