'use client';

import {
  MANUAL_SUPPRESSION_REASONS,
  SUPPRESSION_IMPORT_MAX_BYTES,
  type SuppressionImportResult,
  SuppressionImportResultSchema,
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
import { Input } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { type FormEvent, useId, useState } from 'react';
import { Field, FormMessage, SubmitButton } from '@/components/forms';
import { idempotencyKey, uploadFile } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';
import { SUPPRESSION_REASON_LABEL } from './suppression-labels';

export function UploadDialog({
  open,
  onOpenChange,
  onUploaded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUploaded: () => Promise<void>;
}) {
  const { base } = useWorkspace();
  const fileId = useId();
  const [file, setFile] = useState<File | null>(null);
  const [reason, setReason] = useState<(typeof MANUAL_SUPPRESSION_REASONS)[number]>('MANUAL');
  const [pending, setPending] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SuppressionImportResult | null>(null);

  const reset = () => {
    setFile(null);
    setError(null);
    setResult(null);
    setProgress(0);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!file) {
      setError('Choose a CSV file to upload.');
      return;
    }
    if (file.size > SUPPRESSION_IMPORT_MAX_BYTES) {
      setError('The file is larger than 1 MB. Split it into smaller files.');
      return;
    }
    setPending(true);
    setError(null);
    try {
      const res = await uploadFile(
        `${base}/suppressions/import?reason=${reason}`,
        file,
        SuppressionImportResultSchema,
        { idempotencyKey: idempotencyKey(), onProgress: setProgress },
      );
      setResult(res);
      await onUploaded();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (onOpenChange(o), o || reset())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Upload a suppression list</DialogTitle>
          <DialogDescription>
            A CSV with one email address or domain per row, or columns named Email and Domain. Up to
            1 MB and 10,000 rows.
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <div className="space-y-4">
            <FormMessage tone="success">
              {result.added.toLocaleString('en-US')} added ·{' '}
              {result.alreadySuppressed.toLocaleString('en-US')} already suppressed ·{' '}
              {result.invalid.toLocaleString('en-US')} not readable
            </FormMessage>
            {result.errors.length > 0 && (
              <div className="space-y-1 text-sm">
                <p className="font-medium">Rows that were skipped</p>
                <p className="text-muted-foreground">
                  Row {result.errors.map((e) => e.row).join(', ')}
                  {result.invalid > result.errors.length ? ' and more' : ''}: not an email address
                  or domain.
                </p>
              </div>
            )}
            <DialogFooter>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <form method="post" onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
            <div className="space-y-2">
              <label htmlFor={fileId} className="text-sm font-medium">
                CSV file
              </label>
              <Input
                id={fileId}
                type="file"
                accept=".csv,text/csv"
                aria-invalid={error ? true : undefined}
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setError(null);
                }}
              />
            </div>
            <Field label="Reason for every row">
              {(p) => (
                <Select value={reason} onValueChange={(v) => setReason(v as typeof reason)}>
                  <SelectTrigger id={p.id} aria-describedby={p['aria-describedby']}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {MANUAL_SUPPRESSION_REASONS.map((r) => (
                      <SelectItem key={r} value={r}>
                        {SUPPRESSION_REASON_LABEL[r]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            {error && <FormMessage tone="error">{error}</FormMessage>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <SubmitButton
                pending={pending}
                pendingLabel={progress < 100 ? `Uploading… ${progress}%` : 'Processing…'}
              >
                Upload
              </SubmitButton>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
