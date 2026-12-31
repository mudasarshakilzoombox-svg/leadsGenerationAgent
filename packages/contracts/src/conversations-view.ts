// Read-only dashboard contracts (ADR-0035). The API returns these and the web parses them.
import { z } from 'zod';
import {
  PendingReplySchema,
  ReplyBlockReasonSchema,
  ReplyCategorySchema,
  ReplyClassificationViewSchema,
  ReplyFailureCodeSchema,
} from './inbox.js';
import { ListQuerySchema } from './paging.js';
import { id, iso, ContactRefSchema } from './fields.js';

export const CONVERSATION_FILTERS = [
  /** What the inbox opens with (INB-01 AC2): an answer or a check is waiting for a person. */
  'needs_attention',
  'all',
  'needs_reply',
  'needs_review',
  'interested',
  'unread',
  /** Mail that matches no lead (INB-01 AC3). */
  'other',
  'snoozed',
  'done',
] as const;
export type ConversationFilter = (typeof CONVERSATION_FILTERS)[number];
export const ConversationQuerySchema = ListQuerySchema.extend({
  filter: z.enum(CONVERSATION_FILTERS).default('all'),
  category: ReplyCategorySchema.optional(),
  mailbox: id.optional(),
  campaign: id.optional(),
  /** A business profile. */
  project: id.optional(),
  /** `me`, `none` or a member's user id. */
  assignee: z.union([z.enum(['me', 'none']), id]).optional(),
});
export type ConversationQuery = z.infer<typeof ConversationQuerySchema>;
export const ConversationItemSchema = z.object({
  id,
  subject: z.string().nullable(),
  status: z.string(),
  isUnread: z.boolean(),
  lastMessageAt: iso,
  snippet: z.string().nullable(),
  category: z.string().nullable(),
  /** An open task asks a person to check the category (INB-02 AC1). */
  needsReview: z.boolean(),
  /** The open "answer this reply" task, if any (INB-03). */
  respondTaskId: id.nullable(),
  assignee: z.object({ userId: id, name: z.string() }).nullable(),
  /** In the future: hidden from the inbox until then. */
  snoozedUntil: iso.nullable(),
  contact: ContactRefSchema.nullable(),
  mailbox: z.object({ id, emailAddress: z.string() }),
});
export type ConversationItem = z.infer<typeof ConversationItemSchema>;
export const ConversationDetailSchema = ConversationItemSchema.extend({
  messages: z.array(
    z.object({
      id,
      direction: z.enum(['OUTBOUND', 'INBOUND']),
      /** Null once the message was redacted by an erasure (CMP-04). */
      fromEmail: z.string().nullable(),
      toEmails: z.array(z.string()),
      subject: z.string().nullable(),
      /** Plain text only: rendered escaped, never as HTML. */
      bodyText: z.string().nullable(),
      /** Sanitised by the API; shown only inside the sandboxed frame (01 §10). */
      bodyHtml: z.string().nullable(),
      /** Remote images were left out; ask again with `?images=1` to see them. */
      hasHiddenImages: z.boolean(),
      attachments: z.array(
        z.object({ name: z.string(), contentType: z.string(), size: z.number().int() }),
      ),
      /** Who wrote it in the inbox; null for a campaign email. */
      sentBy: z.string().nullable(),
      /** Our message bounced. */
      failure: ReplyFailureCodeSchema.nullable(),
      at: iso,
      /** What an inbound message means and what was done because of it (INB-02, INB-03). */
      classification: ReplyClassificationViewSchema.nullable(),
    }),
  ),
  /** Replies still being sent, or that did not go out. */
  pendingReplies: z.array(PendingReplySchema),
  /** Who a reply goes to, and which message it answers. */
  replyTo: z.object({ messageId: id, email: z.string() }).nullable(),
  /** Why the composer is closed, or null. */
  replyBlock: ReplyBlockReasonSchema.nullable(),
  /** The page should ask for the one automatic suggestion (INB-05 AC1; 1 credit). */
  autoSuggest: z.boolean(),
  /** The lead and the campaign the thread belongs to. */
  context: z
    .object({
      campaign: z.object({ id, name: z.string(), status: z.string() }).nullable(),
      stepOrder: z.number().int().nullable(),
      recipientStatus: z.string().nullable(),
      title: z.string().nullable(),
      company: z.string().nullable(),
      tier: z.string().nullable(),
      score: z.number().nullable(),
      stage: z.string().nullable(),
    })
    .nullable(),
});
export const ConversationDetailQuerySchema = z.object({ images: z.literal('1').optional() });
export type ConversationDetail = z.infer<typeof ConversationDetailSchema>;
