import { describe, expect, it } from 'vitest';
import { diffIcps } from './icp-diff.js';
import { canActivate, canArchive, editAction, generationIsFree } from './versioning.js';

describe('ICP versioning (ICP-03)', () => {
  it('edits drafts in place, versions active ICPs, and freezes archived ones', () => {
    expect(editAction('DRAFT')).toBe('in-place');
    expect(editAction('ACTIVE')).toBe('new-version');
    expect(editAction('ARCHIVED')).toBe('read-only');
  });
  it('activates anything but the active version, archives anything not archived', () => {
    expect(canActivate('DRAFT')).toBe(true);
    expect(canActivate('ARCHIVED')).toBe(true); // rollback
    expect(canActivate('ACTIVE')).toBe(false);
    expect(canArchive('ACTIVE')).toBe(true);
    expect(canArchive('ARCHIVED')).toBe(false);
  });
  it('makes the first three generations per profile free (PRD §8.4)', () => {
    expect([0, 1, 2, 3, 4].map(generationIsFree)).toEqual([true, true, true, false, false]);
  });
});

describe('compare with previous', () => {
  const base = {
    name: 'Retail chains',
    offeringIds: ['a'],
    firmographics: { industries: ['Retail'], employeeRanges: ['51-200'], countries: ['US'] },
    exclusions: { domains: [] },
    painPoints: ['Stockouts'],
    buyingTriggers: [],
    rationale: 'Because.',
    personas: [{ id: '1', name: 'Planner', titleKeywords: ['Planner'] }],
  };
  it('lists only the fields that changed, ignoring persona ids', () => {
    const after = {
      ...base,
      name: 'Grocery chains',
      firmographics: { ...base.firmographics, countries: ['US', 'GB'] },
      personas: [{ id: '2', name: 'Planner', titleKeywords: ['Planner'] }],
    };
    expect(diffIcps(base, after)).toEqual([
      { field: 'name', before: 'Retail chains', after: 'Grocery chains' },
      { field: 'firmographics.countries', before: ['US'], after: ['US', 'GB'] },
    ]);
    expect(diffIcps(base, base)).toEqual([]);
  });
});
