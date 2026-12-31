// Pieces shared by the read-only views. Internal: not exported from the package.
import { z } from 'zod';

export const id = z.uuid();
export const iso = z.iso.datetime();
export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

// ------------------------------------------------------------------------------ records

export const CompanyRefSchema = z.object({ id, name: z.string(), domain: z.string() });
export const ContactRefSchema = z.object({
  id,
  fullName: z.string().nullable(),
  email: z.string().nullable(),
});

/**
 * A multi-value filter as flat query params (`?country=DE&country=FR` or `?country=DE,FR`;
 * ADR-0049). Values are allowlisted by the item schema.
 */
export const multi = <T extends z.ZodType>(item: T) =>
  z.preprocess((v: unknown) => {
    if (v === undefined || v === '') return undefined;
    // Non-string values are passed through so the item schema rejects them.
    const raw: unknown[] = Array.isArray(v)
      ? (v as unknown[])
      : typeof v === 'string'
        ? v.split(',')
        : [v];
    const list = raw.map((x) => (typeof x === 'string' ? x.trim() : x)).filter((x) => x !== '');
    return list.length ? [...new Set(list)] : undefined;
  }, z.array(item).max(50).optional());
export const dateBound = z.iso.date().optional();
/** `?deleted=true`: the "Recently deleted" view. */
export const deletedFlag = z
  .enum(['true', 'false'])
  .optional()
  .transform((v) => v === 'true');
