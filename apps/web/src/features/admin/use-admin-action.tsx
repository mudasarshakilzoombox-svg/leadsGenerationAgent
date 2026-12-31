'use client';

// Building blocks of the Super Admin console (ADR-0071). Every change goes through ActionDialog:
// a reason, a recent confirmation (a code from the app) and a plain result.
import { StepLoading } from '@/components/lazy-dialog';
import dynamic from 'next/dynamic';
import { Button } from '@lga/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';
import { ApiError } from '@/lib/api/errors';
import { MFA_KEY, reasonOf } from './admin-data';

const CodeForm = dynamic(() => import('./code-form').then((m) => m.CodeForm), {
  loading: StepLoading,
});

/**
 * Runs a change. When the API wants a recent confirmation it asks for a code and runs it again;
 * when the 12 hours are over the console locks itself (the gate asks for a code).
 */
export function useAdminAction() {
  const queryClient = useQueryClient();
  const [retry, setRetry] = useState<(() => void) | null>(null);
  const run = async (work: () => Promise<void>, onError?: (message: string) => void) => {
    try {
      await work();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'REAUTH_REQUIRED')
        return setRetry(() => () => void run(work, onError));
      if (error instanceof ApiError && error.code === 'MFA_REQUIRED')
        return void queryClient.invalidateQueries({ queryKey: MFA_KEY });
      (onError ?? toast.error)(reasonOf(error));
    }
  };
  const dialog = (
    <Dialog open={retry !== null} onOpenChange={(open) => !open && setRetry(null)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Confirm it&apos;s you</DialogTitle>
          <DialogDescription>
            Changes need a code entered recently. Your change runs right after.
          </DialogDescription>
        </DialogHeader>
        <CodeForm
          submitLabel="Confirm"
          onDone={() => {
            const again = retry;
            setRetry(null);
            again?.();
          }}
          extra={
            <Button type="button" variant="outline" onClick={() => setRetry(null)}>
              Cancel
            </Button>
          }
        />
      </DialogContent>
    </Dialog>
  );
  return { run, dialog };
}
