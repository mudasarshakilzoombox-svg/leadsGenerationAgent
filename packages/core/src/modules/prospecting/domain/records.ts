// Records management rules (PRD DISC-05, DISC-06, ADR-0049). Pure: no I/O.
import { RECORD_RESTORE_DAYS } from '@lga/contracts';
import { fullName } from './admission.js';

export const RECORD_RESTORE_MS = RECORD_RESTORE_DAYS * 24 * 60 * 60 * 1000;

/** Records deleted at or after this time can still be restored. */
export const restoreCutoff = (now: Date): Date => new Date(now.getTime() - RECORD_RESTORE_MS);

/** A field change: the stored value after the edit (null = cleared). */
export type FieldChanges = Record<string, string | null>;

/**
 * The fields that actually change: `undefined` in the patch means "leave as is"; a value equal to
 * the current one is not a change. Order follows the patch keys.
 */
export function diffFields<K extends string>(
  current: Readonly<Record<K, string | null>>,
  patch: Readonly<Partial<Record<K, string | null | undefined>>>,
): Partial<Record<K, string | null>> {
  const changes: Partial<Record<K, string | null>> = {};
  for (const key of Object.keys(patch) as K[]) {
    const next = patch[key];
    if (next === undefined) continue;
    if ((current[key] ?? null) !== next) changes[key] = next;
  }
  return changes;
}

export interface ContactNameState {
  firstName: string | null;
  lastName: string | null;
  fullName: string | null;
}

/**
 * The full name after a first/last name edit: derived from the new first and last name, or kept
 * when neither changed (an imported full name is not overwritten by an unrelated edit).
 */
export function nextFullName(
  current: ContactNameState,
  changes: { firstName?: string | null; lastName?: string | null },
): string | null {
  if (changes.firstName === undefined && changes.lastName === undefined) return current.fullName;
  const first = changes.firstName !== undefined ? changes.firstName : current.firstName;
  const last = changes.lastName !== undefined ? changes.lastName : current.lastName;
  return fullName(first, last);
}
