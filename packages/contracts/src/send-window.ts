import { z } from 'zod';

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/** ISO weekdays (1 = Monday … 7 = Sunday) and local start/end times, like campaign send windows. */
export const SendWindowSchema = z
  .strictObject({
    days: z
      .array(z.number().int().min(1).max(7))
      .min(1, 'Pick at least one day.')
      .max(7)
      .refine((d) => new Set(d).size === d.length, 'Each day once.')
      .transform((d) => [...d].sort((a, b) => a - b)),
    start: z.string().regex(CLOCK, 'Use HH:MM.'),
    end: z.string().regex(CLOCK, 'Use HH:MM.'),
  })
  .refine((w) => w.start < w.end, { message: 'End after start.', path: ['end'] });
export type SendWindow = z.infer<typeof SendWindowSchema>;

/** PRD CAM-06 default: Monday to Friday, 09:00 to 17:00. */
export const DEFAULT_SEND_WINDOW: SendWindow = {
  days: [1, 2, 3, 4, 5],
  start: '09:00',
  end: '17:00',
};
