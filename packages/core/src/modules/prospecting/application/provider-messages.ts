import type { ProviderError } from '../../integrations/index.js';

/**
 * What the user sees when a data-provider call fails (PRD §9 "Discovery run" errors: provider
 * error, rate-limited, out of provider credits; each with a specific message).
 */
export function providerFailureMessage(error: ProviderError): string {
  switch (error.kind) {
    case 'AUTH':
      return 'The data provider rejected your API key. Replace it on the Channels page.';
    case 'NOT_CONNECTED':
      return 'No data provider key is connected. Add one on the Channels page.';
    case 'QUOTA_EXHAUSTED':
      return 'Your data provider plan is out of searches for this period. Upgrade it with the provider, or wait for the reset.';
    case 'PLAN_LIMITED':
      return 'Your data provider plan does not include company search. Upgrade it with the provider to discover companies.';
    case 'RATE_LIMITED':
      return 'The data provider is rate-limiting your key. We will retry automatically; try again in a minute.';
    case 'CIRCUIT_OPEN':
    case 'UNAVAILABLE':
    case 'TIMEOUT':
      return 'The data provider is not responding right now. Try again in a few minutes.';
    case 'BAD_REQUEST':
      return (
        error.providerMessage ??
        'The data provider could not run this search. Adjust the plan and try again.'
      );
    case 'INVALID_RESPONSE':
      return 'The data provider returned an unexpected answer. Try again later.';
  }
}
