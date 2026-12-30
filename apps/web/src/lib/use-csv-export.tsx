'use client';

import { type ReactNode, useState } from 'react';
import { toast } from 'sonner';
import { ReauthDialog } from '@/components/reauth-dialog';
import { ApiError, errorMessage } from './api/errors';
import { useWorkspace } from './workspace-context';

export interface CsvExport {
  /** Below the workspace, e.g. `exports/leads`. */
  path: string;
  body: Record<string, unknown>;
  /** What one row is, for the message: "Exported 12 leads." */
  noun: string;
}

/**
 * Downloads a CSV the API streams (ADR-0049, ADR-0068). When the session has not been
 * re-authenticated recently it asks for the password first and then goes on: render `dialog`.
 */
export function useCsvExport(): {
  run: (file: CsvExport) => Promise<void>;
  pending: boolean;
  dialog: ReactNode;
} {
  const { base } = useWorkspace();
  const [waiting, setWaiting] = useState<CsvExport | null>(null);
  const [pending, setPending] = useState(false);

  const run = async (file: CsvExport) => {
    setPending(true);
    try {
      const res = await fetch(`/api/v1${base}/${file.path}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'lga-web' },
        body: JSON.stringify(file.body),
      });
      if (!res.ok) {
        const error = await ApiError.fromResponse(res);
        if (error.code === 'REAUTH_REQUIRED') {
          setWaiting(file);
          return;
        }
        throw error;
      }
      const count = Number(res.headers.get('x-export-count') ?? '0');
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1];
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = name ?? 'export.csv';
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast.success(
        `Exported ${count.toLocaleString('en-US')} ${file.noun}${count === 1 ? '' : 's'}.`,
      );
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  };

  return {
    run,
    pending,
    dialog: (
      <ReauthDialog
        open={waiting !== null}
        onOpenChange={(open) => !open && setWaiting(null)}
        onDone={() => {
          const file = waiting;
          setWaiting(null);
          if (file) void run(file);
        }}
      />
    ),
  };
}
