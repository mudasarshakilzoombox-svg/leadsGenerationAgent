import type { IcpGenerateVars } from '../../../platform/ai/prompts/icp-generate/v1.js';
import type { SiteSpec } from '../../business-profile/index.js';

/** Country hints for some fixture companies, so the golden set exercises the hints path. */
const COUNTRY_HINTS: Record<string, string[]> = {
  'harbor-legal': ['GB'],
  'greenline-logistics': ['NL', 'DE', 'PL'],
  'keystone-insurance': ['GB'],
  'evergreen-solar': ['AU'],
  'orbit-fleet': ['CA', 'US'],
};

const offeringId = (site: number, n: number) =>
  `00000000-0000-4000-8000-${String(site).padStart(6, '0')}${String(n).padStart(6, '0')}`;

/**
 * The `icp.generate` golden set (test/ai-evals/icp.generate/cases.jsonl, 05 §11): one confirmed
 * profile per fixture site, built from its expected website extraction. The rubric is in the
 * prompt module (`scoreProposals`).
 */
export function buildIcpEvalCases(
  specs: SiteSpec[],
): Array<{ id: string; context: IcpGenerateVars }> {
  return specs
    .filter((s) => s.expected !== undefined)
    .map((spec, index) => {
      const expected = spec.expected as {
        offerings?: string[];
        industriesServed?: string[];
        targetMarkets?: string[];
        differentiators?: string[];
      };
      const home = spec.pages.find((p) => p.path === '/');
      const offeringsPage = spec.pages[1];
      return {
        id: spec.slug,
        context: {
          profile: {
            name: spec.name,
            summary: home?.description ?? null,
            valueProposition: home?.sections[0]?.heading ?? null,
            industriesServed: expected.industriesServed ?? [],
            targetMarkets: expected.targetMarkets ?? [],
            differentiators: expected.differentiators ?? [],
          },
          offerings: (expected.offerings ?? []).map((name, n) => {
            const section = offeringsPage?.sections.find((s) => s.heading === name);
            return {
              id: offeringId(index + 1, n + 1),
              name,
              type:
                offeringsPage?.path === '/product' ||
                offeringsPage?.path === '/products' ||
                offeringsPage?.path === '/features' ||
                offeringsPage?.path === '/platform' ||
                offeringsPage?.path === '/shop'
                  ? ('PRODUCT' as const)
                  : ('SERVICE' as const),
              description: section?.paragraphs[0] ?? null,
            };
          }),
          hints: {
            bestCustomers: [],
            dealSize: null,
            countries: COUNTRY_HINTS[spec.slug] ?? [],
            excludeCompanies: [],
            notes: null,
          },
        },
      };
    });
}
