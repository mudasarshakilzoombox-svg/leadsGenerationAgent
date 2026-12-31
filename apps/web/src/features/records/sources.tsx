'use client';

import { useLocalDates } from '@/components/local-time';
import { type CompanyDetail } from '@lga/contracts';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect } from 'react';
import { humanize } from '@/lib/format';

const SOURCE_TYPE_LABEL: Record<string, string> = {
  PROVIDER_API: 'Data provider',
  CSV_IMPORT: 'CSV import',
  MANUAL: 'Entered by hand',
  ENRICHMENT: 'Enrichment',
  WEBSITE: 'Company website',
  WEB_SEARCH: 'Web search',
};
export const RECORD_SOURCE_LABEL: Record<string, string> = {
  DISCOVERY: 'Found through discovery',
  IMPORT: 'Imported from a CSV file',
  MANUAL: 'Added by hand',
  ENRICHMENT: 'Added by enrichment',
};
/** A provider is named only where it is a third party (Hunter, an enrichment source). */
const VENDOR_SOURCE_TYPES = new Set(['PROVIDER_API', 'ENRICHMENT', 'WEB_SEARCH']);
const FIELD_LABEL: Record<string, string> = {
  linkedinUrl: 'LinkedIn URL',
  hqCountry: 'Headquarters',
};
/** `firstName` → "First name". */
const fieldLabel = (field: string) =>
  FIELD_LABEL[field] ?? humanize(field.replace(/([a-z])([A-Z])/g, '$1_$2'));
const sourceLine = (p: CompanyDetail['provenance'][number], localDate: (iso: string) => string) =>
  [
    SOURCE_TYPE_LABEL[p.sourceType] ?? humanize(p.sourceType),
    VENDOR_SOURCE_TYPES.has(p.sourceType) ? humanize(p.provider) : null,
    humanize(p.lawfulBasis),
    localDate(p.observedAt),
  ]
    .filter(Boolean)
    .join(' · ');

/**
 * PRD CMP-03: where each field came from, with the provider, lawful basis and date, so a data
 * subject's "where did you get my data" request has an answer.
 */
export function DataSourcesCard({
  rows,
  summary,
}: {
  rows: CompanyDetail['provenance'];
  summary?: ReactNode;
}) {
  const { localDate } = useLocalDates();
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Data sources</CardTitle>
        <CardDescription>Where each field came from (GDPR Art. 14)</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {summary}
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No source has been recorded for these fields yet.
          </p>
        ) : (
          <ul className="divide-y text-sm" aria-label="Field sources">
            {rows.map((p) => (
              <li key={`${p.field}-${p.observedAt}`} className="space-y-0.5 py-2">
                <span className="block font-medium">{fieldLabel(p.field)}</span>
                <span className="block text-muted-foreground">{sourceLine(p, localDate)}</span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** Server-rendered detail pages refresh every 3 s while background work on them is pending. */
export function useRefreshWhile(pending: boolean) {
  const router = useRouter();
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => router.refresh(), 3_000);
    return () => clearInterval(timer);
  }, [pending, router]);
}
