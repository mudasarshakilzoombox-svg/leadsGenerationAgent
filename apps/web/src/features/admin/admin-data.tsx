'use client';

// Building blocks of the Super Admin console (ADR-0071). Every change goes through ActionDialog:
// a reason, a recent confirmation (a code from the app) and a plain result.
import { useInfiniteQuery } from '@tanstack/react-query';
import type { z } from 'zod';
import { api, toQuery } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';

export const MFA_KEY = ['admin', 'mfa'] as const;

/** The API's words for one field when it has them, the general message otherwise. */
export const reasonOf = (error: unknown): string =>
  (error instanceof ApiError && error.fieldErrors[0]?.message) || errorMessage(error);

/** The last moment of a day picked in a date field. */
export const endOfDay = (day: string): string => `${day}T23:59:59.000Z`;
export const tomorrow = (): string => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

export const STANDING_TEXT = {
  GOOD: 'Everything works.',
  WARNING: 'Sending goes on. The workspace sees a notice.',
  RESTRICTED: 'No launch or resume, and mailboxes send at most half their daily limit.',
  SUSPENDED: 'Campaigns pause and credit actions stop. Replies and unsubscribes keep working.',
} as const;
export type Standing = keyof typeof STANDING_TEXT;

type Params = Record<string, string | undefined>;

export function useAdminList<
  S extends z.ZodType<{ data: { id: string }[]; nextCursor: string | null }>,
>(resource: string, schema: S, params: Params) {
  const query = useInfiniteQuery({
    queryKey: ['admin', resource, params],
    queryFn: ({ pageParam }) =>
      api(`/admin/${resource}${toQuery({ ...params, cursor: pageParam })}`, schema),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = (query.data?.pages.flatMap((p) => p.data) ?? []) as z.output<S>['data'];
  return { ...query, rows };
}
