'use client';

import { LocalTime } from '@/components/local-time';
import { type ContactDetail } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@lga/ui/components/card';
import { ListChecks } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { DetailList, EmailStatusBadge, PageHeader, StatusBadge } from '@/components/data';
import { countryName } from '@/lib/countries';
import { formatRelative, humanize } from '@/lib/format';
import { LogMeetingButton } from '../meetings/meeting-actions';
import { EnrollButton } from '../enroll-button';
import { CountryPolicyBadge, SuppressedBadge } from '../country-policy-badge';
import { RecordActions } from './record-actions';
import { EnrichmentButton } from '../enrichment';
import { LeadScoresCard } from '../lead-scores-card';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { useRefreshWhile, DataSourcesCard, RECORD_SOURCE_LABEL } from './sources';
import { lazyDialog } from '@/components/lazy-dialog';

const EditContactDialog = lazyDialog(() =>
  import('./edit-contact').then((m) => m.EditContactDialog),
);

const AddToListDialog = lazyDialog(() => import('./add-to-list').then((m) => m.AddToListDialog));

export function ContactDetailView({ contact }: { contact: ContactDetail }) {
  const { href } = useWorkspace();
  const canEdit = useCan('contacts.edit');
  const [editing, setEditing] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const name = contact.fullName ?? contact.email ?? 'Contact';
  const excluded = contact.status !== 'ACTIVE';
  useRefreshWhile(contact.verificationPending || contact.emailSearchPending);
  return (
    <div className="space-y-6">
      <PageHeader
        title={name}
        description={
          [contact.title, contact.company?.name].filter(Boolean).join(' · ') || undefined
        }
        back={{ href: href('contacts'), label: 'Contacts' }}
        actions={
          <>
            {excluded && <StatusBadge status={contact.status} />}
            {!excluded &&
              (contact.email ? (
                <EnrichmentButton
                  kind="verify"
                  ids={[contact.id]}
                  label={contact.verificationPending ? 'Verifying…' : 'Verify email'}
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={contact.verificationPending}
                />
              ) : (
                <EnrichmentButton
                  kind="find-email"
                  ids={[contact.id]}
                  label={contact.emailSearchPending ? 'Finding email…' : 'Find email'}
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={contact.emailSearchPending}
                />
              ))}
            {canEdit && (
              <Button
                variant="outline"
                className="min-h-11 sm:min-h-9"
                onClick={() => setListOpen(true)}
              >
                <ListChecks aria-hidden /> Add to list
              </Button>
            )}
            <RecordActions
              resource="contacts"
              id={contact.id}
              name={name}
              excluded={excluded}
              onEdit={() => setEditing(true)}
            />
            {!contact.deletedAt && (
              <LogMeetingButton target={{ contactId: contact.id }} variant="outline" />
            )}
            <EnrollButton source={{ kind: 'contacts', contactIds: [contact.id] }} what={name} />
          </>
        }
      />
      {contact.suppressed && (
        <p className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <SuppressedBadge />
          This address or its domain is on the suppression list, so it is never emailed or charged
          for.
        </p>
      )}
      {excluded && (
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          Do not contact: campaigns skip this person.
          {contact.doNotContactReason ? ` Reason: ${contact.doNotContactReason}` : ''}
        </p>
      )}
      <div className="grid-cols-1 grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">Contact</CardTitle>
          </CardHeader>
          <CardContent>
            <DetailList
              items={[
                {
                  label: 'Email',
                  value: contact.email ? <span className="break-all">{contact.email}</span> : null,
                },
                {
                  label: 'Email status',
                  value: (
                    <span className="flex flex-col items-start gap-1">
                      <EmailStatusBadge
                        status={contact.emailStatus}
                        pending={contact.verificationPending || contact.emailSearchPending}
                        pendingLabel={contact.emailSearchPending ? 'Finding email…' : 'Verifying…'}
                        showHint
                      />
                      {(contact.verification || contact.emailConfidence !== null) && (
                        <span className="text-xs text-muted-foreground">
                          {[
                            contact.emailConfidence !== null
                              ? `Found by the email finder · ${contact.emailConfidence}% confidence`
                              : null,
                            contact.verification
                              ? `Checked ${formatRelative(contact.verification.checkedAt)}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      )}
                    </span>
                  ),
                },
                { label: 'Seniority', value: humanize(contact.seniority) },
                {
                  label: 'Country',
                  value: (
                    <span className="flex flex-col items-start gap-1">
                      <span className="flex flex-wrap items-center gap-2">
                        {contact.country ? countryName(contact.country) : 'Unknown'}
                        <CountryPolicyBadge status={contact.countryPolicy.status} />
                      </span>
                      {contact.countryPolicy.note && (
                        <span className="text-xs text-muted-foreground">
                          {contact.countryPolicy.note}
                        </span>
                      )}
                    </span>
                  ),
                },
                { label: 'Time zone', value: contact.timezone },
                {
                  label: 'LinkedIn',
                  value: contact.linkedinUrl ? (
                    <a
                      href={contact.linkedinUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-11 items-center break-all underline sm:min-h-6"
                    >
                      Profile
                    </a>
                  ) : null,
                },
                {
                  label: 'Company',
                  value: contact.company ? (
                    <Link
                      className="inline-flex min-h-11 items-center underline sm:min-h-6"
                      href={href(`companies/${contact.company.id}`)}
                    >
                      {contact.company.name}
                    </Link>
                  ) : null,
                },
                {
                  // Facts belong to the company and are found there (ADR-0050).
                  label: 'Homepage facts',
                  value: contact.company ? (
                    <Link
                      className="inline-flex min-h-11 items-center underline sm:min-h-6"
                      href={href(`companies/${contact.company.id}`)}
                    >
                      See or find company facts
                    </Link>
                  ) : null,
                },
              ]}
            />
          </CardContent>
        </Card>
        <LeadScoresCard contactId={contact.id} leads={contact.leads} />
      </div>
      <div className="grid-cols-1 grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Activity</CardTitle>
          </CardHeader>
          <CardContent>
            {contact.activity.length === 0 ? (
              <p className="text-sm text-muted-foreground">No activity yet.</p>
            ) : (
              <ol className="space-y-3 border-l pl-4">
                {contact.activity.map((a) => (
                  <li key={a.id} className="relative text-sm">
                    <span
                      className="absolute top-1.5 -left-[21px] size-2 rounded-full bg-brand"
                      aria-hidden
                    />
                    <span className="font-medium">{humanize(a.type)}</span>
                    <span className="block text-xs text-muted-foreground">
                      <LocalTime iso={a.occurredAt} time />
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </CardContent>
        </Card>
        <DataSourcesCard
          rows={contact.provenance}
          summary={
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-md bg-muted/50 p-3 text-sm">
              <dt className="text-muted-foreground">Collected</dt>
              <dd>
                {RECORD_SOURCE_LABEL[contact.source] ?? humanize(contact.source)},{' '}
                <LocalTime iso={contact.createdAt} />
              </dd>
              <dt className="text-muted-foreground">Lawful basis</dt>
              <dd>{humanize(contact.lawfulBasis)}</dd>
            </dl>
          }
        />
      </div>
      <EditContactDialog contact={contact} open={editing} onOpenChange={setEditing} />
      <AddToListDialog
        open={listOpen}
        onOpenChange={setListOpen}
        target={{ contactIds: [contact.id] }}
        onDone={() => undefined}
      />
    </div>
  );
}
