'use client';

import {
  ENROLLMENT_SKIP_LABELS,
  type EnrollmentPreview,
  type EnrollmentSkipReason,
} from '@lga/contracts';

function SkipList({ skipped }: { skipped: Partial<Record<EnrollmentSkipReason, number>> }) {
  const entries = Object.entries(skipped) as Array<[EnrollmentSkipReason, number]>;
  if (entries.length === 0) return null;
  return (
    <ul className="space-y-1 text-sm" aria-label="Skipped leads by reason">
      {entries.map(([reason, n]) => (
        <li key={reason} className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">{ENROLLMENT_SKIP_LABELS[reason]}</span>
          <span className="tabular font-medium">{n}</span>
        </li>
      ))}
    </ul>
  );
}

/** Preview → confirm enrollment (CAM-02 AC2), shared with "Add to campaign". */
export function EnrollmentPreviewPanel({ preview }: { preview: EnrollmentPreview }) {
  const skippedTotal = Object.values(preview.skipped).reduce((s, n) => s + n, 0);
  return (
    <div className="space-y-3 rounded-lg border bg-muted/30 p-4" role="status">
      <p className="text-sm">
        <span className="font-semibold">{preview.eligible}</span> of {preview.total} can be
        enrolled.
        {skippedTotal > 0 && ` ${skippedTotal} will be skipped:`}
      </p>
      <SkipList skipped={preview.skipped} />
      {preview.truncated && (
        <p className="text-xs text-muted-foreground">
          Only the first 10,000 contacts are considered in one go. Enroll again for the rest.
        </p>
      )}
    </div>
  );
}
