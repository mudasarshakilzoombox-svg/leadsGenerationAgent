import { PrismaService } from '../../../database/prisma.service.js';
import {
  DEFAULT_MAX_BODY_WORDS,
  type DraftGenerateVars,
  MAX_FACTS_IN_PROMPT,
  MAX_SUBJECT_CHARS,
} from '../../../platform/ai/prompts/draft-generate/v1.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import { parseWorkspaceSettings } from '../../../tenancy/workspace-settings.js';
import { brandVoiceOf, fieldsOf, type ProfileRow } from '../../business-profile/index.js';
import { distributeByCapacity, type MergeValues } from '../domain/index.js';

/**
 * Everything one draft needs (CAM-04, ADR-0058): the Copywriter context (05 §6 allowlist only),
 * the alias maps for facts, the merge values for L0 templates and the recipient facts for the
 * PRE-13 suppression and country re-check. Shared by the worker (generation) and the API (a
 * human edit is linted against the same context).
 */
export type DraftContext = {
  vars: DraftGenerateVars;
  /** `f1` → research_facts.id. */
  factIdByAlias: Map<string, string>;
  aliasByFactId: Map<string, string>;
  mergeValues: MergeValues;
  /**
   * What the text is linted against: `vars`, and for L0 templates also the booking link of the
   * sender or the workspace (MTG-01, ADR-0067). The Copywriter only ever gets the campaign's own.
   */
  lintVars: DraftGenerateVars;
  campaign: { id: string; status: string; autonomyLevel: string; deletedAt: Date | null };
  step: {
    id: string;
    stepOrder: number;
    subjectTemplate: string | null;
    bodyTemplate: string | null;
  };
  recipient: {
    id: string;
    status: string;
    contactId: string;
    /** The sender the draft was written for; `assign` when it was just picked (sticky). */
    senderMailboxId: string | null;
    assignSender: boolean;
  };
  contact: {
    email: string | null;
    country: string | null;
    lawfulBasis: string;
    status: string;
    deleted: boolean;
    companyDomain: string | null;
    companyStatus: string | null;
  };
};

const strings = (value: unknown, max = 10): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, max)
    : [];

const cut = (value: string | null | undefined, max: number): string | null =>
  value ? value.trim().slice(0, max) || null : null;

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
};

async function fallbackBookingUrl(
  db: TenantClient,
  prisma: PrismaService,
  workspaceId: string,
  ownerUserId: string | null,
): Promise<string | null> {
  const [member, workspace] = await Promise.all([
    ownerUserId
      ? db.workspaceMember.findFirst({
          where: { workspaceId, userId: ownerUserId },
          select: { bookingUrl: true },
        })
      : null,
    // `workspaces` is not tenant-scoped: read through the system client (ADR-0033).
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { settings: true } }),
  ]);
  const url = member?.bookingUrl || parseWorkspaceSettings(workspace?.settings).bookingUrl;
  return url && hostOf(url) ? url : null;
}

