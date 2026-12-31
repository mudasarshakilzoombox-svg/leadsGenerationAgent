'use client';

import { LocalTime, useLocalDates } from '@/components/local-time';
import {
  ATTESTATION_TEXTS,
  type ComplianceAttestationKey,
  type CountryPolicy,
  type CountryPolicyRow,
  type CountryPolicyView,
  CountryPolicyViewSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Checkbox } from '@lga/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Globe2, Loader2 } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { type Column, DataTable } from '@/components/data-table';
import { FilterPills, SearchInput } from '@/components/data';
import { Field, SubmitButton } from '@/components/forms';
import { ConfirmDialog, EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { countryName } from '@/lib/countries';

import { useWorkspace } from '@/lib/workspace-context';
import { CountryPolicyBadge } from './country-policy-badge';

export const COUNTRY_POLICY_LABEL: Record<CountryPolicy, string> = {
  ALLOW: 'Allowed',
  ALLOW_WITH_WARNING: 'Allowed after attestation',
  BLOCK_WITHOUT_CONSENT: 'Consent only',
};

const POLICY_HELP: Record<CountryPolicy, string> = {
  ALLOW: 'Contacts in this country can be emailed.',
  ALLOW_WITH_WARNING:
    'Contacts can be emailed once an Admin accepts the attestation for countries outside the launch markets.',
  BLOCK_WITHOUT_CONSENT: 'Only contacts who gave consent can be emailed.',
};

const displayCountry = (code: string) =>
  code === 'UNKNOWN' ? 'Unknown country' : countryName(code);

// ------------------------------------------------------------------ country policy

function useCountryPolicy() {
  const { base, membership } = useWorkspace();
  const queryClient = useQueryClient();
  const key = ['ws', membership.workspace.id, 'country-policy'];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/compliance/country-policy`, CountryPolicyViewSchema),
  });
  const update = (view: CountryPolicyView) => queryClient.setQueryData(key, view);
  return { query, update, base };
}

function AttestationCard({
  attestationKey,
  view,
  onChange,
}: {
  attestationKey: ComplianceAttestationKey;
  view: CountryPolicyView;
  onChange: (view: CountryPolicyView) => void;
}) {
  const { localDate } = useLocalDates();
  const { base } = useWorkspace();
  const text = ATTESTATION_TEXTS[attestationKey];
  const stamp = view.attestations[attestationKey];
  const checkboxId = useId();
  const [accepted, setAccepted] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const accept = useMutation({
    mutationFn: () =>
      api(
        `${base}/compliance/country-policy/attestations/${attestationKey}`,
        CountryPolicyViewSchema,
        {
          method: 'POST',
          body: { accepted: true, textVersion: text.version },
        },
      ),
    onSuccess: (next) => {
      toast.success('Attestation recorded');
      setAccepted(false);
      onChange(next);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const revoke = useMutation({
    mutationFn: () =>
      api(
        `${base}/compliance/country-policy/attestations/${attestationKey}`,
        CountryPolicyViewSchema,
        {
          method: 'DELETE',
        },
      ),
    onSuccess: (next) => {
      toast.success('Attestation withdrawn');
      setRevoking(false);
      onChange(next);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const active = stamp?.current === true;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          {text.title}
          {active ? (
            <CountryPolicyBadge status="ALLOWED" />
          ) : (
            <CountryPolicyBadge status="NEEDS_ATTESTATION" />
          )}
        </CardTitle>
        <CardDescription>
          {active
            ? `Accepted by ${stamp.byName ?? 'a former member'} on ${localDate(stamp.at)}.`
            : stamp
              ? 'The statement changed since it was accepted. Read it and accept it again.'
              : 'Not accepted yet.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="rounded-md border bg-muted/40 p-3 text-sm leading-relaxed">{text.text}</p>
        {active ? (
          <Button
            variant="outline"
            onClick={() => setRevoking(true)}
            className="min-h-11 sm:min-h-9"
          >
            Withdraw
          </Button>
        ) : (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <label htmlFor={checkboxId} className="flex min-h-11 items-center gap-2 text-sm">
              <Checkbox
                id={checkboxId}
                checked={accepted}
                onChange={(e) => setAccepted(e.target.checked)}
              />
              I have read this statement and accept it for the workspace
            </label>
            <Button
              onClick={() => accept.mutate()}
              disabled={!accepted || accept.isPending}
              className="min-h-11 sm:min-h-9"
            >
              {accept.isPending && <Loader2 className="animate-spin" aria-hidden />}
              Accept
            </Button>
          </div>
        )}
      </CardContent>
      <ConfirmDialog
        open={revoking}
        onOpenChange={setRevoking}
        title="Withdraw this attestation?"
        consequence="Contacts in the countries it covers cannot be enrolled or emailed until an Admin accepts it again."
        confirmLabel="Withdraw"
        pending={revoke.isPending}
        onConfirm={() => revoke.mutate()}
      />
    </Card>
  );
}

function ChangeCountryDialog({
  row,
  onOpenChange,
  onChange,
}: {
  row: CountryPolicyRow | null;
  onOpenChange: (open: boolean) => void;
  onChange: (view: CountryPolicyView) => void;
}) {
  const { base } = useWorkspace();
  const checkboxId = useId();
  const [policy, setPolicy] = useState<CountryPolicy | null>(null);
  const [accepted, setAccepted] = useState(false);
  const current = policy ?? row?.effectivePolicy ?? 'ALLOW';
  const isDefault = row !== null && current === row.defaultPolicy;
  const close = () => {
    setPolicy(null);
    setAccepted(false);
    onOpenChange(false);
  };
  const save = useMutation({
    mutationFn: () =>
      isDefault
        ? api(`${base}/compliance/country-policy/overrides/${row!.code}`, CountryPolicyViewSchema, {
            method: 'DELETE',
          })
        : api(`${base}/compliance/country-policy/overrides/${row!.code}`, CountryPolicyViewSchema, {
            method: 'PUT',
            body: {
              policy: current,
              attestation: {
                accepted: true,
                textVersion: ATTESTATION_TEXTS.COUNTRY_OVERRIDE.version,
              },
            },
          }),
    onSuccess: (next) => {
      toast.success(
        isDefault
          ? `${displayCountry(row!.code)} uses the default policy again`
          : `Policy for ${displayCountry(row!.code)} changed`,
      );
      onChange(next);
      close();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  return (
    <Dialog open={row !== null} onOpenChange={(o) => o || close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Policy for {row ? displayCountry(row.code) : ''}</DialogTitle>
          <DialogDescription>
            Default: {row ? COUNTRY_POLICY_LABEL[row.defaultPolicy] : ''}. {row?.note ?? ''}
          </DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label="Policy" hint={POLICY_HELP[current]}>
            {(p) => (
              <Select value={current} onValueChange={(v) => setPolicy(v as CountryPolicy)}>
                <SelectTrigger id={p.id} aria-describedby={p['aria-describedby']}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(COUNTRY_POLICY_LABEL) as CountryPolicy[]).map((v) => (
                    <SelectItem key={v} value={v}>
                      {COUNTRY_POLICY_LABEL[v]}
                      {row && v === row.defaultPolicy ? ' (default)' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          {!isDefault && (
            <div className="space-y-2">
              <p className="rounded-md border bg-muted/40 p-3 text-sm leading-relaxed">
                {ATTESTATION_TEXTS.COUNTRY_OVERRIDE.text}
              </p>
              <label htmlFor={checkboxId} className="flex min-h-11 items-center gap-2 text-sm">
                <Checkbox
                  id={checkboxId}
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                />
                I accept this statement
              </label>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <SubmitButton
              pending={save.isPending}
              pendingLabel="Saving…"
              disabled={(!isDefault && !accepted) || (isDefault && row?.override === null)}
            >
              {isDefault && row?.override ? 'Reset to default' : 'Save'}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type CountryFilter = 'changed' | 'attention';

export function CountryPolicyTab() {
  const { query, update } = useCountryPolicy();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<CountryFilter | ''>('');
  const [changing, setChanging] = useState<CountryPolicyRow | null>(null);

  const rows = useMemo(() => {
    const all = query.data?.countries ?? [];
    const needle = search.trim().toLowerCase();
    return all
      .filter((r) => {
        if (filter === 'changed' && !r.override) return false;
        if (filter === 'attention' && r.status === 'ALLOWED') return false;
        if (!needle) return true;
        return (
          r.code.toLowerCase() === needle || displayCountry(r.code).toLowerCase().includes(needle)
        );
      })
      .sort((a, b) =>
        a.launchMarket !== b.launchMarket
          ? a.launchMarket
            ? -1
            : 1
          : a.code === 'UNKNOWN'
            ? 1
            : b.code === 'UNKNOWN'
              ? -1
              : displayCountry(a.code).localeCompare(displayCountry(b.code)),
      );
  }, [query.data, search, filter]);

  if (query.isPending) return <TableSkeleton rows={6} columns={4} />;
  if (query.isError) return <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />;
  const view = query.data;

  const columns: Column<CountryPolicyRow & { id: string }>[] = [
    {
      key: 'country',
      header: 'Country',
      mobile: 'title',
      cell: (r) => (
        <span className="flex flex-wrap items-center gap-2">
          {displayCountry(r.code)}
          {r.launchMarket && <span className="text-xs text-muted-foreground">Launch market</span>}
        </span>
      ),
    },
    {
      key: 'policy',
      header: 'Policy',
      mobile: 'subtitle',
      cell: (r) => (
        <span>
          {COUNTRY_POLICY_LABEL[r.effectivePolicy]}
          {r.override && (
            <span className="block text-xs text-muted-foreground">
              Changed by {r.override.byName ?? 'a former member'} on{' '}
              <LocalTime iso={r.override.at} />
            </span>
          )}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      mobile: 'meta',
      cell: (r) => <CountryPolicyBadge status={r.status} />,
    },
    {
      key: 'note',
      header: 'Note',
      priority: 3,
      cell: (r) => <span className="text-muted-foreground whitespace-normal">{r.note ?? '—'}</span>,
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      mobile: 'meta',
      cell: (r) =>
        r.code === 'UNKNOWN' ? null : (
          <Button
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-8"
            aria-label={`Change the policy for ${displayCountry(r.code)}`}
            onClick={() => setChanging(r)}
          >
            Change
          </Button>
        ),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="grid gap-4 lg:grid-cols-2">
        <AttestationCard attestationKey="IMPLIED_CONSENT_CA_AU" view={view} onChange={update} />
        <AttestationCard attestationKey="WARNING_COUNTRIES" view={view} onChange={update} />
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Countries</CardTitle>
          <CardDescription>
            Where your contacts can be emailed. Germany and Austria need consent by default. Policy
            version {view.version}.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
            <SearchInput value={search} onChange={setSearch} placeholder="Search countries" />
            <FilterPills<CountryFilter>
              label="Show"
              options={[
                { value: '', label: 'All' },
                { value: 'attention', label: 'Not allowed yet' },
                { value: 'changed', label: 'Changed' },
              ]}
              value={filter}
              onChange={setFilter}
            />
          </div>
          {rows.length === 0 ? (
            <EmptyState
              icon={Globe2}
              title="No matching countries"
              description="Try another search or show all countries."
              action={
                <Button
                  variant="outline"
                  onClick={() => {
                    setSearch('');
                    setFilter('');
                  }}
                >
                  Show all
                </Button>
              }
            />
          ) : (
            <DataTable
              columns={columns}
              rows={rows.map((r) => ({ ...r, id: r.code }))}
              caption="Country policy"
            />
          )}
        </CardContent>
      </Card>
      <ChangeCountryDialog
        row={changing}
        onOpenChange={(o) => o || setChanging(null)}
        onChange={update}
      />
    </div>
  );
}
