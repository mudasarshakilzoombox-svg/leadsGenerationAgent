import { z } from 'zod';
import { LEAD_STAGES } from './taxonomy.js';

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
