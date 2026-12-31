import { z } from 'zod';
import { TimezoneSchema } from './timezone.js';
import { MeetingItemSchema } from './meeting-item.js';
import { BookingUrlSchema } from './booking-url.js';

// Meetings logged by hand (PRD MTG-02, ADR-0067).

export const MEETING_MAX_MINUTES = 480;
export const MEETING_NOTES_MAX = 2000;
/** Statuses of a meeting that is still on. */
export const ACTIVE_MEETING_STATUSES = ['PROPOSED', 'BOOKED', 'RESCHEDULED'] as const;

const uuid = z.uuid();
/** A wall-clock moment in the chosen time zone: the server turns it into an instant. */
const when = {
  date: z.iso.date('Choose a date.'),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Choose a time.'),
  timezone: TimezoneSchema,
  durationMinutes: z.number().int().min(5).max(MEETING_MAX_MINUTES),
};
const details = {
  hostUserId: uuid.nullable(),
  meetingUrl: BookingUrlSchema.nullable(),
  notes: z.string().trim().max(MEETING_NOTES_MAX).nullable(),
};

export const CreateMeetingRequestSchema = z
  .strictObject({
    /** One of the two: the thread the meeting came from, or the person. */
    conversationId: uuid.optional(),
    contactId: uuid.optional(),
    /** The lead that becomes "Meeting booked"; the best match when left out. */
    leadId: uuid.nullable().optional(),
    ...when,
    durationMinutes: when.durationMinutes.default(30),
    hostUserId: details.hostUserId.optional(),
    meetingUrl: details.meetingUrl.optional(),
    notes: details.notes.optional(),
  })
  .refine((v) => Boolean(v.conversationId) !== Boolean(v.contactId), {
    message: 'Choose a contact or a conversation.',
    path: ['contactId'],
  });
export type CreateMeetingRequest = z.infer<typeof CreateMeetingRequestSchema>;
export type CreateMeetingInput = z.input<typeof CreateMeetingRequestSchema>;

export const UpdateMeetingRequestSchema = z
  .strictObject({
    date: when.date.optional(),
    time: when.time.optional(),
    timezone: when.timezone.optional(),
    durationMinutes: when.durationMinutes.optional(),
    hostUserId: details.hostUserId.optional(),
    meetingUrl: details.meetingUrl.optional(),
    notes: details.notes.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to change.');
export type UpdateMeetingRequest = z.infer<typeof UpdateMeetingRequestSchema>;

/** What the "Log meeting" dialog needs for one person (never a form value). */
export const MeetingFormQuerySchema = z
  .object({ conversationId: uuid.optional(), contactId: uuid.optional() })
  .refine((v) => Boolean(v.conversationId) !== Boolean(v.contactId), 'Choose one.');
export type MeetingFormQuery = z.infer<typeof MeetingFormQuerySchema>;

export const MeetingFormSchema = z.object({
  contact: z.object({ id: uuid, fullName: z.string().nullable(), email: z.string().nullable() }),
  leads: z.array(z.object({ id: uuid, icpName: z.string(), stage: z.string() })),
  defaultLeadId: uuid.nullable(),
  /** Campaigns that still email this person and will stop. */
  sequences: z.array(z.object({ campaignId: uuid, name: z.string() })),
  hosts: z.array(z.object({ userId: uuid, name: z.string() })),
  timezone: z.string(),
  /** Meetings with this person that are still on. */
  meetings: z.array(MeetingItemSchema),
});
export type MeetingForm = z.infer<typeof MeetingFormSchema>;
