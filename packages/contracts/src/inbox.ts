import { z } from 'zod';
import { LEAD_STAGES } from './taxonomy.js';
import { BookingUrlSchema } from './workspaces.js';

// Reply classification and its automatic actions (PRD INB-02, INB-03, ADR-0065).

const id = z.uuid();
const iso = z.iso.datetime();

/** PRD INB-02: what a reply means. */
export const REPLY_CATEGORIES = [
  'INTERESTED',
  'MEETING_REQUEST',
  'QUESTION',
  'REFERRAL',
  'NOT_NOW',
  'NOT_INTERESTED',
  'WRONG_PERSON',
  'OUT_OF_OFFICE',
  'UNSUBSCRIBE',
  'AUTO_REPLY',
  'BOUNCE',
  'OTHER',
] as const;
export const ReplyCategorySchema = z.enum(REPLY_CATEGORIES);
export type ReplyCategory = z.infer<typeof ReplyCategorySchema>;

export const REPLY_CATEGORY_LABELS: Record<ReplyCategory, string> = {
  INTERESTED: 'Interested',
  MEETING_REQUEST: 'Meeting request',
  QUESTION: 'Question',
  REFERRAL: 'Referral',
  NOT_NOW: 'Not now',
  NOT_INTERESTED: 'Not interested',
  WRONG_PERSON: 'Wrong person',
  OUT_OF_OFFICE: 'Out of office',
  UNSUBSCRIBE: 'Unsubscribe',
  AUTO_REPLY: 'Auto-reply',
  BOUNCE: 'Bounce',
  OTHER: 'Other',
};

/** Categories that count as a positive reply (11-analytics §2). */
export const POSITIVE_REPLY_CATEGORIES = [
  'INTERESTED',
  'MEETING_REQUEST',
] as const satisfies readonly ReplyCategory[];

/** Below this confidence a person checks the category (INB-02 AC1). */
export const REPLY_REVIEW_THRESHOLD = 0.7;

export const TASK_TYPES = ['RESPOND_TO_REPLY', 'REVIEW_CLASSIFICATION'] as const;
export const TaskTypeSchema = z.enum(TASK_TYPES);
export type TaskType = z.infer<typeof TaskTypeSchema>;

const done = {
  at: iso,
  by: z.enum(['SYSTEM', 'USER']),
  /** Set when a category change took the action back. */
  undoneAt: iso.nullable().default(null),
};

/** One thing done because of a reply, stored on its classification (ids, stages and dates only). */
export const ReplyActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('SEQUENCE_STOPPED'), ...done }),
  z.object({ type: z.literal('SEQUENCE_PAUSED'), until: iso, ...done }),
  z.object({ type: z.literal('SUPPRESSED'), ...done }),
  z.object({ type: z.literal('BOUNCE_RECORDED'), ...done }),
  z.object({
    type: z.literal('LEAD_STAGE'),
    to: z.enum(LEAD_STAGES),
    leads: z.array(z.object({ id, from: z.enum(LEAD_STAGES) })),
    ...done,
  }),
  z.object({ type: z.literal('TASK_CREATED'), task: TaskTypeSchema, ...done }),
]);
export type ReplyAction = z.infer<typeof ReplyActionSchema>;

export const ReplyExtractedSchema = z.object({
  referral: z
    .object({ name: z.string().nullable(), email: z.string().nullable() })
    .nullable()
    .default(null),
  questions: z.array(z.string()).default([]),
});
export type ReplyExtracted = z.infer<typeof ReplyExtractedSchema>;

export const ReplyClassificationViewSchema = z.object({
  /** The category in force: a person's choice, else the classifier's. */
  category: ReplyCategorySchema,
  /** What the classifier said, when a person changed it. */
  originalCategory: ReplyCategorySchema.nullable(),
  confidence: z.number(),
  /** AI = the model; RULE = decided by our own rules without AI. */
  source: z.enum(['AI', 'RULE']),
  sentiment: z.string().nullable(),
  summary: z.string().nullable(),
  extracted: ReplyExtractedSchema,
  injectionSuspected: z.boolean(),
  /** An open task asks a person to check this category (INB-02 AC1). */
  needsReview: z.boolean(),
  overriddenAt: iso.nullable(),
  actions: z.array(ReplyActionSchema),
});
export type ReplyClassificationView = z.infer<typeof ReplyClassificationViewSchema>;

export const OverrideClassificationRequestSchema = z.strictObject({
  category: ReplyCategorySchema,
});
export type OverrideClassificationRequest = z.infer<typeof OverrideClassificationRequestSchema>;

export const TaskRefSchema = z.object({ id, type: TaskTypeSchema });
export type TaskRef = z.infer<typeof TaskRefSchema>;

export const UpdateTaskRequestSchema = z.strictObject({ status: z.enum(['DONE', 'DISMISSED']) });
export type UpdateTaskRequest = z.infer<typeof UpdateTaskRequestSchema>;

export const TaskSchema = z.object({
  id,
  type: TaskTypeSchema,
  status: z.enum(['OPEN', 'DONE', 'DISMISSED']),
  conversationId: id,
  completedAt: iso.nullable(),
});
export type Task = z.infer<typeof TaskSchema>;

// --- The unified inbox: state, replies and suggestions (INB-01, INB-04, INB-05, ADR-0066) --------

/** Categories that get a suggested answer (INB-05 AC1). */
export const SUGGESTED_REPLY_CATEGORIES = [
  'INTERESTED',
  'MEETING_REQUEST',
  'QUESTION',
] as const satisfies readonly ReplyCategory[];

