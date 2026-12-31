'use client';

import { Button } from '@lga/ui/components/button';
import { Download, Loader2 } from 'lucide-react';
import { useCsvExport } from '@/lib/use-csv-export';
import { useCan } from '@/lib/workspace-context';

// ------------------------------------------------------------------ export

/**
 * Contacts CSV (Owner/Admin, ADR-0049): asks for the password when the session has not been
 * re-authenticated recently, then downloads the file the API streams. Members do not see it.
 */
export function ExportContactsButton({
  filters,
}: {
  filters: Record<string, string[] | string | undefined>;
}) {
  const canExport = useCan('contacts.export');
  const { run, pending, dialog } = useCsvExport();
  if (!canExport) return null;
  const body = Object.fromEntries(
    Object.entries(filters).filter(
      ([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0),
    ),
  );
  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 sm:min-h-9"
        disabled={pending}
        onClick={() => void run({ path: 'contacts/export', body, noun: 'contact' })}
      >
        {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Download aria-hidden />}
        {pending ? 'Exporting…' : 'Export CSV'}
      </Button>
      {dialog}
    </>
  );
}
