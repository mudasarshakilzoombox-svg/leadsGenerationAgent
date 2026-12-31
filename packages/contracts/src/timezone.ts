import { z } from 'zod';

// ------------------------------------------------------------------ profile (AUTH-06)

/** Valid IANA time zone (as the runtime knows it). */
export const TimezoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (tz) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    },
    { error: 'Choose a valid time zone.' },
  );
