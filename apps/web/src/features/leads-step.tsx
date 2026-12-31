'use client';

// Campaign wizard (PRD CAM-01, CAM-02, CAM-03, CAM-06, CAM-07; ADR-0057). New campaigns start
// on Basics; once created, every step autosaves (800 ms debounce, If-Match on the campaign's row
// version). A concurrent change shows a reload prompt instead of overwriting. Review hosts the
// launch panel (drafts, launch checks, Launch or Submit for approval: P3.3, ADR-0058).
import {
  type CampaignEnrollmentItem,
  CampaignEnrollmentItemSchema,
  type CampaignSetup,
  CampaignSetupSchema,
  ENROLLMENT_TIERS,
  type EnrollmentPreview,
  EnrollmentPreviewSchema,
  EnrollmentResultSchema,
  type EnrollmentSource,
  type EnrollmentTier,
  LeadListItemSchema,
  Page,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Trash2, Users } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';
import { type Column, DataTable, LoadMore } from '@/components/data-table';
import { StatusBadge } from '@/components/data';
import { Field, FormMessage } from '@/components/forms';
import { EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';
import { LeadRefillSection } from './lead-refill';
import { toggleClass } from './campaign-basics';
import { EnrollmentPreviewPanel } from './enrollment-preview';
import { Autosave, plural, isStale, StepCard } from './wizard-common';

// ------------------------------------------------------------------ 2 leads

type SourceKind = 'list' | 'tiers';

export function LeadsStep({ auto }: { auto: Autosave }) {
  const { base, membership, href } = useWorkspace();
  const { setup, replace } = auto;
  const qc = useQueryClient();
  const [kind, setKind] = useState<SourceKind>('tiers');
  const [listId, setListId] = useState('');
  const [tiers, setTiers] = useState<EnrollmentTier[]>(['A', 'B']);
  const [preview, setPreview] = useState<EnrollmentPreview | null>(null);
  const [key, setKey] = useState(idempotencyKey);
  const lists = useQuery({
    queryKey: ['ws', membership.workspace.id, 'lead-lists'],
    queryFn: () => api(`${base}/lead-lists`, Page(LeadListItemSchema)),
  });
  const source: EnrollmentSource | null =
    kind === 'list'
      ? listId
        ? { kind: 'list', leadListId: listId }
        : null
      : tiers.length > 0
        ? { kind: 'tiers', tiers }
        : null;
  const campaignUrl = `${base}/campaigns/${setup.id}`;
  const enrollmentsKey = ['ws', membership.workspace.id, 'campaign-enrollments', setup.id];

  const refresh = async () => {
    replace(await api(`${campaignUrl}/setup`, CampaignSetupSchema));
    await qc.invalidateQueries({ queryKey: enrollmentsKey });
  };
  const check = useMutation({
    mutationFn: (s: EnrollmentSource) =>
      api(`${campaignUrl}/enrollments/preview`, EnrollmentPreviewSchema, {
        method: 'POST',
        body: { source: s },
      }),
    onSuccess: (p) => {
      setPreview(p);
      setKey(idempotencyKey());
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const enroll = useMutation({
    mutationFn: (s: EnrollmentSource) =>
      api(`${campaignUrl}/enrollments`, EnrollmentResultSchema, {
        method: 'POST',
        body: { source: s },
        headers: { 'idempotency-key': key },
      }),
    onSuccess: async (r) => {
      toast.success(
        `${plural(r.enrolled, 'lead')} enrolled.${r.leadsCreated ? ` ${plural(r.leadsCreated, 'new lead')} created.` : ''}`,
      );
      setPreview(null);
      await refresh();
    },
    onError: (e) => {
      if (isStale(e)) auto.markStale();
      toast.error(errorMessage(e));
    },
  });

  return (
    <>
      <StepCard
        title="Leads"
        description="Add leads from a list or by score tier. Leads that can't be emailed are skipped and counted."
      >
        {!setup.editable.addLeads ? (
          <FormMessage>Leads can no longer be added to this campaign.</FormMessage>
        ) : (
          <>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Lead source">
              <button
                type="button"
                aria-pressed={kind === 'tiers'}
                className={toggleClass(kind === 'tiers')}
                onClick={() => {
                  setKind('tiers');
                  setPreview(null);
                }}
              >
                By score tier
              </button>
              <button
                type="button"
                aria-pressed={kind === 'list'}
                className={toggleClass(kind === 'list')}
                onClick={() => {
                  setKind('list');
                  setPreview(null);
                }}
              >
                From a lead list
              </button>
            </div>
            {kind === 'tiers' ? (
              <div className="space-y-2">
                <p className="text-sm font-medium" id="tiers-label">
                  Leads of {setup.icp.name} in tiers
                </p>
                <div className="flex flex-wrap gap-2" role="group" aria-labelledby="tiers-label">
                  {ENROLLMENT_TIERS.map((t) => {
                    const on = tiers.includes(t);
                    return (
                      <button
                        key={t}
                        type="button"
                        aria-pressed={on}
                        className={toggleClass(on)}
                        onClick={() => {
                          setPreview(null);
                          setTiers(on ? tiers.filter((x) => x !== t) : [...tiers, t]);
                        }}
                      >
                        {t === 'UNSCORED' ? 'Not scored' : `Tier ${t}`}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : lists.isPending ? (
              <p className="text-sm text-muted-foreground">Loading lists…</p>
            ) : lists.isError ? (
              <ErrorPanel error={lists.error} onRetry={() => void lists.refetch()} />
            ) : (lists.data?.data.length ?? 0) === 0 ? (
              <FormMessage>
                No lead lists yet.{' '}
                <Link className="underline" href={href('lead-lists')}>
                  Create one in Lead lists
                </Link>
              </FormMessage>
            ) : (
              <Field label="Lead list">
                {(p) => (
                  <Select
                    value={listId}
                    onValueChange={(v) => {
                      setListId(v);
                      setPreview(null);
                    }}
                  >
                    <SelectTrigger id={p.id} className="h-11 w-full sm:h-9">
                      <SelectValue placeholder="Choose a list" />
                    </SelectTrigger>
                    <SelectContent>
                      {lists.data!.data.map((l) => (
                        <SelectItem key={l.id} value={l.id}>
                          {l.name} ({l.membersCount})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            )}
            {preview && <EnrollmentPreviewPanel preview={preview} />}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                className="h-11 sm:h-9"
                disabled={!source || check.isPending}
                onClick={() => source && check.mutate(source)}
              >
                {check.isPending && <Loader2 className="animate-spin" aria-hidden />}
                Check leads
              </Button>
              <Button
                className="h-11 sm:h-9"
                disabled={!source || !preview || preview.eligible === 0 || enroll.isPending}
                onClick={() => source && enroll.mutate(source)}
              >
                {enroll.isPending && <Loader2 className="animate-spin" aria-hidden />}
                {preview ? `Enroll ${plural(preview.eligible, 'lead')}` : 'Enroll leads'}
              </Button>
            </div>
          </>
        )}
      </StepCard>
      <EnrolledLeads setup={setup} onChanged={refresh} queryKey={enrollmentsKey} />
      <LeadRefillSection setup={setup} onSaved={replace} onStale={() => void refresh()} />
    </>
  );
}

function EnrolledLeads({
  setup,
  onChanged,
  queryKey,
}: {
  setup: CampaignSetup;
  onChanged: () => Promise<void>;
  queryKey: readonly unknown[];
}) {
  const { base } = useWorkspace();
  const url = `${base}/campaigns/${setup.id}/enrollments`;
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(
        `${url}?limit=50${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
        Page(CampaignEnrollmentItemSchema),
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`${url}/remove`, null, { method: 'POST', body: { enrollmentIds: [id] } }),
    onSuccess: async () => {
      toast.success('Lead removed from the campaign.');
      await onChanged();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const rows = query.data?.pages.flatMap((p) => p.data) ?? [];
  const canRemove = setup.editable.removeLeads;
  const columns: Column<CampaignEnrollmentItem>[] = [
    {
      key: 'name',
      header: 'Lead',
      mobile: 'title',
      cell: (r) => r.contact.fullName ?? r.contact.email ?? 'Unnamed',
    },
    {
      key: 'company',
      header: 'Company',
      mobile: 'subtitle',
      cell: (r) => (
        <span className="text-muted-foreground">
          {[r.contact.title, r.contact.companyName].filter(Boolean).join(' · ') || '—'}
        </span>
      ),
    },
    { key: 'email', header: 'Email', priority: 2, cell: (r) => r.contact.email ?? '—' },
    {
      key: 'tier',
      header: 'Tier',
      mobile: 'meta',
      cell: (r) => (r.lead.tier ? <Badge variant="outline">Tier {r.lead.tier}</Badge> : '—'),
    },
    {
      key: 'status',
      header: 'Status',
      mobile: 'meta',
      cell: (r) => <StatusBadge status={r.status} />,
    },
    ...(canRemove
      ? [
          {
            key: 'remove',
            header: 'Actions',
            align: 'right' as const,
            mobile: 'meta' as const,
            cell: (r: CampaignEnrollmentItem) =>
              r.status === 'PENDING' ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="min-h-11 sm:min-h-8"
                  disabled={remove.isPending}
                  aria-label={`Remove ${r.contact.fullName ?? r.contact.email ?? 'lead'}`}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    remove.mutate(r.id);
                  }}
                >
                  <Trash2 aria-hidden /> Remove
                </Button>
              ) : null,
          },
        ]
      : []),
  ];
  return (
    <section aria-labelledby="enrolled-title" className="space-y-3">
      <h2 id="enrolled-title" className="text-base font-semibold">
        Enrolled ({setup.enrollments.total})
      </h2>
      {query.isPending ? (
        <TableSkeleton rows={3} columns={4} />
      ) : query.isError ? (
        <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Users}
          title="No leads enrolled yet"
          description="Pick a tier or a list above, check the leads, then enroll them."
        />
      ) : (
        <DataTable
          columns={columns}
          rows={rows}
          caption="Enrolled leads"
          footer={
            <LoadMore
              hasMore={Boolean(query.hasNextPage)}
              loading={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            />
          }
        />
      )}
    </section>
  );
}
