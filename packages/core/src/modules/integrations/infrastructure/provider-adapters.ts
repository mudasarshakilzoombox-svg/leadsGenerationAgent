import type { ProviderKey } from '@lga/contracts';
import type { ProviderAdapter } from './adapter.js';
import { ProviderHttpClient } from './provider-http-client.js';
import {
  type IntegrationsMode,
  PROVIDER_DEFINITIONS,
  providerDefinition,
} from './provider-registry.js';
import { apolloAdapter } from './providers/apollo/apollo.adapter.js';
import { createApolloFake } from './providers/apollo/apollo.fake.js';
import { googleGmailAdapter } from './providers/google-gmail/google-gmail.adapter.js';
import { createGoogleGmailFake } from './providers/google-gmail/google-gmail.fake.js';
import { hunterAdapter } from './providers/hunter/hunter.adapter.js';
import { createHunterFake } from './providers/hunter/hunter.fake.js';
import { millionVerifierAdapter } from './providers/millionverifier/millionverifier.adapter.js';
import { createMillionVerifierFake } from './providers/millionverifier/millionverifier.fake.js';
import { microsoftGraphAdapter } from './providers/microsoft-graph/microsoft-graph.adapter.js';
import { createMicrosoftGraphFake } from './providers/microsoft-graph/microsoft-graph.fake.js';
import { stripeAdapter } from './providers/stripe/stripe.adapter.js';
import { FakeStripe } from './providers/stripe/stripe.fake.js';
import type { ProviderTransport, ProviderTransports } from './transport.js';

export const PROVIDER_ADAPTERS: Readonly<Record<ProviderKey, ProviderAdapter>> = {
  hunter: hunterAdapter,
  apollo: apolloAdapter,
  millionverifier: millionVerifierAdapter,
  microsoft_graph: microsoftGraphAdapter,
  google_gmail: googleGmailAdapter,
  stripe: stripeAdapter,
};

export function providerAdapter(key: string): ProviderAdapter | null {
  return providerDefinition(key) ? PROVIDER_ADAPTERS[key as ProviderKey] : null;
}

const FAKES: Readonly<Record<ProviderKey, (stateDir?: string) => ProviderTransport>> = {
  hunter: () => createHunterFake(),
  apollo: () => createApolloFake(),
  millionverifier: () => createMillionVerifierFake(),
  microsoft_graph: () => createMicrosoftGraphFake(),
  google_gmail: () => createGoogleGmailFake(),
  // Keeps its state in a file shared by api and worker (memory without a directory).
  stripe: (stateDir) => new FakeStripe(stateDir),
};

/**
 * Real mode: one ProviderHttpClient per provider, limited to its hosts. Fake mode
 * (INTEGRATIONS_MODE=fake): the provider's FixtureTransport.
 */
export function createProviderTransports(
  mode: IntegrationsMode,
  userAgent: string,
  /** Fake mode: where stateful fakes keep their files. */
  stateDir?: string,
): ProviderTransports {
  const cache = new Map<string, ProviderTransport>();
  return {
    for(provider: string): ProviderTransport {
      const existing = cache.get(provider);
      if (existing) return existing;
      const def = providerDefinition(provider);
      if (!def) throw new Error(`Unknown provider ${provider}`);
      const transport =
        mode === 'fake'
          ? FAKES[def.key](stateDir)
          : new ProviderHttpClient({
              provider: def.key,
              hosts: PROVIDER_DEFINITIONS[def.key].hosts,
              userAgent,
            });
      cache.set(provider, transport);
      return transport;
    },
  };
}