/** Loads the context of one recipient and step, or null when the rows are gone. */
export async function loadDraftContext(
  db: TenantClient,
  prisma: PrismaService,
  workspaceId: string,
  input: { recipientId: string; stepId: string; userInstruction?: string | null },
  now: Date = new Date(),
): Promise<DraftContext | null> {
  const recipient = await db.campaignRecipient.findFirst({
    where: { id: input.recipientId, workspaceId },
    select: {
      id: true,
      status: true,
      contactId: true,
      inboxConnectionId: true,
      lead: { select: { segment: { select: { painPoints: true } } } },
      contact: {
        select: {
          firstName: true,
          title: true,
          seniority: true,
          department: true,
          email: true,
          country: true,
          lawfulBasis: true,
          status: true,
          deletedAt: true,
          companyId: true,
          company: {
            select: {
              name: true,
              domain: true,
              status: true,
              industry: true,
              employeeRange: true,
            },
          },
        },
      },
      campaign: {
        select: {
          id: true,
          status: true,
          autonomyLevel: true,
          bookingUrl: true,
          deletedAt: true,
          offeringId: true,
          businessProfile: {
            select: {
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
            },
          },
          icp: { select: { painPoints: true, buyingTriggers: true, offeringIds: true } },
          steps: {
            orderBy: { stepOrder: 'asc' },
            select: {
              id: true,
              stepOrder: true,
              intent: true,
              threadMode: true,
              aiInstructions: true,
              subjectTemplate: true,
              bodyTemplate: true,
            },
          },
          mailboxes: {
            orderBy: { createdAt: 'asc' },
            select: {
              weight: true,
              inboxConnection: {
                select: {
                  id: true,
                  emailAddress: true,
                  displayName: true,
                  signatureText: true,
                  ownerUserId: true,
                  status: true,
                  dailyLimit: true,
                  deletedAt: true,
                },
              },
            },
          },
        },
      },
    },
  });
  if (!recipient) return null;
  const campaign = recipient.campaign;
  const step = campaign.steps.find((s) => s.id === input.stepId);
  if (!step) return null;
  const contact = recipient.contact;
  const company = contact.company;
  const profile = campaign.businessProfile;
  // fieldsOf reads only the content columns selected above.
  const fields = fieldsOf(profile as unknown as ProfileRow);
  const voice = brandVoiceOf(profile.brandVoice);

  // Offerings: the campaign's offering, else the ICP's, else the profile's active ones.
  const offeringIds = campaign.offeringId ? [campaign.offeringId] : campaign.icp.offeringIds;
  const offerings = await db.offering.findMany({
    where: {
      workspaceId,
      businessProfileId: profile.id,
      archivedAt: null,
      ...(offeringIds.length ? { id: { in: offeringIds } } : {}),
    },
    orderBy: { sortOrder: 'asc' },
    take: 5,
    select: { name: true, description: true, keyFeatures: true },
  });

  // Facts about the lead's company (ENR-04): unexpired, most confident first.
  const facts = contact.companyId
    ? await db.researchFact.findMany({
        where: { workspaceId, companyId: contact.companyId, expiresAt: { gt: now } },
        orderBy: [{ confidence: 'desc' }, { retrievedAt: 'desc' }],
        take: MAX_FACTS_IN_PROMPT,
        select: { id: true, statement: true, sourceUrl: true },
      })
    : [];
  const factIdByAlias = new Map<string, string>();
  const aliasByFactId = new Map<string, string>();
  const factVars = facts.flatMap((f, i) => {
    const alias = `f${i + 1}`;
    const domain = hostOf(f.sourceUrl);
    if (!domain) return [];
    factIdByAlias.set(alias, f.id);
    aliasByFactId.set(f.id, alias);
    return [{ id: alias, statement: f.statement.slice(0, 300), sourceDomain: domain }];
  });

  // Earlier subjects of this lead's thread (so follow-ups do not repeat them).
  const earlier = await db.messageDraft.findMany({
    where: {
      workspaceId,
      recipientId: recipient.id,
      status: { in: ['NEEDS_REVIEW', 'APPROVED', 'SENT'] },
      step: { stepOrder: { lt: step.stepOrder } },
    },
    orderBy: { step: { stepOrder: 'asc' } },
    take: 5,
    select: { subject: true },
  });

  // The sender: the recipient's sticky mailbox if it is still a campaign sender, else a pick.
  const senders = campaign.mailboxes.filter((m) => !m.inboxConnection.deletedAt);
  let sender = senders.find((m) => m.inboxConnection.id === recipient.inboxConnectionId);
  let assignSender = false;
  if (!sender && senders.length > 0) {
    const pick = distributeByCapacity(
      [{ id: recipient.id, mailboxId: null }],
      senders.map((m) => ({
        id: m.inboxConnection.id,
        weight: m.weight,
        available: m.inboxConnection.status === 'CONNECTED' ? m.inboxConnection.dailyLimit : 0,
      })),
    ).get(recipient.id);
    sender = senders.find((m) => m.inboxConnection.id === pick) ?? senders[0];
    assignSender = sender !== undefined;
  }
  const box = sender?.inboxConnection ?? null;
  const ownerName =
    box?.ownerUserId && !box.displayName
      ? ((await prisma.user.findUnique({ where: { id: box.ownerUserId }, select: { name: true } }))
          ?.name ?? null)
      : null;
  const senderName = cut(box?.displayName ?? ownerName, 120);
  const signature = cut(box?.signatureText ?? voice.signature ?? senderName, 500);

  const bookingUrl =
    campaign.bookingUrl && hostOf(campaign.bookingUrl) ? campaign.bookingUrl : null;
  // MTG-01 (ADR-0067): `{{bookingLink}}` is the campaign's link, then the sender's own, then the
  // workspace's.
  const templateLink =
    campaign.autonomyLevel === 'L0'
      ? (bookingUrl ??
        (await fallbackBookingUrl(db, prisma, workspaceId, box?.ownerUserId ?? null)))
      : bookingUrl;
  const companyName = cut(company?.name, 200) ?? 'your company';
  const segmentPains = strings(recipient.lead.segment?.painPoints);
  const vars: DraftGenerateVars = {
    sender: { name: senderName, signature },
    business: {
      name: profile.name.slice(0, 200),
      domain: profile.domain,
      summary: cut(fields.summary, 1500),
      valueProposition: cut(fields.valueProposition, 600),
      differentiators: fields.differentiators.slice(0, 10).map((d) => d.slice(0, 300)),
    },
    offerings: offerings.map((o, i) => ({
      id: `o${i + 1}`,
      name: o.name.slice(0, 200),
      description: cut(o.description, 1000),
      keyFeatures: strings(o.keyFeatures).map((k) => k.slice(0, 300)),
    })),
    proofPoints: fields.proofPoints
      .slice(0, 20)
      .map((p, i) => ({ id: `pp${i + 1}`, text: p.text.slice(0, 300) })),
    persona: {
      painPoints: [...segmentPains, ...strings(campaign.icp.painPoints)]
        .slice(0, 10)
        .map((p) => p.slice(0, 300)),
      buyingTriggers: strings(campaign.icp.buyingTriggers).map((p) => p.slice(0, 300)),
    },
    brandVoice: {
      tone: cut(fields.toneOfVoice?.description, 300),
      traits: (fields.toneOfVoice?.traits ?? []).slice(0, 10).map((t) => t.slice(0, 60)),
      preferredCta: cut(voice.preferredCta, 200),
      avoidPhrases: voice.avoidPhrases.slice(0, 30).map((p) => p.slice(0, 100)),
    },
    step: {
      order: step.stepOrder,
      totalSteps: campaign.steps.length,
      intent: step.intent,
      threadMode: step.threadMode,
      instructions: cut(step.aiInstructions, 1000),
      userInstruction: cut(input.userInstruction, 500),
      previousSubjects: earlier.map((d) => d.subject.slice(0, 200)).filter(Boolean),
    },
    lead: {
      firstName: cut(contact.firstName, 100),
      title: cut(contact.title, 200),
      seniority: contact.seniority === 'UNKNOWN' ? null : contact.seniority,
      department: cut(contact.department, 60),
      companyName,
      industry: cut(company?.industry, 120),
      sizeRange: cut(company?.employeeRange, 60),
      country: cut(contact.country, 60),
    },
    facts: factVars,
    links: {
      allowedDomains: bookingUrl ? [hostOf(bookingUrl)!] : [],
      bookingUrl,
    },
    limits: { maxSubjectChars: MAX_SUBJECT_CHARS, maxBodyWords: DEFAULT_MAX_BODY_WORDS },
    senderContacts: box ? [box.emailAddress.slice(0, 200)] : [],
  };

  return {
    vars,
    lintVars:
      templateLink === bookingUrl
        ? vars
        : { ...vars, links: { ...vars.links, bookingUrl: templateLink } },
    factIdByAlias,
    aliasByFactId,
    mergeValues: {
      firstName: contact.firstName,
      companyName: company?.name ?? null,
      title: contact.title,
      industry: company?.industry ?? null,
      senderName,
      bookingLink: templateLink,
    },
    campaign: {
      id: campaign.id,
      status: campaign.status,
      autonomyLevel: campaign.autonomyLevel,
      deletedAt: campaign.deletedAt,
    },
    step: {
      id: step.id,
      stepOrder: step.stepOrder,
      subjectTemplate: step.subjectTemplate,
      bodyTemplate: step.bodyTemplate,
    },
    recipient: {
      id: recipient.id,
      status: recipient.status,
      contactId: recipient.contactId,
      senderMailboxId: box?.id ?? null,
      assignSender,
    },
    contact: {
      email: contact.email,
      country: contact.country,
      lawfulBasis: contact.lawfulBasis,
      status: contact.status,
      deleted: contact.deletedAt !== null,
      companyDomain: company?.domain ?? null,
      companyStatus: company?.status ?? null,
    },
  };
}
