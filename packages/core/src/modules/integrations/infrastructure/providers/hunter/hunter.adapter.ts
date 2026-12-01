import { z } from 'zod';
import type { CredentialCheck, ProviderAdapter } from '../../adapter.js';
import type { ProviderHttp } from '../../provider-http.js';

// Hunter.io (Gate 1 choice for the first BYOK data provider). P2.1 builds only the credential
// test; the email-finder and domain-search ports, and checking this request shape against the
// live API, come with the P2.3 adapter (until then `realAdapter: false` keeps it fake-only).

const AccountSchema = z.object({
  data: z.looseObject({
    plan_name: z.string().nullish(),
  }),
});

const ErrorBodySchema = z.object({
  errors: z
    .array(z.looseObject({ details: z.string().nullish(), id: z.string().nullish() }))
    .min(1),
});

export const hunterAdapter: ProviderAdapter = {
  key: 'hunter',

  authHeaders(secret) {
    return { 'x-api-key': secret };
  },

  errorMessage(body) {
    const parsed = ErrorBodySchema.safeParse(body);
    if (!parsed.success) return null;
    const first = parsed.data.errors[0];
    return first?.details ?? first?.id ?? null;
  },

  async testCredentials(http: ProviderHttp): Promise<CredentialCheck> {
    const account = await http.json({ method: 'GET', path: '/v2/account', schema: AccountSchema });
    return { plan: account.data.plan_name ?? null };
  },
};
