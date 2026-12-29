import type { PrismaService } from '../../../database/prisma.service.js';
import {
  type ReplySuggestVars,
  SUGGEST_MAX_PREVIOUS,
  SUGGEST_PREVIOUS_CHAR_CAP,
  SUGGEST_REPLY_CHAR_CAP,
} from '../../../platform/ai/prompts/reply-suggest/v1.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import { parseWorkspaceSettings } from '../../../tenancy/workspace-settings.js';
import { brandVoiceOf, fieldsOf, type ProfileRow } from '../../business-profile/index.js';
import { normalizeEmail } from '../../identity/domain/index.js';
import { ownWords } from '../domain/index.js';

const cut = (value: string | null | undefined, max: number): string | null =>
  value ? value.trim().slice(0, max) || null : null;

const strings = (value: unknown, max: number, len: number): string[] =>
  Array.isArray(value)
    ? value
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .slice(0, max)
        .map((v) => v.slice(0, len))
    : [];

const profileSelect = {
  id: true,
  name: true,
  domain: true,
  summary: true,
  valueProposition: true,
  industriesServed: true,
  targetMarkets: true,
  differentiators: true,
  proofPoints: true,
  brandVoice: true,
} as const;

export interface SuggestionContext {
  vars: ReplySuggestVars;
  conversationId: string;
  /** Who would get the answer: re-checked against the suppression list. */
  emails: string[];
}

/**
 * What one suggested reply may see (05 §6 allowlist, INB-05, ADR-0066): the person's own words, up
 * to 3 of our earlier emails, the business profile of the thread's campaign (or the workspace's
 * only one), the booking link and first names. No addresses and no phone numbers. Null when the
 * message is gone or redacted.
 */
export async function loadSuggestionContext(
  db: TenantClient,
  prisma: PrismaService,
  workspaceId: string,
  input: { messageId: string; requestedByUserId: string | null; instruction: string | null },
): Promise<SuggestionContext | null> {
  const m = await db.message.findFirst({
    where: { id: input.messageId, workspaceId, direction: 'INBOUND' },
    select: {
      conversationId: true,
      fromEmail: true,
      bodyText: true,
      createdAt: true,
      classification: { select: { category: true, overriddenCategory: true } },
      recipient: {
        select: { campaign: { select: { bookingUrl: true, businessProfileId: true } } },
      },
      contact: {
        select: { firstName: true, email: true, company: { select: { name: true } } },
      },
      inboxConnection: {
        select: { displayName: true, signatureText: true, ownerUserId: true },
      },
    },
  });
  if (!m?.bodyText || !m.fromEmail) return null;

  const ours = (
    await db.message.findMany({
      where: {
        workspaceId,
        conversationId: m.conversationId,
        direction: 'OUTBOUND',
        status: 'SENT',
        bodyText: { not: null },
        createdAt: { lt: m.createdAt },
      },
      orderBy: { createdAt: 'desc' },
      take: SUGGEST_MAX_PREVIOUS,
      select: { bodyText: true },
    })
  ).map((row) => row.bodyText!);
  const reply = ownWords(m.bodyText, ours[0] ?? null).slice(0, SUGGEST_REPLY_CHAR_CAP);
  if (!reply.trim()) return null;

  const campaign = m.recipient?.campaign ?? null;
  const profiles = await db.businessProfile.findMany({
    where: campaign
      ? { workspaceId, id: campaign.businessProfileId }
      : { workspaceId, deletedAt: null, archivedAt: null },
    take: 2,
    select: profileSelect,
  });
  // Two or more and no campaign: we cannot tell which business the person wrote to.
  const profile = profiles.length === 1 ? profiles[0]! : null;
  // fieldsOf reads only the content columns selected above.
  const fields = profile ? fieldsOf(profile as unknown as ProfileRow) : null;
  const voice = profile ? brandVoiceOf(profile.brandVoice) : null;
  const offerings = profile
    ? await db.offering.findMany({
        where: { workspaceId, businessProfileId: profile.id, archivedAt: null },
        orderBy: { sortOrder: 'asc' },
        take: 5,
        select: { name: true, description: true, keyFeatures: true },
      })
    : [];

  const box = m.inboxConnection;
  const [owner, member, workspace] = await Promise.all([
    box.ownerUserId && !box.displayName
      ? prisma.user.findUnique({ where: { id: box.ownerUserId }, select: { name: true } })
      : null,
    input.requestedByUserId
      ? db.workspaceMember.findFirst({
          where: { workspaceId, userId: input.requestedByUserId },
          select: { bookingUrl: true },
        })
      : null,
    // `workspaces` is not tenant-scoped: read through the system client (ADR-0033).
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { settings: true } }),
  ]);
  // MTG-01: the campaign's link, then the person's own, then the workspace's.
  const bookingUrl =
    campaign?.bookingUrl ||
    member?.bookingUrl ||
    parseWorkspaceSettings(workspace?.settings).bookingUrl ||
    null;
  // A colleague may have answered: never greet them with the lead's name.
  const isLead =
    Boolean(m.contact?.email) && normalizeEmail(m.contact!.email!) === normalizeEmail(m.fromEmail);

  return {
    conversationId: m.conversationId,
    emails: [...new Set([m.fromEmail, ...(m.contact?.email ? [m.contact.email] : [])])],
    vars: {
      business:
        profile && fields
          ? {
              name: profile.name.slice(0, 200),
              domain: profile.domain,
              summary: cut(fields.summary, 1500),
              valueProposition: cut(fields.valueProposition, 600),
              differentiators: strings(fields.differentiators, 10, 300),
            }
          : null,
      offerings: offerings.map((o) => ({
        name: o.name.slice(0, 200),
        description: cut(o.description, 1000),
        keyFeatures: strings(o.keyFeatures, 10, 300),
      })),
      proofPoints: (fields?.proofPoints ?? [])
        .map((p) => p.text.slice(0, 300))
        .filter((t) => t.trim())
        .slice(0, 20),
      brandVoice: {
        tone: cut(fields?.toneOfVoice?.description, 300),
        traits: strings(fields?.toneOfVoice?.traits, 10, 60),
        avoidPhrases: strings(voice?.avoidPhrases, 30, 100),
      },
      sender: {
        name: cut(box.displayName ?? owner?.name, 120),
        signatureAdded: !!box.signatureText?.trim(),
      },
      lead: {
        firstName: isLead ? cut(m.contact?.firstName, 100) : null,
        companyName: cut(m.contact?.company?.name, 200),
      },
      category: m.classification
        ? (m.classification.overriddenCategory ?? m.classification.category)
        : null,
      bookingUrl,
      previousMessages: ours
        .reverse()
        .map((t) =>
          t
            .replace(/https?:\/\/\S+/g, '[link]')
            .slice(0, SUGGEST_PREVIOUS_CHAR_CAP)
            .trim(),
        )
        .filter(Boolean),
      reply,
      userInstruction: cut(input.instruction, 500),
    },
  };
}
