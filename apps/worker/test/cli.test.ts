import { describe, expect, it } from 'vitest';
import { parseReapplyArgs } from '../src/cli.js';

describe('compliance:reapply-erasures options', () => {
  it('parses --since, --until and --workspace', () => {
    expect(
      parseReapplyArgs([
        '--since',
        '2026-12-01T00:00:00Z',
        '--until',
        '2026-12-02',
        '--workspace',
        '01a254ab-dcd9-762e-96a1-b312b07f2097',
      ]),
    ).toEqual({
      since: new Date('2026-12-01T00:00:00Z'),
      until: new Date('2026-12-02'),
      workspaceId: '01a254ab-dcd9-762e-96a1-b312b07f2097',
    });
    expect(parseReapplyArgs(['--since', '2026-12-01'])).toEqual({ since: new Date('2026-12-01') });
  });

  it('rejects missing, unknown and malformed options', () => {
    expect(() => parseReapplyArgs([])).toThrow('--since is required');
    expect(() => parseReapplyArgs(['--since'])).toThrow('--since needs a value');
    expect(() => parseReapplyArgs(['--since', 'yesterday'])).toThrow('not a date');
    expect(() => parseReapplyArgs(['--since', '2026-12-01', '--force'])).toThrow('Unknown option');
    expect(() => parseReapplyArgs(['--since', '2026-12-02', '--until', '2026-12-01'])).toThrow(
      'before',
    );
    expect(() => parseReapplyArgs(['--since', '2026-12-01', '--workspace', 'acme'])).toThrow(
      'uuid',
    );
  });
});
