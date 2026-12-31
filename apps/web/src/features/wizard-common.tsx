'use client';

// Campaign wizard (PRD CAM-01, CAM-02, CAM-03, CAM-06, CAM-07; ADR-0057). New campaigns start
// on Basics; once created, every step autosaves (800 ms debounce, If-Match on the campaign's row
// version). A concurrent change shows a reload prompt instead of overwriting. Review hosts the
// launch panel (drafts, launch checks, Launch or Submit for approval: P3.3, ADR-0058).
import {
  type CampaignSetup,
  CampaignSetupSchema,
  type UpdateCampaignRequest,
} from '@lga/contracts';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';

/** Debounce for autosave (CAM-01 AC2). */
export const AUTOSAVE_MS = 800;

export const DAYS = [
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
  { value: 7, label: 'Sun' },
];

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function isStale(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'PRECONDITION_FAILED';
}

// ------------------------------------------------------------------ autosave

export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

/**
 * Queues PATCH fields and saves them after a pause (AUTOSAVE_MS). Saves run one at a time with
 * the latest row version as If-Match; a 412 marks the editor stale.
 */
export function useCampaignAutosave(initial: CampaignSetup) {
  const { base } = useWorkspace();
  const [setup, setSetup] = useState(initial);
  const [state, setState] = useState<SaveState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [dirty, setDirty] = useState(false);
  const version = useRef(initial.rowVersion);
  const pending = useRef<UpdateCampaignRequest>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const running = useRef<Promise<void> | null>(null);
  const url = `${base}/campaigns/${initial.id}`;

  const replace = useCallback((next: CampaignSetup) => {
    version.current = next.rowVersion;
    setSetup(next);
  }, []);

  const flush = useCallback(async (): Promise<void> => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    while (running.current) await running.current.catch(() => undefined);
    const patch = pending.current;
    if (Object.keys(patch).length === 0) {
      setDirty(false);
      return;
    }
    pending.current = {};
    setState('saving');
    const run = (async () => {
      try {
        const next = await api(url, CampaignSetupSchema, {
          method: 'PATCH',
          body: patch,
          headers: { 'if-match': `W/"${version.current}"` },
        });
        replace(next);
        setError(null);
        setState('saved');
      } catch (e) {
        if (isStale(e)) setStale(true);
        setError(errorMessage(e));
        setState('error');
        throw e;
      } finally {
        running.current = null;
        setDirty(Object.keys(pending.current).length > 0);
      }
    })();
    running.current = run;
    await run;
  }, [replace, url]);

  const queue = useCallback(
    (patch: UpdateCampaignRequest, delay = AUTOSAVE_MS) => {
      pending.current = { ...pending.current, ...patch };
      setDirty(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush().catch(() => undefined), delay);
    },
    [flush],
  );

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  return {
    setup,
    replace,
    queue,
    flush,
    state,
    error,
    stale,
    markStale: () => setStale(true),
    dirty,
    version,
  };
}
export type Autosave = ReturnType<typeof useCampaignAutosave>;

export function StepCard({
  title,
  description,
  children,
  actions,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle className="text-base">
            <h2>{title}</h2>
          </CardTitle>
          {description && <CardDescription>{description}</CardDescription>}
        </div>
        {actions}
      </CardHeader>
      <CardContent className="space-y-4">{children}</CardContent>
    </Card>
  );
}
