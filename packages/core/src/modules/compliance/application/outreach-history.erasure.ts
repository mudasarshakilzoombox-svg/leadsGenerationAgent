import { Injectable } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { clearAiRunPayloads } from '../../../platform/ai/ai-run-redaction.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { ErasureCounts, ErasureParticipant, ErasureSubject } from './erasure.js';

const bounceTypeOf = (metadata: Prisma.JsonValue): unknown =>
  metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata.bounceType : null;

/**
 * Redacts the person's outreach history (DATABASE_DESIGN §8.3 step 2, ADR-0059): messages,
 * conversations, message events, meetings and reply classifications are KEPT, so campaign and
 * mailbox counts stay right, but every address, subject, body, note and link to the person is
 * cleared. It runs first: the rows it detaches point at the recipients, leads and contacts the
 * later participants delete (those foreign keys stay NoAction on purpose, so a table nobody
 * redacts makes the erasure fail instead of keeping data).
 *
 * It predates the owning modules (email-engine, inbox, meetings), so it lives in compliance with
 * ownership exemptions: one place redacts a person's history, in one order.
 */
@Injectable()
export class OutreachHistoryErasure implements ErasureParticipant {
  readonly key = 'outreach-history';
  readonly order = 10;
  readonly models: readonly Prisma.ModelName[] = [
    'Message',
    'Conversation',
    'MessageEvent',
    'Meeting',
    'ReplyClassification',
    'ConversationReply',
    'ReplySuggestion',
  ];

