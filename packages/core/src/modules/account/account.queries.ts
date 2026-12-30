// Integrations and billing read models. Credentials and secrets are never selected.
import { Inject, Injectable } from '@nestjs/common';
import type { Billing, Integrations } from '@lga/contracts';
import { APP_CONFIG } from '../../config/config.module.js';
import type { BaseServerEnv } from '../../config/env.js';
import { PrismaService } from '../../database/prisma.service.js';
import { CREDIT_PACKS, isPlanKey, PLAN_KEYS, PLANS } from '../../platform/billing/plans.js';
import type { WorkspaceAccess } from '../../tenancy/workspace-access.service.js';
import {
  CreditsService,
  EmailAllowance,
  EntitlementService,
  PLAN_USAGE,
  type PlanUsage,
} from '../billing/index.js';
import { emailMeter } from '../billing/domain/index.js';
import {
  connectionSelect,
  effectiveDefaultId,
  providerCatalog,
  toProviderConnection,
} from '../integrations/index.js';

@Injectable()
export class AccountQueries {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementService,
    private readonly allowance: EmailAllowance,
    @Inject(PLAN_USAGE) private readonly planUsage: PlanUsage,
    private readonly credits: CreditsService,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
  ) {}

  async integrations(access: WorkspaceAccess): Promise<Integrations> {
    const db = access.db;
    const [providers, mailboxes, calendars, domains] = await Promise.all([
      // Data-type connections only: mailboxes and calendars are listed from their own tables.
      db.providerConnection.findMany({
        where: { revokedAt: null, category: { in: ['DATA', 'VERIFICATION', 'SEARCH', 'CRM'] } },
        select: connectionSelect,
        orderBy: { createdAt: 'asc' },
      }),
      db.inboxConnection.findMany({
        where: { deletedAt: null },
        select: {
          id: true,
          emailAddress: true,
          provider: true,
          status: true,
          statusReason: true,
          dailyLimit: true,
          lastSyncedAt: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
      db.calendarConnection.findMany({
        select: { id: true, provider: true, status: true, bookingUrl: true },
        orderBy: { createdAt: 'asc' },
      }),
      db.sendingDomain.findMany({
        select: {
          id: true,
          domain: true,
          spfStatus: true,
          dkimStatus: true,
          dmarcStatus: true,
          mxStatus: true,
          lastCheckedAt: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    const iso = (d: Date | null) => d?.toISOString() ?? null;
    const defaultId = effectiveDefaultId(providers);
    return {
      providers: providers.map((p) => toProviderConnection(p, defaultId)),
      catalog: providerCatalog(this.env.INTEGRATIONS_MODE),
      mailboxes: mailboxes.map((m) => ({ ...m, lastSyncedAt: iso(m.lastSyncedAt) })),
      calendars,
      domains: domains.map((d) => ({
        id: d.id,
        domain: d.domain,
        spf: d.spfStatus,
        dkim: d.dkimStatus,
        dmarc: d.dmarcStatus,
        mx: d.mxStatus,
        lastCheckedAt: iso(d.lastCheckedAt),
      })),
    };
  }

  async billing(access: WorkspaceAccess): Promise<Billing> {
    const workspace = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: access.workspaceId },
      select: {
        planKey: true,
        status: true,
        trialEndsAt: true,
        subscription: { select: { status: true, billingInterval: true, currentPeriodEnd: true } },
      },
    });
    const plan = isPlanKey(workspace.planKey) ? PLANS[workspace.planKey] : PLANS.trial;
    const now = new Date();
    // Not cached: this page is opened right after buying more (ADR-0070).
    const [limits, used, emails, credits] = await Promise.all([
      this.entitlements.fresh(access.workspaceId),
      this.planUsage.count(access.workspaceId),
      this.allowance.usage(access.db, access.workspaceId, now),
      this.credits.balance(access.workspaceId),
    ]);
    return {
      plan: {
        key: workspace.planKey,
        name: plan.name,
        priceMonthlyCents: plan.prices?.monthly ?? null,
        status: workspace.status,
        trialEndsAt: workspace.trialEndsAt?.toISOString() ?? null,
      },
      subscription: workspace.subscription
        ? {
            status: workspace.subscription.status,
            billingInterval: workspace.subscription.billingInterval,
            currentPeriodEnd: workspace.subscription.currentPeriodEnd?.toISOString() ?? null,
          }
        : null,
      usage: {
        seats: { used: used.seats, limit: limits.seats },
        mailboxes: { used: used.mailboxes, limit: limits.mailboxes },
        businessProfiles: { used: used.businessProfiles, limit: limits.businessProfiles },
        contacts: { used: used.contactsStored, limit: limits.contactsStored },
        activeCampaigns: { used: used.activeCampaigns, limit: limits.activeCampaigns },
        emails: emailMeter(
          { perMonth: limits.emailsPerMonth, total: limits.emailsTotal },
          emails,
          now,
        ),
        credits: {
          remaining: Number(credits.availableMillicredits) / 1000,
          monthlyIncluded: plan.limits.monthlyCredits || plan.limits.trialCredits,
        },
      },
      catalog: PLAN_KEYS.map((key) => {
        const p = PLANS[key];
        return {
          key,
          name: p.name,
          priceMonthlyCents: p.prices?.monthly ?? null,
          priceAnnualPerMonthCents: p.prices?.annualPerMonth ?? null,
          seats: p.limits.seats,
          mailboxes: p.limits.mailboxes,
          emailsPerMonth: p.limits.emailsPerMonth,
          monthlyCredits: p.limits.monthlyCredits || p.limits.trialCredits,
          contactsStored: p.limits.contactsStored,
          businessProfiles: p.limits.businessProfiles,
          activeCampaigns: p.limits.activeCampaigns,
          addOns: p.addOns ? { seat: p.addOns.seat, mailbox: p.addOns.mailbox } : null,
        };
      }),
      packs: Object.entries(CREDIT_PACKS).map(([key, p]) => ({
        key,
        credits: p.credits,
        priceCents: p.price,
      })),
    };
  }
}
