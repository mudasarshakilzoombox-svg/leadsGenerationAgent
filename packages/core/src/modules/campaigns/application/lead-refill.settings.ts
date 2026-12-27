import type { LeadRefillSetting, LeadRefillStopReason } from '@lga/contracts';
import { Prisma } from '../../../generated/prisma/client.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import { parseLeadRefill } from '../domain/index.js';

/** Locks the campaign row and returns its settings JSON (read-modify-write of `settings`). */
async function lockedSettings(
  tx: TenantClient,
  workspaceId: string,
  campaignId: string,
): Promise<Record<string, unknown> | null> {
  await tx.$executeRaw`SELECT 1 FROM campaigns WHERE id = ${campaignId}::uuid AND workspace_id = ${workspaceId}::uuid FOR UPDATE`;
  const row = await tx.campaign.findFirst({
    where: { id: campaignId, workspaceId },
    select: { settings: true },
  });
  if (!row) return null;
  const settings = row.settings;
  return settings && typeof settings === 'object' && !Array.isArray(settings)
    ? { ...(settings as Record<string, unknown>) }
    : {};
}

/**
 * Writes `campaigns.settings.leadRefill` (CAM-14, ADR-0064) under the campaign row lock, keeping
 * any other settings. Does not touch `row_version`: callers that need If-Match check it first.
 */
export async function writeLeadRefill(
  tx: TenantClient,
  workspaceId: string,
  campaignId: string,
  next: LeadRefillSetting,
): Promise<LeadRefillSetting | null> {
  const settings = await lockedSettings(tx, workspaceId, campaignId);
  if (!settings) return null;
  const previous = parseLeadRefill(settings);
  await tx.campaign.updateMany({
    where: { id: campaignId, workspaceId },
    data: { settings: { ...settings, leadRefill: next } as Prisma.InputJsonValue },
  });
  return previous;
}

/**
 * Switches refill off by itself (a stop reason, kept until a person turns it on again). Returns
 * false when refill was already off or stopped.
 */
export async function stopLeadRefill(
  tx: TenantClient,
  workspaceId: string,
  campaignId: string,
  reason: LeadRefillStopReason,
  now: Date = new Date(),
): Promise<boolean> {
  const settings = await lockedSettings(tx, workspaceId, campaignId);
  if (!settings) return false;
  const current = parseLeadRefill(settings);
  if (!current?.enabled || current.stoppedReason) return false;
  // Off, so the refill sweep no longer reads it; the reason stays for the campaign page.
  const next: LeadRefillSetting = {
    ...current,
    enabled: false,
    stoppedReason: reason,
    stoppedAt: now.toISOString(),
  };
  await tx.campaign.updateMany({
    where: { id: campaignId, workspaceId },
    data: { settings: { ...settings, leadRefill: next } as Prisma.InputJsonValue },
  });
  return true;
}
