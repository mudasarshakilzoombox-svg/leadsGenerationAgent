'use client';

import { CampaignSetupSchema, type CreateCampaignRequest } from '@lga/contracts';
import { Card, CardContent } from '@lga/ui/components/card';
import { useMutation } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { PageHeader } from '@/components/data';
import { SubmitButton } from '@/components/forms';
import { PermissionPanel } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { WizardStepper } from './wizard-stepper';
import { useActiveIcps, DesktopHint, BasicsFields } from './campaign-basics';

// ------------------------------------------------------------------ new campaign

/** `campaigns/new`: Basics only; the first save creates the Draft and opens the editor. */
export function NewCampaignView({ embedded = false }: { embedded?: boolean } = {}) {
  const { base, href, project } = useWorkspace();
  const router = useRouter();
  const canEdit = useCan('campaigns.edit');
  const { icps } = useActiveIcps();
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<{ id: string; profileId: string } | null>(null);
  const [offeringId, setOfferingId] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string>();
  const [key] = useState(idempotencyKey);
  // Default to the first active ICP of the selected project (ADR-0036).
  const fallback = icps.find((i) => i.profileId === project?.id) ?? icps[0];
  const icp = picked ?? (fallback ? { id: fallback.id, profileId: fallback.profileId } : null);

  const create = useMutation({
    mutationFn: (body: CreateCampaignRequest) =>
      api(`${base}/campaigns`, CampaignSetupSchema, {
        method: 'POST',
        body,
        headers: { 'idempotency-key': key },
      }),
    onSuccess: (setup) => {
      toast.success('Draft campaign created.');
      router.push(href(`campaigns/${setup.id}/edit?step=leads`));
    },
    onError: (e) => {
      const field = e instanceof ApiError ? e.fieldErrors.find((f) => f.pointer === '/name') : null;
      if (field) setNameError(field.message);
      else toast.error(errorMessage(e));
    },
  });

  if (!canEdit) {
    return (
      <div className="space-y-6">
        {!embedded && (
          <PageHeader title="New campaign" back={{ href: href('campaigns'), label: 'Campaigns' }} />
        )}
        <PermissionPanel what="creating campaigns" />
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      {!embedded && (
        <PageHeader
          title="New campaign"
          description="Pick who to target. Leads, senders, schedule and the sequence come next."
          back={{ href: href('campaigns'), label: 'Campaigns' }}
        />
      )}
      <DesktopHint />
      <WizardStepper current={0} />
      <Card>
        <CardContent className="pt-6">
          <form
            method="post"
            noValidate
            className="space-y-6"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = name.trim();
              if (!trimmed) return setNameError('Give the campaign a name.');
              if (!icp) return;
              setNameError(undefined);
              create.mutate({
                name: trimmed,
                businessProfileId: icp.profileId,
                icpId: icp.id,
                ...(offeringId ? { offeringId } : {}),
              });
            }}
          >
            <BasicsFields
              name={name}
              onName={(v) => {
                setName(v);
                if (v.trim()) setNameError(undefined);
              }}
              nameError={nameError}
              icpId={icp?.id ?? ''}
              onIcp={(next) => {
                if (next.profileId !== icp?.profileId) setOfferingId(null);
                setPicked(next);
              }}
              offeringId={offeringId}
              onOffering={setOfferingId}
              basicsEditable
              disabled={create.isPending}
            />
            <div className="flex justify-end">
              <SubmitButton pending={create.isPending} pendingLabel="Creating…" disabled={!icp}>
                Create draft
              </SubmitButton>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
