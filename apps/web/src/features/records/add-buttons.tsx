'use client';

// The buttons that open the "add" dialogs of the record screens; each dialog loads when used.
import { Button } from '@lga/ui/components/button';
import { Plus } from 'lucide-react';
import { type ComponentType, useState } from 'react';
import { lazyDialog } from '@/components/lazy-dialog';
import { useCan } from '@/lib/workspace-context';

interface AddDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const AddContactDialog = lazyDialog(() => import('./add-contact').then((m) => m.AddContactDialog));
const AddCompanyDialog = lazyDialog(() => import('./add-company').then((m) => m.AddCompanyDialog));
const LeadListDialog = lazyDialog<AddDialogProps>(() =>
  import('./list-dialog').then((m) => m.LeadListDialog),
);

function AddButton({
  label,
  dialog: Dialog,
  variant = 'default',
}: {
  label: string;
  dialog: ComponentType<AddDialogProps>;
  variant?: 'default' | 'outline';
}) {
  const canEdit = useCan('contacts.edit');
  const [open, setOpen] = useState(false);
  if (!canEdit) return null;
  return (
    <>
      <Button variant={variant} className="min-h-11 sm:min-h-9" onClick={() => setOpen(true)}>
        <Plus aria-hidden /> {label}
      </Button>
      <Dialog open={open} onOpenChange={setOpen} />
    </>
  );
}

export const AddContactButton = () => <AddButton label="Add contact" dialog={AddContactDialog} />;
export const AddCompanyButton = () => <AddButton label="Add company" dialog={AddCompanyDialog} />;
export const NewListButton = ({ variant }: { variant?: 'default' | 'outline' }) => (
  <AddButton label="New list" dialog={LeadListDialog} {...(variant ? { variant } : {})} />
);
