import { describe, expect, it } from 'vitest';
import {
  ERROR_CODES,
  ERROR_STATUS,
  HealthReportSchema,
  JobEnvelopeSchema,
  ProblemDetailsSchema,
  problemType,
  usageLevel,
} from './index.js';

describe('error catalog', () => {
  it('has an HTTP status for every code', () => {
    for (const code of ERROR_CODES) {
      expect(ERROR_STATUS[code]).toBeGreaterThanOrEqual(400);
    }
  });

  it('builds stable problem type URNs', () => {
    expect(problemType('NOT_FOUND')).toBe('urn:lga:problem:not_found');
  });

  it('accepts problem details with extension members', () => {
    const parsed = ProblemDetailsSchema.parse({
      type: problemType('QUOTA_EXCEEDED'),
      title: 'Quota exceeded',
      status: 402,
      code: 'QUOTA_EXCEEDED',
      limit: { key: 'emailsPerMonth', used: 3000, limit: 3000 },
    });
    expect(parsed).toHaveProperty('limit');
  });

  it('rejects unknown error codes', () => {
    expect(() =>
      ProblemDetailsSchema.parse({ type: 'x', title: 'x', status: 400, code: 'NOPE' }),
    ).toThrow();
  });
});

describe('usage level (ADR-0070)', () => {
  it.each([
    [79, 100, 'ok'],
    [80, 100, 'high'],
    [99, 100, 'high'],
    [100, 100, 'full'],
    [120, 100, 'full'],
    [0, 0, 'full'],
    [1_000_000, null, 'ok'],
  ] as const)('%s of %s is %s', (used, limit, level) => {
    expect(usageLevel({ used, limit })).toBe(level);
  });

  it('takes another warning level', () => {
    expect(usageLevel({ used: 89, limit: 100 }, 90)).toBe('ok');
    expect(usageLevel({ used: 90, limit: 100 }, 90)).toBe('high');
  });
});

describe('job envelope', () => {
  const valid = {
    v: 1,
    workspaceId: null,
    requestId: 'req-123',
    actorUserId: null,
    entity: { type: 'system', id: 'heartbeat' },
    enqueuedAt: new Date().toISOString(),
  };

  it('parses a minimal envelope and defaults args', () => {
    expect(JobEnvelopeSchema.parse(valid).args).toEqual({});
  });

  it('rejects unknown top-level keys so PII cannot be smuggled in', () => {
    expect(() => JobEnvelopeSchema.parse({ ...valid, email: 'a@b.c' })).toThrow();
  });
});

describe('health report', () => {
  it('parses a valid report', () => {
    const report = HealthReportSchema.parse({
      status: 'ok',
      service: 'api',
      version: 'dev',
      environment: 'local',
      uptimeSeconds: 1,
      timestamp: new Date().toISOString(),
      checks: { database: { status: 'pass', latencyMs: 2 } },
    });
    expect(report.checks.database?.status).toBe('pass');
  });
});
