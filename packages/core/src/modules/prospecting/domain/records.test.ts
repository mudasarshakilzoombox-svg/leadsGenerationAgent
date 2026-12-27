import { describe, expect, it } from 'vitest';
import { diffFields, nextFullName, restoreCutoff } from './records.js';

describe('records rules (ADR-0049)', () => {
  it('keeps only fields that change; undefined leaves a field alone, null clears it', () => {
    const current = { title: 'CEO', country: 'DE', linkedinUrl: null };
    expect(diffFields(current, { title: 'CEO', country: undefined, linkedinUrl: null })).toEqual(
      {},
    );
    expect(diffFields(current, { title: 'CTO', country: null })).toEqual({
      title: 'CTO',
      country: null,
    });
  });

  it('derives the full name only when first or last name changes', () => {
    const current = { firstName: 'Ana', lastName: 'Lima', fullName: 'Dr. Ana Lima' };
    expect(nextFullName(current, {})).toBe('Dr. Ana Lima');
    expect(nextFullName(current, { lastName: 'Silva' })).toBe('Ana Silva');
    expect(nextFullName(current, { firstName: null, lastName: null })).toBeNull();
  });

  it('allows restore for 30 days', () => {
    const now = new Date('2026-12-31T12:00:00.000Z');
    expect(restoreCutoff(now).toISOString()).toBe('2026-12-01T12:00:00.000Z');
  });
});