/** Why the composer is closed, checked again when the reply is sent (07 §4.2). */
export const REPLY_BLOCK_REASONS = [
  /** Sending is switched off for the platform, the workspace or the mailbox (SP-02). */
  'SENDING_OFF',
  /** The workspace may not send: trial over, payment overdue or suspended (SP-01). */
  'WORKSPACE_BLOCKED',
  /** The person or their domain is on the suppression list (SP-05). */
  'SUPPRESSED',
  /** The mailbox is disconnected, paused or needs attention (SP-10). */
  'MAILBOX_NOT_CONNECTED',
  /** Nothing to answer: no message from a person in this conversation. */
  'NO_INBOUND',
] as const;
export const ReplyBlockReasonSchema = z.enum(REPLY_BLOCK_REASONS);
export type ReplyBlockReason = z.infer<typeof ReplyBlockReasonSchema>;

/** Why a reply did not reach the person. */
export const REPLY_FAILURE_CODES = [
  ...REPLY_BLOCK_REASONS,
  /** The mail provider limits this mailbox for now. */
  'MAILBOX_LIMIT',
  'SEND_FAILED',
  /** We looked in the mailbox's sent mail and it never left. */
  'NOT_DELIVERED',
  'BOUNCED',
  'SOFT_BOUNCED',
  /** It waited for a day without being sent. */
  'EXPIRED',
] as const;
export const ReplyFailureCodeSchema = z.enum(REPLY_FAILURE_CODES).catch('SEND_FAILED');
export type ReplyFailureCode = (typeof REPLY_FAILURE_CODES)[number];

export const REPLY_MAX_CHARS = 20_000;

/** A reply that is not (yet) a sent message of the thread. */
export const PendingReplySchema = z.object({
  id,
  status: z.enum(['QUEUED', 'SENT', 'FAILED', 'BLOCKED']),
  reasonCode: ReplyFailureCodeSchema.nullable(),
  bodyText: z.string().nullable(),
  authorName: z.string().nullable(),
  createdAt: iso,
});
export type PendingReply = z.infer<typeof PendingReplySchema>;

export const SendReplyRequestSchema = z.strictObject({
  /** The inbound message being answered: its sender receives the reply. */
  messageId: id,
  bodyText: z.string().trim().min(1, 'Write a reply first.').max(REPLY_MAX_CHARS),
});
export type SendReplyRequest = z.infer<typeof SendReplyRequestSchema>;

/** Longest snooze. */
export const SNOOZE_MAX_DAYS = 365;

export const UpdateConversationRequestSchema = z
  .strictObject({
    isUnread: z.boolean().optional(),
    /** `CLOSED` = Done (also closes the "answer this reply" task); `OPEN` = back in the inbox. */
    status: z.enum(['OPEN', 'CLOSED']).optional(),
    /** Hidden from the inbox until then; null = now. */
    snoozedUntil: iso.nullable().optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'Nothing to update.' })
  .refine((b) => !(b.status === 'CLOSED' && b.snoozedUntil), {
    message: 'A conversation is either done or snoozed.',
  });
export type UpdateConversationRequest = z.infer<typeof UpdateConversationRequestSchema>;

export const AssignConversationRequestSchema = z.strictObject({ userId: id.nullable() });
export type AssignConversationRequest = z.infer<typeof AssignConversationRequestSchema>;

export const UnreadCountSchema = z.object({ unread: z.number().int() });
export type UnreadCount = z.infer<typeof UnreadCountSchema>;

export const SUGGESTION_FAILURE_CODES = [
  'NO_CREDITS',
  'AI_UNAVAILABLE',
  /** The AI's text broke a rule twice, or the reply could not be used. */
  'NOT_USABLE',
] as const;
export type SuggestionFailureCode = (typeof SUGGESTION_FAILURE_CODES)[number];

export const ReplySuggestionSchema = z.object({
  id,
  messageId: id,
  version: z.number().int(),
  status: z.enum(['PENDING', 'READY', 'FAILED']),
  bodyText: z.string().nullable(),
  failureCode: z.enum(SUGGESTION_FAILURE_CODES).nullable().catch('NOT_USABLE'),
  createdAt: iso,
});
export type ReplySuggestion = z.infer<typeof ReplySuggestionSchema>;

export const SuggestionStateSchema = z.object({ suggestion: ReplySuggestionSchema.nullable() });
export type SuggestionState = z.infer<typeof SuggestionStateSchema>;

/**
 * `again: false` is the automatic one when the thread is opened: it never makes a second version.
 * `again: true` ("Write another", 1 credit) always does.
 */
export const RequestSuggestionSchema = z
  .strictObject({
    messageId: id,
    again: z.boolean(),
    instruction: z.string().trim().min(1).max(500).optional(),
  })
  .refine((b) => b.again || b.instruction === undefined, {
    message: 'An instruction needs a new version.',
    path: ['instruction'],
  });
export type RequestSuggestion = z.infer<typeof RequestSuggestionSchema>;

/** PRD MTG-01: a member's own link wins over the workspace's. */
export const BookingLinksSchema = z.object({
  personal: z.string().nullable(),
  workspace: z.string().nullable(),
});
export type BookingLinks = z.infer<typeof BookingLinksSchema>;
export const SetBookingLinkRequestSchema = z.strictObject({ url: BookingUrlSchema.nullable() });
export type SetBookingLinkRequest = z.infer<typeof SetBookingLinkRequestSchema>;
