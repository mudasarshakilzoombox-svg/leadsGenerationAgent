import type { ProviderKey } from '@lga/contracts';
import type { IntegrationsMode } from '../infrastructure/provider-registry.js';

/**
 * Keys of platform-managed providers (`credentialSource: 'platform'`, ADR-0050) and of BYOK
 * providers with a platform fallback (Hunter, ADR-0055): read from the validated server env,
 * never stored per workspace and never shown. Fake mode uses a fixed fake key so the fixture
 * transport serves its default answers.
 */
export interface PlatformCredentials {
  keyFor(provider: ProviderKey): string | null;
}

export const PLATFORM_CREDENTIALS = Symbol('PLATFORM_CREDENTIALS');

export const FAKE_PLATFORM_KEY = 'fake_platform_key';

export function platformCredentialsFromEnv(env: {
  INTEGRATIONS_MODE: IntegrationsMode;
  VERIFIER_API_KEY?: string | undefined;
  HUNTER_API_KEY?: string | undefined;
  STRIPE_SECRET_KEY?: string | undefined;
}): PlatformCredentials {
  return {
    keyFor(provider) {
      if (env.INTEGRATIONS_MODE === 'fake') return FAKE_PLATFORM_KEY;
      if (provider === 'millionverifier') return env.VERIFIER_API_KEY ?? null;
      if (provider === 'hunter') return env.HUNTER_API_KEY ?? null;
      if (provider === 'stripe') return env.STRIPE_SECRET_KEY ?? null;
      return null;
    },
  };
}
