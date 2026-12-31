'use client';

// Shown on every page while a Super Admin looks into a customer's workspace (PRD SA-05, ADR-0071).
import { type ActiveSupport, ActiveSupportSchema, SUPPORT_RULES } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Eye, PencilLine } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { useHydrated } from '@/components/forms';
import { TypedConfirmDialog } from '@/components/typed-confirm-dialog';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { hardNavigate } from '@/lib/navigate';

const clock = (ms: number): string => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export function SupportBar({
  support,
  workspaceName,
}: {
  support: ActiveSupport;
  workspaceName: string;
}) {
  const router = useRouter();
  const hydrated = useHydrated();
  const [now, setNow] = useState(() => Date.now());
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const { expiresAt, writeUntil } = support;
  const back = `/admin/workspaces/${support.workspaceId}`;

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = Date.parse(expiresAt) - now;
  const writeLeft = writeUntil ? Date.parse(writeUntil) - now : 0;
  const over = left <= 0;
  const writing = writeLeft > 0;
  useEffect(() => {
    if (over) hardNavigate(back);
  }, [over, back]);
  // The API refuses changes from this moment; show it.
  useEffect(() => {
    if (writeUntil && !writing) router.refresh();
  }, [writeUntil, writing, router]);

  const act = async (work: () => Promise<void>) => {
    setPending(true);
    try {
      await work();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  };
  const end = () =>
    act(async () => {
      await api('/admin/impersonations/current', null, { method: 'DELETE' });
      hardNavigate(back);
    });
  const write = (typed: string) =>
    act(async () => {
      await api('/admin/impersonations/current/write', z.object({ support: ActiveSupportSchema }), {
        method: 'POST',
        body: { workspaceName: typed },
      });
      setAsking(false);
      router.refresh();
    });

  const Icon = writing ? PencilLine : Eye;
  return (
    <section
      aria-label="Support view"
      className="sticky top-0 z-40 flex flex-wrap items-center gap-x-4 gap-y-2 bg-red-700 px-4 py-2 text-sm text-white sm:px-6"
    >
      <p className="flex min-w-0 flex-1 basis-56 items-center gap-2">
        <Icon className="size-4 shrink-0" aria-hidden />
        <span>
          <span className="font-semibold">
            Support view, {writing ? 'changes on' : 'read-only'}
          </span>
          <span className="tabular">
            , ends in {hydrated ? clock(left) : '…'}
            {writing && hydrated && ` (changes for ${clock(writeLeft)})`}
          </span>
        </span>
      </p>
      <div className="flex gap-2">
        {!writing && (
          <Button
            size="sm"
            variant="outline"
            className="min-h-11 border-white/60 bg-transparent text-white hover:bg-white/15 hover:text-white sm:min-h-8 dark:border-white/60 dark:bg-transparent"
            disabled={pending || !hydrated}
            onClick={() => setAsking(true)}
          >
            Write mode
          </Button>
        )}
        <Button
          size="sm"
          className="min-h-11 bg-white text-red-800 hover:bg-white/90 sm:min-h-8"
          disabled={pending || !hydrated}
          onClick={() => void end()}
        >
          End
        </Button>
      </div>
      <TypedConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Allow changes?"
        consequence={
          <>
            <p>
              For {SUPPORT_RULES.writeMinutes} minutes you can fix settings, businesses, ICPs,
              contacts and draft campaigns. Sending, billing, keys, members and exports stay closed.
            </p>
            <p>The customer sees each change in their audit log, made by Support.</p>
          </>
        }
        confirmText={workspaceName}
        confirmLabel="Allow changes"
        onConfirm={(typed) => void write(typed)}
        pending={pending}
      />
    </section>
  );
}
