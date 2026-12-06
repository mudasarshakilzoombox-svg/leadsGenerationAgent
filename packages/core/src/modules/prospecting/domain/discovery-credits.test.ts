import { describe, expect, it } from 'vitest';
import {
  affordableContacts,
  contactsToHold,
  discoveryCharge,
  discoveryCreditKey,
} from './discovery-credits.js';

describe('discovery credits on our key (ADR-0055)', () => {
  it('keys a hold by run and company, so a retried company replays it', () => {
    expect(discoveryCreditKey('run-1', 3)).toBe('disc:run-1:3');
    expect(discoveryCreditKey('run-1', 3)).toBe(discoveryCreditKey('run-1', 3));
    expect(discoveryCreditKey('run-1', 4)).not.toBe(discoveryCreditKey('run-1', 3));
  });

  it('holds credits for at most the contacts the search can add, within the contact limit', () => {
    expect(contactsToHold(5, 100)).toBe(5);
    expect(contactsToHold(5, 2)).toBe(2);
    expect(contactsToHold(5, 0)).toBe(0);
    expect(contactsToHold(5, -3)).toBe(0);
  });

  it('counts whole contacts the balance can pay for', () => {
    expect(affordableContacts(3_500n, 1_000)).toBe(3);
    expect(affordableContacts(999n, 1_000)).toBe(0);
    expect(affordableContacts(0n, 1_000)).toBe(0);
    expect(affordableContacts(-5n, 1_000)).toBe(0);
  });

  it('charges new contacts only', () => {
    expect(discoveryCharge(3, 1_000)).toBe(3_000n);
    expect(discoveryCharge(0, 1_000)).toBe(0n);
  });
});
