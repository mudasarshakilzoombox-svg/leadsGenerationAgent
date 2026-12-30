// Route-table security check (threat model TM-01): every route is either explicitly @Public() or
// session-guarded (global default), every /workspaces/:workspaceId route runs TenantGuard, and
// every mutating tenant route declares @RequirePermission() or @SelfService().
import { describe, expect, it } from 'vitest';
import { apiRoutes } from '../src/openapi/route-table.js';

/** Routes that are intentionally reachable without a session. */
const EXPECTED_PUBLIC = [
  'POST auth/signup',
  'POST auth/verify-email',
  'POST auth/verify-email/resend',
  'POST auth/login',
  'POST auth/password/forgot',
  'POST auth/password/reset',
  // Google / Microsoft sign-in (AUTH-03): the callback and link steps run before a session exists.
  'GET auth/providers',
  'GET auth/oauth/:provider/start',
  'GET auth/oauth/:provider/callback',
  'GET auth/oauth/link',
  'POST auth/oauth/link',
  'POST auth/oauth/link/confirm',
  'GET auth/oauth/fake/:provider',
  'GET auth/oauth/fake/:provider/authorize',
  // Fake mailbox consent (ADR-0054): fake mode only, 404 otherwise.
  'GET mailboxes/oauth/fake/:provider',
  'GET mailboxes/oauth/fake/:provider/authorize',
  // Email change links are opened from an inbox, possibly signed out (AUTH-06).
  'POST auth/email/confirm',
  'POST auth/email/revert',
  'GET invitations/lookup',
  // Unsubscribe links (SND-05, ADR-0062): the signed token is the credential; GET changes nothing.
  'GET u/:token',
  'POST u/:token',
  // Stripe webhooks: the signature over the raw body is the credential (ADR-0069).
  'POST webhooks/stripe',
  // Fake payment pages (ADR-0069): fake mode only, 404 otherwise.
  'GET billing/fake/checkout/:id',
  'GET billing/fake/checkout/:id/:act',
  'GET billing/fake/portal/:id',
  'GET billing/fake/portal/:id/:act',
  'GET billing/fake/invoice/:id',
  'GET billing/fake/invoice/:id/pay',
  'GET health/live',
  'GET health/ready',
  'GET system/info',
].sort();

describe('route security table', () => {
  const all = apiRoutes();

  it('discovers the routes', () => {
    expect(all.length).toBeGreaterThan(20);
  });

  it('exposes exactly the expected public routes', () => {
    expect(
      all
        .filter((r) => r.isPublic)
        .map((r) => r.key)
        .sort(),
    ).toEqual(EXPECTED_PUBLIC);
  });

  it.each(
    all.filter((r) => r.path.startsWith('workspaces/:workspaceId')).map((r) => [r.key, r] as const),
  )('%s runs TenantGuard', (_key, route) => {
    expect(route.tenantGuarded).toBe(true);
    expect(route.isPublic).toBe(false);
  });

  it.each(
    all
      .filter((r) => r.path.startsWith('workspaces/:workspaceId') && r.method !== 'GET')
      .map((r) => [r.key, r] as const),
  )('%s declares a permission', (_key, route) => {
    expect(route.declaresPermission).toBe(true);
  });
});

describe('admin routes (SA-02, SA-03)', () => {
  const admin = apiRoutes().filter((r) => r.path.startsWith('admin/'));

  it('exist and are never public', () => {
    expect(admin.map((r) => r.key).sort()).toEqual(
      [
        'DELETE admin/kill-switches/:killSwitchId',
        'GET admin/kill-switches',
        'PATCH admin/workspaces/:targetWorkspaceId/standing',
        'POST admin/kill-switches',
      ].sort(),
    );
    expect(admin.every((r) => !r.isPublic && r.platformAdmin)).toBe(true);
    expect(admin.filter((r) => r.method !== 'GET').every((r) => r.recentAuthSeconds)).toBe(true);
  });
});
