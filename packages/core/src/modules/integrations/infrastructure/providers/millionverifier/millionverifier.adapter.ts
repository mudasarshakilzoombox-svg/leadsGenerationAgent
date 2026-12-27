import { z } from 'zod';
import type {
  CredentialCheck,
  EmailCheck,
  ProviderAdapter,
  VerificationResult,
} from '../../adapter.js';
import { ProviderError } from '../../provider-error.js';
import type { ProviderHttp } from '../../provider-http.js';

// MillionVerifier, the platform email verifier (owner decision 2026-12-04, ADR-0050). Calls
// (public API v3; the key is a query parameter, so ProviderHttp redacts the URL):
// - GET /api/v3/credits   free     credential test
// - GET /api/v3/?email=   1 credit per checked address (none for `error` results)
// Single checks only for now: the bulk file API is deferred until volume needs it (ADR-0050).
// `pnpm provider:check millionverifier` checks the shapes against the live API with the owner's
// key before the adapter is marked real.

const flag = z
  .boolean()
  .nullish()
  .transform((v) => v === true);
const text = z
  .string()
  .nullish()
  .transform((v) => (v ? v : null));

const VerifySchema = z.looseObject({
  result: text,
  subresult: text,
  role: flag,
  free: flag,
  quality: text,
  error: text,
});

const CreditsSchema = z.looseObject({
  credits: z.number().nullish(),
  error: text,
});

type VerifyBody = z.infer<typeof VerifySchema>;

/**
 * MillionVerifier answers HTTP 200 even for a rejected key or an empty account, with an `error`
 * text and no result. Those become the wrapper's failure kinds.
 */
function accountFailure(error: string | null): ProviderError | null {
  if (!error) return null;
  const e = error.toLowerCase();
  const kind = /api ?key|unauthori[sz]ed|forbidden/.test(e)
    ? 'AUTH'
    : /credit|balance|quota/.test(e)
      ? 'QUOTA_EXHAUSTED'
      : 'UNAVAILABLE';
  return new ProviderError(kind, {
    provider: 'millionverifier',
    httpStatus: 200,
    providerMessage:
      kind === 'AUTH'
        ? 'The verifier rejected the platform key.'
        : kind === 'QUOTA_EXHAUSTED'
          ? 'The verifier account is out of credits.'
          : 'The verifier could not check this address.',
  });
}

/**
 * MillionVerifier result → ours (INTEGRATIONS.md §5): disposable and invalid win over the role
 * flag; a role inbox that would deliver is ROLE (excluded from enrollment by default, ENR-02 AC3).
 * `error` (the check failed, no credit used) is a retryable provider failure, never a result.
 */
export function mapVerification(body: VerifyBody): EmailCheck {
  const failure = accountFailure(body.result ? null : body.error);
  if (failure) throw failure;
  const result = (body.result ?? '').toLowerCase();
  let mapped: VerificationResult;
  if (result === 'disposable') mapped = 'DISPOSABLE';
  else if (result === 'invalid') mapped = 'INVALID';
  else if ((result === 'ok' || result === 'catch_all') && body.role) mapped = 'ROLE';
  else if (result === 'ok') mapped = 'VALID';
  else if (result === 'catch_all') mapped = 'CATCH_ALL';
  else if (result === 'unknown') mapped = 'UNKNOWN';
  else {
    throw new ProviderError('UNAVAILABLE', {
      provider: 'millionverifier',
      httpStatus: 200,
      providerMessage: 'The verifier could not check this address.',
    });
  }
  return {
    result: mapped,
    subStatus: body.subresult,
    raw: {
      result: body.result,
      subresult: body.subresult,
      role: body.role,
      free: body.free,
      quality: body.quality,
    },
  };
}

export const millionVerifierAdapter: ProviderAdapter = {
  key: 'millionverifier',

  authHeaders() {
    return {};
  },

  authQuery(secret) {
    return { api: secret };
  },

  errorMessage(body) {
    const parsed = z.looseObject({ error: z.string() }).safeParse(body);
    return parsed.success ? parsed.data.error : null;
  },

  async testCredentials(http: ProviderHttp): Promise<CredentialCheck> {
    const res = await http.json({ method: 'GET', path: '/api/v3/credits', schema: CreditsSchema });
    const failure = accountFailure(res.error);
    if (failure) throw failure;
    return { plan: null };
  },

  emailVerifier: {
    async verifyEmail(http, email): Promise<EmailCheck> {
      const body = await http.json({
        method: 'GET',
        path: '/api/v3/',
        query: { email, timeout: 10 },
        schema: VerifySchema,
      });
      return mapVerification(body);
    },
  },
};
