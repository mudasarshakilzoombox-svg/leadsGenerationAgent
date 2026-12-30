import 'server-only';
import { RangeKeySchema } from '@lga/contracts';
import type { z } from 'zod';
import { loadDetail } from './load-detail';

/** Analytics pages: one report for `?range=`; an unknown range means 30 days. */
export async function loadReport<P extends { workspaceSlug: string }, S extends z.ZodType>(
  props: { params: Promise<P>; searchParams: Promise<{ range?: string }> },
  path: (p: P) => string,
  schema: S,
): Promise<z.output<S>> {
  const range = RangeKeySchema.catch('30d').parse((await props.searchParams).range);
  return loadDetail(props.params, (p) => `${path(p)}?range=${range}`, schema);
}
