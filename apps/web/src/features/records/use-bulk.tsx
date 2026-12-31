'use client';

import {
  BULK_SKIP_REASONS,
  type BulkAction,
  type BulkResult,
  BulkResultSchema,
} from '@lga/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, idempotencyKey } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';
import { plural } from './selection';

/** What takes a bulk action back (PRD §9.1). */
const UNDO: Partial<Record<BulkAction, BulkAction>> = { exclude: 'include', delete: 'restore' };

/** PRD §9.2: "124 contacts deleted. 3 skipped: …". */
export function bulkToast(result: BulkResult, noun: string, undo?: () => void) {
  const options = undo && result.updated > 0 ? { action: { label: 'Undo', onClick: undo } } : {};
  const done: Record<BulkAction, string> = {
    exclude: 'excluded',
    include: 'included again',
    delete: 'deleted. You can restore them for 30 days',
    restore: 'restored',
  };
  const left = result.contactsNotRestored;
  const message =
    `${plural(result.updated, noun)} ${done[result.action]}.` +
    (left > 0
      ? ` ${plural(left, 'contact')} did not fit in your plan and ${left === 1 ? 'stays' : 'stay'} deleted.`
      : '');
  if (result.skipped.length === 0) {
    if (left > 0) toast.warning(message, options);
    else toast.success(message, options);
    return;
  }
  const reasons = [...new Set(result.skipped.map((s) => BULK_SKIP_REASONS[s.reason]))];
  toast.warning(
    `${message} ${plural(result.skipped.length, 'skipped', 'skipped')}: ${reasons.join(', ')}.`,
    options,
  );
}

/** Bulk exclude / include / delete / restore through `/contacts/bulk` or `/companies/bulk`. */
export function useBulk(resource: 'contacts' | 'companies', onDone: () => void) {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  const bulk = useMutation({
    mutationFn: (input: { action: BulkAction; ids: string[]; reason?: string }) =>
      api(`${base}/${resource}/bulk`, BulkResultSchema, {
        method: 'POST',
        body: input,
        headers: { 'idempotency-key': idempotencyKey() },
      }),
    onSuccess: (result, input) => {
      const back = UNDO[input.action];
      const skipped = new Set(result.skipped.map((s) => s.id));
      bulkToast(
        result,
        resource === 'contacts' ? 'contact' : 'company',
        back &&
          (() => bulk.mutate({ action: back, ids: input.ids.filter((id) => !skipped.has(id)) })),
      );
      void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
      onDone();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  return bulk;
}
