'use client';

import { type CompanyDetail } from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Users } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { DataTable } from '@/components/data-table';
import { DetailList, PageHeader, StatusBadge } from '@/components/data';
import { EmptyState } from '@/components/states';
import { formatRelative, humanize } from '@/lib/format';
import { RecordActions } from './record-actions';
import { EnrichmentButton } from '../enrichment';
import { HomepageFactsCard } from '../homepage-facts';
import { useWorkspace } from '@/lib/workspace-context';
import { useRefreshWhile, DataSourcesCard } from './sources';
import { contactColumns } from './contact-columns';
import { lazyDialog } from '@/components/lazy-dialog';

const EditCompanyDialog = lazyDialog(() =>
  import('./edit-company').then((m) => m.EditCompanyDialog),
);

export function CompanyDetailView({ company }: { company: CompanyDetail }) {
  const { href } = useWorkspace();
  const [editing, setEditing] = useState(false);
  useRefreshWhile(company.enrichmentPending);
  const active = company.status === 'ACTIVE';
  return (
    <div className="space-y-6">
      <PageHeader
        title={company.name}
        description={company.domain}
        back={{ href: href('companies'), label: 'Companies' }}
        actions={
          <>
            {company.status !== 'ACTIVE' && <StatusBadge status={company.status} />}
            {active && (
              <EnrichmentButton
                kind="enrich"
                ids={[company.id]}
                label={company.enrichmentPending ? 'Enriching…' : 'Enrich'}
                variant="outline"
                className="min-h-11 sm:min-h-9"
                disabled={company.enrichmentPending}
              />
            )}
            <RecordActions
              resource="companies"
              id={company.id}
              name={company.name}
              excluded={company.status !== 'ACTIVE'}
              onEdit={() => setEditing(true)}
            />
          </>
        }
      />
      {company.status !== 'ACTIVE' && (
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          Excluded: new discovery, imports and campaigns skip this company.
          {company.excludedReason ? ` Reason: ${company.excludedReason}` : ''}
        </p>
      )}
      <div className="grid-cols-1 grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">Company</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {company.description && (
              <p className="text-sm text-muted-foreground">{company.description}</p>
            )}
            <DetailList
              items={[
                { label: 'Industry', value: company.industry },
                { label: 'Employees', value: company.employeeCount ?? company.employeeRange },
                {
                  label: 'Headquarters',
                  value:
                    [company.hqCity, company.hqRegion, company.hqCountry]
                      .filter(Boolean)
                      .join(', ') || null,
                },
                {
                  label: 'Funding stage',
                  value: company.fundingStage ? humanize(company.fundingStage) : null,
                },
                {
                  label: 'Website',
                  value: company.websiteUrl ? (
                    <a
                      href={company.websiteUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="tap inline-block break-all underline"
                    >
                      {company.websiteUrl}
                    </a>
                  ) : null,
                },
                {
                  label: 'Technologies',
                  value: company.technologies.length ? (
                    <span className="flex flex-wrap gap-1">
                      {company.technologies.map((t) => (
                        <Badge key={t} variant="secondary">
                          {t}
                        </Badge>
                      ))}
                    </span>
                  ) : null,
                },
                {
                  label: 'Details enriched',
                  value: company.enrichedAt ? formatRelative(company.enrichedAt) : null,
                },
              ]}
            />
          </CardContent>
        </Card>
        <DataSourcesCard rows={company.provenance} />
      </div>
      {active && <HomepageFactsCard companyId={company.id} initial={company.research} />}
      <section className="space-y-3" aria-labelledby="company-contacts">
        <h2 id="company-contacts" className="text-base font-semibold">
          Contacts ({company.contactsCount})
        </h2>
        {company.contacts.length ? (
          <DataTable
            columns={contactColumns}
            rows={company.contacts}
            caption="Contacts at this company"
            href={(c) => href(`contacts/${c.id}`)}
          />
        ) : (
          <EmptyState
            icon={Users}
            title="No contacts yet"
            description="Contacts at this company appear here once found."
          />
        )}
        {company.contactsCount > company.contacts.length && (
          <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
            <Link href={`${href('contacts')}?companyId=${company.id}`}>
              View all {company.contactsCount} contacts
            </Link>
          </Button>
        )}
      </section>
      <EditCompanyDialog company={company} open={editing} onOpenChange={setEditing} />
    </div>
  );
}
