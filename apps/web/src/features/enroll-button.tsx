'use client';

import { type EnrollmentSource } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Send } from 'lucide-react';
import { type ComponentProps, useState } from 'react';
import { useCan } from '@/lib/workspace-context';
import { lazyDialog } from '@/components/lazy-dialog';

const AddToCampaignDialog = lazyDialog(() =>
  import('./add-to-campaign').then((m) => m.AddToCampaignDialog),
);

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
