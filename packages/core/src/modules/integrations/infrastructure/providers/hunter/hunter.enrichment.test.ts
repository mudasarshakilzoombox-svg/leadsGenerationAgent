import { describe, expect, it } from 'vitest';
import { ProviderHttp } from '../../provider-http.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';
import { employeeRangeOf, hunterAdapter } from './hunter.adapter.js';
import { createHunterFake } from './hunter.fake.js';

function httpFor(secret = 'fake_ok_enrichment') {
  const fake = createHunterFake();
  const http = new ProviderHttp(fake, {
    provider: 'hunter',
    baseUrl: PROVIDER_DEFINITIONS.hunter.baseUrl,
    timeoutMs: 1_000,
    authHeaders: hunterAdapter.authHeaders(secret),
    errorMessage: (b) => hunterAdapter.errorMessage(b),
    classifyFailure: (s, b, r) => hunterAdapter.classifyFailure!(s, b, r),
    secrets: [secret],
  });
  return { fake, http };
}

describe('Hunter email finder (ENR-01)', () => {
  it('returns the address and its 0–100 confidence', async () => {
    const { fake, http } = httpFor();
    const found = await hunterAdapter.emailFinder!.findEmail(http, {
      firstName: 'Maya',
      lastName: 'Chen',
      domain: 'northwind.test',
    });
    expect(found).toEqual({ email: 'maya.chen@northwind.test', confidence: 91 });
    expect(fake.calls.map((c) => c.path)).toEqual(['/v2/email-finder']);
  });

  it('returns null when nobody is found', async () => {
    const { http } = httpFor();
    const found = await hunterAdapter.emailFinder!.findEmail(http, {
      firstName: 'Pat',
      lastName: 'Nobody',
      domain: 'northwind.test',
    });
    expect(found).toBeNull();
  });
});

describe('Hunter company enrichment (ENR-03)', () => {
  it('maps the company to our vocabulary', async () => {
    const { http } = httpFor();
    const profile = await hunterAdapter.companyEnrichment!.enrichCompany(http, 'northwind.test');
    expect(profile).toMatchObject({
      industry: 'Software',
      employeeRange: '51-200',
      hqCountry: 'US',
      hqRegion: 'Texas',
      hqCity: 'Austin',
      foundedYear: 2014,
      technologies: ['Google Workspace', 'HubSpot', 'Stripe'],
    });
    expect(profile!.description).toContain('workflow software');
  });

  it('returns null for a company Hunter does not know (404)', async () => {
    const { http } = httpFor();
    await expect(
      hunterAdapter.companyEnrichment!.enrichCompany(http, 'empty-co.test'),
    ).resolves.toBeNull();
  });

  it('reads head counts as numbers or our ranges, never guessing other bucket styles', () => {
    expect(employeeRangeOf(120)).toEqual({ range: '51-200', count: 120 });
    expect(employeeRangeOf('51-200')).toEqual({ range: '51-200', count: null });
    expect(employeeRangeOf('7')).toEqual({ range: '1-10', count: 7 });
    expect(employeeRangeOf('1K-5K')).toEqual({ range: null, count: null });
    expect(employeeRangeOf(0)).toEqual({ range: null, count: null });
    expect(employeeRangeOf(null)).toEqual({ range: null, count: null });
  });
});
