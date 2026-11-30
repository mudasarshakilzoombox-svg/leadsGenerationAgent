import type { PinoLogger } from 'nestjs-pino';
import { describe, expect, it, vi } from 'vitest';
import { CreditsService } from './credits.service.js';

const logger = { info: vi.fn(), debug: vi.fn() } as unknown as PinoLogger;
const request = {
  workspaceId: '0190a000-0000-7000-8000-000000000001',
  action: 'WEBSITE_ANALYSIS' as const,
  millicredits: 20_000,
  idempotencyKey: 'website-analysis_abc',
};

describe('CreditsService stub (ADR-0041)', () => {
  it('approves priced actions in fake mode without charging, with a deterministic id', async () => {
    const credits = new CreditsService({ INTEGRATIONS_MODE: 'fake' }, logger);
    expect(credits.available).toBe(true);
    await expect(credits.reserve(request)).resolves.toEqual({ id: 'stub_website-analysis_abc' });
    await expect(credits.reserve(request)).resolves.toEqual({ id: 'stub_website-analysis_abc' });
  });

  it('refuses priced actions in real mode until the Phase 2 ledger', async () => {
    const credits = new CreditsService({ INTEGRATIONS_MODE: 'real' }, logger);
    expect(credits.available).toBe(false);
    await expect(credits.reserve(request)).resolves.toBeNull();
  });

  it('never reserves for free actions', () => {
    const credits = new CreditsService({ INTEGRATIONS_MODE: 'fake' }, logger);
    expect(() => credits.reserve({ ...request, millicredits: 0 })).toThrow();
  });
});
