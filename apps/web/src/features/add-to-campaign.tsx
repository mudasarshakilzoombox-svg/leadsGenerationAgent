'use client';

// "Enroll in campaign" from records (PRD CAM-02, ADR-0057): pick a campaign that still takes
// leads, see the counts by skip reason, then confirm. The same rules run as in the wizard.
import {
  CampaignItemSchema,
  ENROLLABLE_CAMPAIGN_STATUSES,
  type EnrollmentSource,
  EnrollmentPreviewSchema,
  EnrollmentResultSchema,
  Page,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Send } from 'lucide-react';
import Link from 'next/link';
import { type ComponentProps, useState } from 'react';
import { toast } from 'sonner';
import { Field, FormMessage } from '@/components/forms';
import { ErrorPanel } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { humanize } from '@/lib/format';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { EnrollmentPreviewPanel } from './campaign-wizard';

const enrollable = new Set<string>(ENROLLABLE_CAMPAIGN_STATUSES);

export function AddToCampaignDialog({
  open,
  onOpenChange,
  source,
  what,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source: EnrollmentSource;
  /** "3 contacts", "this list", … */
  what: string;
  onDone?: () => void;
}) {
  const { base, href, membership } = useWorkspace();
  const qc = useQueryClient();
  const [picked, setPicked] = useState('');
  const [key, setKey] = useState(idempotencyKey);
  const campaigns = useQuery({
    queryKey: ['ws', membership.workspace.id, 'campaigns', 'enrollable'],
    queryFn: () => api(`${base}/campaigns?limit=100`, Page(CampaignItemSchema)),
    enabled: open,
    select: (page) => page.data.filter((c) => enrollable.has(c.status)),
  });
  const items = campaigns.data ?? [];
  // One campaign to choose from: preselect it.
  const campaignId = picked || (items.length === 1 ? items[0]!.id : '');
  const preview = useQuery({
    queryKey: ['ws', membership.workspace.id, 'enroll-preview', campaignId, source],
    queryFn: () =>
      api(`${base}/campaigns/${campaignId}/enrollments/preview`, EnrollmentPreviewSchema, {
        method: 'POST',
        body: { source },
      }),
    enabled: open && Boolean(campaignId),
    staleTime: 0,
    gcTime: 0,
  });
  const enroll = useMutation({
    mutationFn: () =>
      api(`${base}/campaigns/${campaignId}/enrollments`, EnrollmentResultSchema, {
        method: 'POST',
        body: { source },
        headers: { 'idempotency-key': key },
      }),
    onSuccess: (r) => {
      const name = campaigns.data?.find((c) => c.id === campaignId)?.name ?? 'the campaign';
      toast.success(`${r.enrolled} enrolled in ${name}.`);
      void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
      onOpenChange(false);
      setPicked('');
      setKey(idempotencyKey());
      onDone?.();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Enroll {what} in a campaign</DialogTitle>
          <DialogDescription>
            Leads that can&apos;t be emailed are skipped and counted, never enrolled.
          </DialogDescription>
        </DialogHeader>
        {campaigns.isPending ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Loading campaigns…
          </p>
        ) : campaigns.isError ? (
          <ErrorPanel onRetry={() => void campaigns.refetch()} />
        ) : items.length === 0 ? (
          <FormMessage>
            No campaign takes new leads right now.{' '}
            <Link className="underline" href={href('campaigns/new')}>
              Create a campaign
            </Link>
          </FormMessage>
        ) : (
          <div className="space-y-4">
            <Field label="Campaign">
              {(p) => (
                <Select value={campaignId} onValueChange={setPicked}>
                  <SelectTrigger id={p.id} className="min-h-11 w-full sm:min-h-9">
                    <SelectValue placeholder="Choose a campaign" />
                  </SelectTrigger>
                  <SelectContent>
                    {items.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name} · {humanize(c.status)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            {campaignId &&
              (preview.isPending ? (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" aria-hidden /> Checking leads…
                </p>
              ) : preview.isError ? (
                <FormMessage tone="error">{errorMessage(preview.error)}</FormMessage>
              ) : (
                <EnrollmentPreviewPanel preview={preview.data} />
              ))}
          </div>
        )}
        <DialogFooter>
          <Button
            variant="outline"
            className="min-h-11 sm:min-h-9"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            className="min-h-11 sm:min-h-9"
            disabled={!preview.data || preview.data.eligible === 0 || enroll.isPending}
            onClick={() => enroll.mutate()}
          >
            {enroll.isPending && <Loader2 className="animate-spin" aria-hidden />}
            {preview.data ? `Enroll ${preview.data.eligible}` : 'Enroll'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A button that opens the dialog; hidden without `campaigns.edit`. */
export function EnrollButton({
  source,
  what,
  label = 'Enroll in campaign',
  onDone,
  ...button
}: {
  source: EnrollmentSource;
  what: string;
  label?: string;
  onDone?: () => void;
} & Omit<ComponentProps<typeof Button>, 'onClick'>) {
  const canEdit = useCan('campaigns.edit');
  const [open, setOpen] = useState(false);
  if (!canEdit) return null;
  return (
    <>
      <Button {...button} onClick={() => setOpen(true)}>
        <Send aria-hidden /> {label}
      </Button>
      {open && (
        <AddToCampaignDialog
          open={open}
          onOpenChange={setOpen}
          source={source}
          what={what}
          {...(onDone ? { onDone } : {})}
        />
      )}
    </>
  );
}
