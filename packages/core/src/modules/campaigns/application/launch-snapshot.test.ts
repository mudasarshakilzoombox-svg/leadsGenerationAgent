import { describe, expect, it } from 'vitest';
import { checksOf } from './launch.service.js';

describe('stored launch-check snapshots (ADR-0058)', () => {
  it('keeps current checks and leaves out entries in an older shape', () => {
    const current = {
      id: 'LEADS',
      status: 'PASS',
      blocking: true,
      detail: null,
      fix: null,
    };
    expect(checksOf([{ check: 'physical_address', ok: true }, current])).toEqual([current]);
    expect(checksOf(null)).toEqual([]);
    expect(checksOf({ checks: [] })).toEqual([]);
  });
});
