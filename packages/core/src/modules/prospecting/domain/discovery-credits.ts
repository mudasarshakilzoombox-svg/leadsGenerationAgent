// Discovery on our own data-provider key (ADR-0055): 1 credit per new contact found. Per company,
// the runner holds credits for the most contacts the paid search can add, admits at most that
// many, then charges only the new ones. Pure.

/** Idempotency key of one company's hold: a retried job replays it, never charging twice. */
export function discoveryCreditKey(runId: string, companyIndex: number): string {
  return `disc:${runId}:${companyIndex}`;
}

/** Contacts to hold credits for before a company's paid people search. */
export function contactsToHold(contactsPerCompany: number, capacity: number): number {
  return Math.max(0, Math.min(contactsPerCompany, capacity));
}

/** Whole contacts the available balance can still pay for. */
export function affordableContacts(availableMillicredits: bigint, perContact: number): number {
  if (perContact <= 0 || availableMillicredits <= 0n) return 0;
  return Number(availableMillicredits / BigInt(perContact));
}

/** What a company's hold settles at: the new contacts only (duplicates and skips are free). */
export function discoveryCharge(newContacts: number, perContact: number): bigint {
  return BigInt(Math.max(0, newContacts)) * BigInt(perContact);
}
