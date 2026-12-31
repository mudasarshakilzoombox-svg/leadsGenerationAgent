// Route-table security check (threat model TM-01): every route is either explicitly @Public() or
// session-guarded (global default), every /workspaces/:workspaceId route runs TenantGuard, and
// every mutating tenant route declares @RequirePermission() or @SelfService().
import { SUPPORT_VIEW_PERMISSIONS, SUPPORT_WRITE_PERMISSIONS } from '@lga/core';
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

describe('admin routes (SA-01 to SA-06, ADR-0071)', () => {
  const admin = apiRoutes().filter((r) => r.path.startsWith('admin/'));

  it('all sit behind the console rule and are never public', () => {
    expect(admin.length).toBeGreaterThan(15);
    expect(admin.filter((r) => r.isPublic || !r.platformAdmin).map((r) => r.key)).toEqual([]);
    // And nothing else claims to.
    expect(apiRoutes().filter((r) => r.platformAdmin && !r.path.startsWith('admin/'))).toEqual([]);
  });

  it('only the way to the two-step check works without it', () => {
    expect(
      admin
        .filter((r) => r.withoutMfa)
        .map((r) => r.key)
        .sort(),
    ).toEqual([
      'GET admin/mfa',
      'POST admin/mfa/confirm',
      'POST admin/mfa/setup',
      'POST admin/mfa/verify',
    ]);
  });

  it('every change needs a recent confirmation, except these', () => {
    expect(
      admin
        .filter((r) => r.method !== 'GET' && !r.recentAuthSeconds)
        .map((r) => r.key)
        .sort(),
    ).toEqual([
      // Ending access is always safe.
      'DELETE admin/impersonations/:supportSessionId',
      'DELETE admin/impersonations/current',
      // Confirmed by typing the workspace name.
      'POST admin/impersonations/current/write',
      // This is the confirmation.
      'POST admin/mfa/verify',
    ]);
  });
});

describe('support access (SA-05, ADR-0071)', () => {
  const all = apiRoutes();

  it('can change exactly these, and only in write mode', () => {
    // A new route is refused until someone decides otherwise here. Never add sending, launching,
    // approving, credits, money, exports, keys, mailboxes, members, compliance or bulk changes.
    expect(
      all
        .filter((r) => r.supportWritable)
        .map((r) => r.key)
        .sort(),
    ).toEqual([
      'PATCH workspaces/:workspaceId',
      'PATCH workspaces/:workspaceId/business-profiles/:profileId',
      'PATCH workspaces/:workspaceId/business-profiles/:profileId/offerings/:offeringId',
      'PATCH workspaces/:workspaceId/campaigns/:campaignId',
      'PATCH workspaces/:workspaceId/companies/:companyId',
      'PATCH workspaces/:workspaceId/contacts/:contactId',
      'PATCH workspaces/:workspaceId/icps/:icpId',
      'POST workspaces/:workspaceId/business-profiles/:profileId/offerings',
      'PUT workspaces/:workspaceId/business-profiles/:profileId/offerings/order',
      'PUT workspaces/:workspaceId/campaigns/:campaignId/steps',
    ]);
    expect(all.filter((r) => r.supportAllowed).map((r) => r.key)).toEqual(['POST auth/logout']);
  });

  it('opens no protected read except the audit log and analytics', () => {
    const view = new Set<string>(SUPPORT_VIEW_PERMISSIONS);
    const reads = all.filter((r) => r.method === 'GET' && r.permissions.length > 0);
    const open = reads.filter((r) => r.permissions.every((p) => view.has(p)));
    expect(open.map((r) => r.key).filter((k) => !k.includes('/analytics'))).toEqual([
      'GET workspaces/:workspaceId/audit-log',
    ]);
  });

  it('never opens an export or a data request, also in write mode', () => {
    const closed = all.filter((r) =>
      r.permissions.some((p) => p === 'contacts.export' || p === 'compliance.manage'),
    );
    expect(closed.length).toBeGreaterThan(4);
    expect(closed.filter((r) => r.supportWritable || r.supportAllowed)).toEqual([]);
    const granted = new Set<string>([...SUPPORT_VIEW_PERMISSIONS, ...SUPPORT_WRITE_PERMISSIONS]);
    expect(granted.has('contacts.export')).toBe(false);
    expect(granted.has('compliance.manage')).toBe(false);
  });
});
