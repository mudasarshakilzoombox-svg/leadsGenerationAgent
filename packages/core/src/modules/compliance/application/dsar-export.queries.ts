import { Injectable } from '@nestjs/common';
import type { DsarExport, DsarPreview, DsarType } from '@lga/contracts';
import type { TenantClient } from '../../../tenancy/tenant-client.js';

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** Messages linked to the person's contacts or enrollments, or sent from or to the address. */
function messageWhere(workspaceId: string, contactIds: string[], email: string) {
  return {
    workspaceId,
    OR: [
      ...(contactIds.length ? [{ contactId: { in: contactIds } }] : []),
      ...(contactIds.length ? [{ recipient: { contactId: { in: contactIds } } }] : []),
      { fromEmail: { equals: email, mode: 'insensitive' as const } },
      { toEmails: { has: email } },
      { ccEmails: { has: email } },
    ],
  };
}

/**
 * Read model for data subject requests (CMP-04, ADR-0059): what the workspace holds about an
 * address, as counts (the preview shown before an action) and as the access export document.
 * Reads cross module tables, which read models may (ADR-0035); it writes nothing.
 */
@Injectable()
export class DsarExportQueries {
  async preview(
    db: TenantClient,
    workspaceId: string,
    email: string,
    emailHash: Uint8Array<ArrayBuffer>,
  ): Promise<DsarPreview> {
    const contacts = await db.contact.findMany({
      where: { workspaceId, emailNormalized: email },
      select: { id: true, deletedAt: true },
    });
    const ids = contacts.map((c) => c.id);
    const byContact = { workspaceId, contactId: { in: ids } };
    const [leads, listMemberships, enrollments, liveEnrollments, drafts, conversations] =
      await Promise.all([
        db.lead.count({ where: byContact }),
        db.leadListMember.count({ where: { workspaceId, lead: { contactId: { in: ids } } } }),
        db.campaignRecipient.count({ where: byContact }),
        db.campaignRecipient.count({
          where: { ...byContact, status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] } },
        }),
        db.messageDraft.count({ where: { workspaceId, recipient: { contactId: { in: ids } } } }),
        db.conversation.count({ where: byContact }),
      ]);
    const [messages, meetings, verifications, suppression] = await Promise.all([
      db.message.count({ where: messageWhere(workspaceId, ids, email) }),
      db.meeting.count({ where: byContact }),
      db.emailVerification.count({
        where: { workspaceId, OR: [{ contactId: { in: ids } }, { emailNormalized: email }] },
      }),
      db.suppression.findFirst({ where: { workspaceId, emailHash }, select: { reason: true } }),
    ]);
    return {
      contacts: contacts.length,
      deletedContacts: contacts.filter((c) => c.deletedAt).length,
      leads,
      listMemberships,
      enrollments,
      liveEnrollments,
      drafts,
      conversations,
      messages,
      meetings,
      verifications,
      suppressed: suppression?.reason ?? null,
    };
  }

  /** CMP-04 AC2: one JSON document with everything held about the address. */
  async document(
    db: TenantClient,
    input: {
      workspaceId: string;
      email: string;
      emailHash: Uint8Array<ArrayBuffer>;
      request: { id: string; type: DsarType; receivedAt: Date };
    },
  ): Promise<DsarExport> {
    const { workspaceId, email } = input;
    const contacts = await db.contact.findMany({
      where: { workspaceId, emailNormalized: email },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        fullName: true,
        title: true,
        seniority: true,
        department: true,
        email: true,
        emailStatus: true,
        emailVerifiedAt: true,
        linkedinUrl: true,
        country: true,
        timezone: true,
        lawfulBasis: true,
        source: true,
        status: true,
        doNotContactReason: true,
        lastContactedAt: true,
        createdAt: true,
        updatedAt: true,
        deletedAt: true,
        company: { select: { name: true, domain: true } },
        fieldProvenance: {
          orderBy: { observedAt: 'asc' },
          select: {
            field: true,
            observedAt: true,
            dataSource: {
              select: {
                type: true,
                provider: true,
                lawfulBasis: true,
                retrievedAt: true,
                importBatch: { select: { fileName: true, sourceDescription: true } },
              },
            },
          },
        },
        leads: {
          orderBy: { createdAt: 'asc' },
          select: {
            stage: true,
            score: true,
            tier: true,
            overrideReason: true,
            disqualifiedReason: true,
            createdAt: true,
            icp: { select: { name: true } },
            scores: {
              orderBy: { computedAt: 'desc' },
              take: 1,
              select: { score: true, breakdown: true, computedAt: true },
            },
            listMembers: { select: { addedAt: true, leadList: { select: { name: true } } } },
          },
        },
        campaignRecipients: {
          orderBy: { enrolledAt: 'asc' },
          select: {
            status: true,
            stopReason: true,
            enrolledAt: true,
            lastSentAt: true,
            completedAt: true,
            campaign: { select: { name: true } },
            drafts: {
              orderBy: { createdAt: 'asc' },
              select: {
                subject: true,
                bodyText: true,
                status: true,
                createdAt: true,
                step: { select: { stepOrder: true } },
              },
            },
          },
        },
        meetings: {
          orderBy: { startsAt: 'asc' },
          select: { startsAt: true, endsAt: true, status: true, source: true, notes: true },
        },
      },
    });
    const ids = contacts.map((c) => c.id);
    const [messages, verifications, suppression, unsubscribes] = await Promise.all([
      db.message.findMany({
        where: messageWhere(workspaceId, ids, email),
        orderBy: { createdAt: 'asc' },
        select: {
          direction: true,
          status: true,
          fromEmail: true,
          toEmails: true,
          ccEmails: true,
          subject: true,
          bodyText: true,
          sentAt: true,
          receivedAt: true,
          classification: {
            select: { category: true, overriddenCategory: true, summary: true },
          },
        },
      }),
      db.emailVerification.findMany({
        where: { workspaceId, OR: [{ contactId: { in: ids } }, { emailNormalized: email }] },
        orderBy: { checkedAt: 'asc' },
        select: { result: true, checkedAt: true, provider: true },
      }),
      db.suppression.findFirst({
        where: { workspaceId, emailHash: input.emailHash },
        select: { reason: true, createdAt: true, sourceType: true },
      }),
      db.unsubscribe.findMany({
        where: {
          workspaceId,
          OR: [{ emailHash: input.emailHash }, ...(ids.length ? [{ contactId: { in: ids } }] : [])],
        },
        orderBy: { occurredAt: 'asc' },
        select: { method: true, occurredAt: true },
      }),
    ]);

    return {
      format: 'lga.dsar-export',
      version: 1,
      generatedAt: new Date().toISOString(),
      request: {
        id: input.request.id,
        type: input.request.type,
        receivedAt: input.request.receivedAt.toISOString(),
      },
      subject: { email },
      contacts: contacts.map((c) => ({
        firstName: c.firstName,
        lastName: c.lastName,
        fullName: c.fullName,
        title: c.title,
        seniority: c.seniority,
        department: c.department,
        email: c.email,
        emailStatus: c.emailStatus,
        emailVerifiedAt: iso(c.emailVerifiedAt),
        linkedinUrl: c.linkedinUrl,
        country: c.country,
        timezone: c.timezone,
        company: c.company,
        lawfulBasis: c.lawfulBasis,
        source: c.source,
        status: c.status,
        doNotContactReason: c.doNotContactReason,
        lastContactedAt: iso(c.lastContactedAt),
        createdAt: iso(c.createdAt),
        updatedAt: iso(c.updatedAt),
        deletedAt: iso(c.deletedAt),
        // GDPR Art. 14/15: where each value came from and on what basis.
        sources: c.fieldProvenance.map((p) => ({
          field: p.field,
          type: p.dataSource.type,
          provider: p.dataSource.provider,
          lawfulBasis: p.dataSource.lawfulBasis,
          collectedAt: iso(p.dataSource.retrievedAt),
          observedAt: iso(p.observedAt),
          importFile: p.dataSource.importBatch?.fileName ?? null,
          importSource: p.dataSource.importBatch?.sourceDescription ?? null,
        })),
        leads: c.leads.map((l) => ({
          icp: l.icp.name,
          stage: l.stage,
          score: l.score,
          tier: l.tier,
          overrideReason: l.overrideReason,
          disqualifiedReason: l.disqualifiedReason,
          createdAt: iso(l.createdAt),
          scoreReasons: l.scores[0]?.breakdown ?? null,
          lists: l.listMembers.map((m) => ({
            name: m.leadList.name,
            addedAt: iso(m.addedAt),
          })),
        })),
        campaigns: c.campaignRecipients.map((r) => ({
          campaign: r.campaign.name,
          status: r.status,
          stopReason: r.stopReason,
          enrolledAt: iso(r.enrolledAt),
          lastSentAt: iso(r.lastSentAt),
          completedAt: iso(r.completedAt),
          drafts: r.drafts.map((d) => ({
            step: d.step.stepOrder,
            status: d.status,
            subject: d.subject,
            body: d.bodyText,
            createdAt: iso(d.createdAt),
          })),
        })),
        meetings: c.meetings.map((m) => ({
          startsAt: iso(m.startsAt),
          endsAt: iso(m.endsAt),
          status: m.status,
          source: m.source,
          notes: m.notes,
        })),
      })),
      messages: messages.map((m) => ({
        direction: m.direction,
        status: m.status,
        from: m.fromEmail,
        to: m.toEmails,
        cc: m.ccEmails,
        subject: m.subject,
        body: m.bodyText,
        sentAt: iso(m.sentAt),
        receivedAt: iso(m.receivedAt),
        // How we understood their reply (ADR-0065).
        classification: m.classification
          ? {
              category: m.classification.overriddenCategory ?? m.classification.category,
              summary: m.classification.summary,
            }
          : null,
      })),
      emailVerifications: verifications.map((v) => ({
        result: v.result,
        checkedAt: v.checkedAt.toISOString(),
        provider: v.provider,
      })),
      suppression: suppression
        ? {
            reason: suppression.reason,
            since: suppression.createdAt.toISOString(),
            source: suppression.sourceType,
          }
        : null,
      unsubscribes: unsubscribes.map((u) => ({
        method: u.method,
        occurredAt: u.occurredAt.toISOString(),
      })),
    };
  }
}
