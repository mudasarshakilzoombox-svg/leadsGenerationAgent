import { z } from 'zod';

/**
 * A booking link (PRD MTG-01, ADR-0066): inserted into replies as text, never fetched by us. https
 * only, a real host name, no user info.
 */
export const BookingUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (v) => {
      try {
        const url = new URL(v);
        return (
          url.protocol === 'https:' &&
          !url.username &&
          !url.password &&
          /^(?=.{4,253}$)[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(url.hostname) &&
          !/[\s<>"']/.test(v)
        );
      } catch {
        return false;
      }
    },
    { message: 'Use a full https:// link, for example https://cal.com/your-name.' },
  );

/** PRD MTG-01: a member's own link wins over the workspace's. */
export const BookingLinksSchema = z.object({
  personal: z.string().nullable(),
  workspace: z.string().nullable(),
});
export type BookingLinks = z.infer<typeof BookingLinksSchema>;
export const SetBookingLinkRequestSchema = z.strictObject({ url: BookingUrlSchema.nullable() });
export type SetBookingLinkRequest = z.infer<typeof SetBookingLinkRequestSchema>;
