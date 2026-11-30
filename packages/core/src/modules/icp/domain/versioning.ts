/**
 * ICP versioning (PRD ICP-03, ADR-0042). Pure.
 *
 * - A DRAFT is edited in place.
 * - Editing an ACTIVE version creates the next version as a DRAFT (or continues the open one);
 *   the ACTIVE version stays live until the new one is activated.
 * - ARCHIVED versions are read-only; activating one is a rollback.
 * - Activating any version archives the lineage's current ACTIVE in the same transaction.
 */

export type IcpStatus = 'DRAFT' | 'ACTIVE' | 'ARCHIVED';

export type EditAction = 'in-place' | 'new-version' | 'read-only';

export function editAction(status: IcpStatus): EditAction {
  if (status === 'DRAFT') return 'in-place';
  if (status === 'ACTIVE') return 'new-version';
  return 'read-only';
}

export function canActivate(status: IcpStatus): boolean {
  return status !== 'ACTIVE';
}

export function canArchive(status: IcpStatus): boolean {
  return status !== 'ARCHIVED';
}

/** The first 3 completed generations per business profile are free (PRD §8.4). */
export const FREE_ICP_GENERATIONS = 3;

export function generationIsFree(completedGenerations: number): boolean {
  return completedGenerations < FREE_ICP_GENERATIONS;
}