  async erase(tx: TenantTx, s: ErasureSubject): Promise<ErasureCounts> {
    const { workspaceId } = s;
    const contactIds = [...s.contactIds];
    const recipientIds = contactIds.length
      ? (
          await tx.campaignRecipient.findMany({
            where: { workspaceId, contactId: { in: contactIds } },
            select: { id: true, conversationId: true },
          })
        ).map((r) => r.id)
      : [];
    const leadIds = contactIds.length
      ? (
          await tx.lead.findMany({
            where: { workspaceId, contactId: { in: contactIds } },
            select: { id: true },
          })
        ).map((l) => l.id)
      : [];

    // Messages linked to the person, or sent from or to one of their addresses (an inbound reply
    // may not be matched to a contact).
    const messageWhere: Prisma.MessageWhereInput = {
      workspaceId,
      OR: [
        ...(contactIds.length ? [{ contactId: { in: contactIds } }] : []),
        ...(recipientIds.length ? [{ recipientId: { in: recipientIds } }] : []),
        ...s.emails.flatMap((e) => [
          { fromEmail: { equals: e, mode: 'insensitive' as const } },
          { toEmails: { has: e } },
          { ccEmails: { has: e } },
        ]),
      ],
    };
    if (messageWhere.OR!.length === 0) return {};
    const messages = await tx.message.findMany({
      where: messageWhere,
      select: { id: true, conversationId: true },
    });
    const messageIds = messages.map((m) => m.id);
    const conversationIds = [...new Set(messages.map((m) => m.conversationId))];

    let redactedMessages = 0;
    if (messageIds.length) {
      // ownership-exempt: email-engine does not exist yet (ADR-0059)
      ({ count: redactedMessages } = await tx.message.updateMany({
        where: { workspaceId, id: { in: messageIds } },
        data: {
          contactId: null,
          recipientId: null,
          draftId: null,
          fromEmail: null,
          toEmails: [],
          ccEmails: [],
          subject: null,
          snippet: null,
          bodyText: null,
          bodyHtmlSanitized: null,
          attachments: Prisma.DbNull,
          errorMessage: null,
        },
      }));
    }
    // After the messages: the update above waits for a classification being written for one of
    // them (it locks the message, ADR-0065), so its summary is cleared too.
    let classifications = 0;
    if (messageIds.length) {
      // ownership-exempt: the redaction of the whole history stays in one participant (ADR-0059)
      ({ count: classifications } = await tx.replyClassification.updateMany({
        where: { workspaceId, messageId: { in: messageIds } },
        data: { summary: null, extracted: {}, actions: [] },
      }));
    }
    // Answers written in the inbox and suggested ones (ADR-0066). One still waiting is not sent:
    // its claim locks the row, so it sees the status set here.
    let replies = 0;
    let suggestions = 0;
    if (messageIds.length) {
      const replyWhere = { workspaceId, answeredMessageId: { in: messageIds } };
      // ownership-exempt: the redaction of the whole history stays in one participant (ADR-0059)
      await tx.conversationReply.updateMany({
        where: { ...replyWhere, status: 'QUEUED' },
        data: { status: 'FAILED', reasonCode: 'SEND_FAILED' },
      });
      // ownership-exempt: as above
      ({ count: replies } = await tx.conversationReply.updateMany({
        where: replyWhere,
        data: { bodyText: null },
      }));
      const suggested = await tx.replySuggestion.findMany({
        where: { workspaceId, messageId: { in: messageIds } },
        select: { id: true, aiRunId: true },
      });
      if (suggested.length) {
        const ids = suggested.map((r) => r.id);
        // ownership-exempt: as above
        await tx.replySuggestion.updateMany({
          where: { workspaceId, id: { in: ids }, status: 'PENDING' },
          data: { status: 'FAILED', failureCode: 'NOT_USABLE' },
        });
        // ownership-exempt: as above
        ({ count: suggestions } = await tx.replySuggestion.updateMany({
          where: { workspaceId, id: { in: ids } },
          data: { bodyText: null, instructions: null },
        }));
        await clearAiRunPayloads(tx, workspaceId, {
          runIds: suggested.flatMap((r) => (r.aiRunId ? [r.aiRunId] : [])),
          entityType: 'reply_suggestion',
          entityIds: ids,
        });
      }
    }
    const conversationWhere: Prisma.ConversationWhereInput = {
      workspaceId,
      OR: [
        ...(contactIds.length ? [{ contactId: { in: contactIds } }] : []),
        ...(conversationIds.length ? [{ id: { in: conversationIds } }] : []),
      ],
    };
    const { count: conversations } = conversationWhere.OR!.length
      ? // ownership-exempt: inbox does not exist yet (ADR-0059)
        await tx.conversation.updateMany({
          where: conversationWhere,
          data: { contactId: null, subject: null },
        })
      : { count: 0 };

    const eventOr: Prisma.MessageEventWhereInput[] = [
      ...(contactIds.length ? [{ contactId: { in: contactIds } }] : []),
      ...(recipientIds.length ? [{ recipientId: { in: recipientIds } }] : []),
      ...(messageIds.length ? [{ messageId: { in: messageIds } }] : []),
    ];
    let events = 0;
    if (eventOr.length) {
      // Reports still tell hard from soft bounces afterwards (ADR-0068); nothing else is kept.
      const kept = await tx.messageEvent.findMany({
        where: { workspaceId, OR: eventOr, type: 'BOUNCED' },
        select: { id: true, metadata: true },
      });
      // ownership-exempt: history redaction (ADR-0059)
      ({ count: events } = await tx.messageEvent.updateMany({
        where: { workspaceId, OR: eventOr },
        data: { contactId: null, recipientId: null, metadata: {} },
      }));
      for (const bounceType of ['HARD', 'SOFT']) {
        const ids = kept.filter((e) => bounceTypeOf(e.metadata) === bounceType).map((e) => e.id);
        if (ids.length === 0) continue;
        // ownership-exempt: as above
        await tx.messageEvent.updateMany({
          where: { workspaceId, id: { in: ids } },
          data: { metadata: { bounceType } },
        });
      }
    }

    const meetingOr: Prisma.MeetingWhereInput[] = [
      ...(contactIds.length ? [{ contactId: { in: contactIds } }] : []),
      ...(leadIds.length ? [{ leadId: { in: leadIds } }] : []),
    ];
    const { count: meetings } = meetingOr.length
      ? // ownership-exempt: ADR-0059 history redaction
        await tx.meeting.updateMany({
          where: { workspaceId, OR: meetingOr },
          data: { contactId: null, leadId: null, notes: null, meetingUrl: null },
        })
      : { count: 0 };

    return {
      messagesRedacted: redactedMessages,
      conversationsRedacted: conversations,
      messageEventsRedacted: events,
      meetingsRedacted: meetings,
      replyClassificationsRedacted: classifications,
      inboxRepliesRedacted: replies,
      replySuggestionsRedacted: suggestions,
    };
  }
}
