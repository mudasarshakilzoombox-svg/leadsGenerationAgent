'use client';

// Records management building blocks (PRD DISC-05, DISC-06, CMP-03, ADR-0049): selection and the
// bulk bar, the filters sheet with sort and columns, the export, add/edit dialogs and "add to list".
import { zodResolver } from '@hookform/resolvers/zod';
import {
  type AddListMembersResult,
  AddListMembersResultSchema,
  BULK_SKIP_REASONS,
  type BulkAction,
  type BulkResult,
  BulkResultSchema,
  type CompanyDetail,
  CompanyDetailSchema,
  type ContactDetail,
  ContactDetailSchema,
  COUNTRY_CODES,
  EMPLOYEE_RANGES,
  INDUSTRIES,
  IcpOverviewSchema,
  LAWFUL_BASES,
  type LawfulBasis,
  LeadListItemSchema,
  LeadListSchema,
  Page,
  type RecordSort,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@lga/ui/components/dropdown-menu';
import { Input } from '@lga/ui/components/input';
import { Label } from '@lga/ui/components/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@lga/ui/components/sheet';
import { cn } from '@lga/ui/lib/utils';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Columns3,
  Download,
  ListChecks,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  SlidersHorizontal,
  SquareCheck,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type ReactNode, useMemo, useState, useSyncExternalStore } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import type { Column } from '@/components/data';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { MultiSelect, type Option } from '@/components/multi-select';
import { ReauthDialog } from '@/components/reauth-dialog';
import { ConfirmDialog, LimitReachedPanel } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { humanize } from '@/lib/format';
import { countryOptions } from './icps';
import { LAWFUL_BASIS_OPTIONS } from './imports';

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

// ------------------------------------------------------------------ selection and bulk bar

/** Selected ids across pages (cleared when filters change). */
export function useSelection() {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [mobileActive, setMobileActive] = useState(false);
  return {
    selected,
    mobileActive,
    setMobileActive,
    onToggle: (id: string) =>
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    onTogglePage: (ids: string[], checked: boolean) =>
      setSelected((prev) => {
        const next = new Set(prev);
        for (const id of ids) {
          if (checked) next.add(id);
          else next.delete(id);
        }
        return next;
      }),
    clear: () => {
      setSelected(new Set());
      setMobileActive(false);
    },
  };
}
export type Selection = ReturnType<typeof useSelection>;

/** The mobile "Select" toggle (desktop has the checkbox column). */
export function SelectToggle({ selection }: { selection: Selection }) {
  return (
    <Button
      type="button"
      variant={selection.mobileActive ? 'secondary' : 'outline'}
      className="min-h-11 sm:hidden"
      aria-pressed={selection.mobileActive}
      onClick={() => (selection.mobileActive ? selection.clear() : selection.setMobileActive(true))}
    >
      <SquareCheck aria-hidden /> {selection.mobileActive ? 'Done' : 'Select'}
    </Button>
  );
}

/**
 * Sticky bar with the selection count and bulk actions. Sits above the bottom navigation on
 * mobile, where bulk work is possible but desktop is recommended (PRD §10.2).
 */
export function BulkBar({
  count,
  onClear,
  children,
}: {
  count: number;
  onClear: () => void;
  children: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <div
      role="region"
      aria-label="Bulk actions"
      className="fixed inset-x-2 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-30 rounded-xl border bg-background p-2 shadow-lg sm:sticky sm:inset-x-auto sm:bottom-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="px-2 text-sm font-medium" aria-live="polite">
          {plural(count, 'selected', 'selected')}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="min-h-11 sm:min-h-8"
          onClick={onClear}
        >
          <X aria-hidden /> Clear
        </Button>
        <div className="flex flex-wrap items-center gap-2 sm:ml-auto">{children}</div>
      </div>
      <p className="px-2 pt-1 text-xs text-muted-foreground sm:hidden">
        Desktop recommended for large selections.
      </p>
    </div>
  );
}

/** PRD §9.2: "124 contacts deleted. 3 skipped: …". */
export function bulkToast(result: BulkResult, noun: string) {
  const done: Record<BulkAction, string> = {
    exclude: 'excluded',
    include: 'included again',
    delete: 'deleted. You can restore them for 30 days',
    restore: 'restored',
  };
  const message = `${plural(result.updated, noun)} ${done[result.action]}.`;
  if (result.skipped.length === 0) {
    toast.success(message);
    return;
  }
  const reasons = [...new Set(result.skipped.map((s) => BULK_SKIP_REASONS[s.reason]))];
  toast.warning(
    `${message} ${plural(result.skipped.length, 'skipped', 'skipped')}: ${reasons.join(', ')}.`,
  );
}

/** Bulk exclude / include / delete / restore through `/contacts/bulk` or `/companies/bulk`. */
export function useBulk(resource: 'contacts' | 'companies', onDone: () => void) {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { action: BulkAction; ids: string[]; reason?: string }) =>
      api(`${base}/${resource}/bulk`, BulkResultSchema, {
        method: 'POST',
        body: input,
        headers: { 'idempotency-key': idempotencyKey() },
      }),
    onSuccess: (result) => {
      bulkToast(result, resource === 'contacts' ? 'contact' : 'company');
      void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
      onDone();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
}

// ------------------------------------------------------------------ filters, sort, columns

export interface FilterDef {
  key: string;
  label: string;
  options: readonly Option[];
  /** One value at a time (the API takes a single id): picking another replaces it. */
  single?: boolean;
}

export type FilterValues = Record<string, string[]>;

export const SORT_OPTIONS: Array<{ value: RecordSort; label: string }> = [
  { value: '-createdAt', label: 'Newest first' },
  { value: 'createdAt', label: 'Oldest first' },
  { value: 'name', label: 'Name A–Z' },
  { value: '-name', label: 'Name Z–A' },
];

export const industryOptions: Option[] = INDUSTRIES.map((i) => ({ value: i, label: i }));
export const sizeOptions: Option[] = EMPLOYEE_RANGES.map((r) => ({ value: r, label: r }));

/** Query params for the API: multi-value filters as comma lists (ADR-0049). */
export function filterParams(values: FilterValues): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(values).map(([k, v]) => [k, v.length ? v.join(',') : undefined]),
  );
}

export const activeFilterCount = (values: FilterValues) =>
  Object.values(values).filter((v) => v.length > 0).length;

/**
 * Filters in a sheet (bottom on mobile, side on desktop; PRD §10.3), sort, and the applied
 * filters as removable chips so they stay visible.
 */
export function FilterBar({
  filters,
  values,
  onChange,
  sort,
  onSort,
  extra,
}: {
  filters: FilterDef[];
  values: FilterValues;
  onChange: (next: FilterValues) => void;
  sort: RecordSort;
  onSort: (sort: RecordSort) => void;
  extra?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const count = activeFilterCount(values);
  const labelOf = (f: FilterDef, v: string) => f.options.find((o) => o.value === v)?.label ?? v;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11 sm:min-h-9"
          onClick={() => setOpen(true)}
        >
          <SlidersHorizontal aria-hidden /> Filters{count > 0 ? ` (${count})` : ''}
        </Button>
        <Select value={sort} onValueChange={(v) => onSort(v as RecordSort)}>
          <SelectTrigger aria-label="Sort" className="min-h-11 w-40 sm:min-h-9">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {extra}
      </div>
      {count > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="Applied filters">
          {filters.flatMap((f) =>
            (values[f.key] ?? []).map((v) => (
              <li key={`${f.key}-${v}`}>
                <Badge variant="outline" className="h-auto gap-1 py-1 pr-1 text-sm font-normal">
                  <span className="text-muted-foreground">{f.label}:</span> {labelOf(f, v)}
                  <button
                    type="button"
                    className="inline-flex size-6 items-center justify-center rounded-sm hover:bg-accent"
                    aria-label={`Remove ${f.label} ${labelOf(f, v)}`}
                    onClick={() =>
                      onChange({ ...values, [f.key]: (values[f.key] ?? []).filter((x) => x !== v) })
                    }
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                </Badge>
              </li>
            )),
          )}
          <li>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 sm:min-h-7"
              onClick={() => onChange(Object.fromEntries(filters.map((f) => [f.key, []])))}
            >
              Clear all
            </Button>
          </li>
        </ul>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="flex flex-col gap-0 overflow-y-auto sm:max-w-md">
          <SheetHeader>
            <SheetTitle>Filters</SheetTitle>
            <SheetDescription>Results update as you choose.</SheetDescription>
          </SheetHeader>
          <div className="space-y-6 p-4">
            {filters.map((f) => (
              <div key={f.key} className="space-y-2">
                <Label className="text-sm font-medium">{f.label}</Label>
                <MultiSelect
                  label={f.label}
                  options={f.options}
                  value={values[f.key] ?? []}
                  onChange={(next) =>
                    onChange({ ...values, [f.key]: f.single ? next.slice(-1) : next })
                  }
                  placeholder={`Search ${f.label.toLowerCase()}…`}
                />
              </div>
            ))}
          </div>
          <div className="sticky bottom-0 mt-auto border-t bg-background p-4">
            <Button className="min-h-11 w-full" onClick={() => setOpen(false)}>
              Show results
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

const COLUMNS_EVENT = 'lga-columns';
const subscribeColumns = (cb: () => void) => {
  window.addEventListener('storage', cb);
  window.addEventListener(COLUMNS_EVENT, cb);
  return () => {
    window.removeEventListener('storage', cb);
    window.removeEventListener(COLUMNS_EVENT, cb);
  };
};

/** Column visibility (PRD DISC-05 AC1), kept per grid in this browser. */
export function useColumnVisibility(grid: string) {
  const key = `lga.columns.${grid}`;
  const raw = useSyncExternalStore(
    subscribeColumns,
    () => window.localStorage.getItem(key),
    () => null,
  );
  const hidden = useMemo(() => {
    try {
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : []);
    } catch {
      return new Set<string>();
    }
  }, [raw]);
  const toggle = (column: string) => {
    const next = new Set(hidden);
    if (next.has(column)) next.delete(column);
    else next.add(column);
    window.localStorage.setItem(key, JSON.stringify([...next]));
    window.dispatchEvent(new Event(COLUMNS_EVENT));
  };
  return { hidden, toggle };
}

export function ColumnsMenu<T>({
  columns,
  visibility,
}: {
  columns: Column<T>[];
  visibility: ReturnType<typeof useColumnVisibility>;
}) {
  // The first column (the record's name) always shows.
  const optional = columns.slice(1);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" className="hidden min-h-9 sm:inline-flex">
          <Columns3 aria-hidden /> Columns
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Show columns</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {optional.map((c) => (
          <DropdownMenuItem
            key={c.key}
            role="menuitemcheckbox"
            aria-checked={!visibility.hidden.has(c.key)}
            onSelect={(e) => {
              e.preventDefault();
              visibility.toggle(c.key);
            }}
          >
            <Checkbox
              tabIndex={-1}
              aria-hidden
              readOnly
              checked={!visibility.hidden.has(c.key)}
              className="pointer-events-none"
            />
            {c.header}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ------------------------------------------------------------------ export

const fileNameOf = (disposition: string | null) =>
  /filename="([^"]+)"/.exec(disposition ?? '')?.[1] ?? 'contacts.csv';

/**
 * Contacts CSV (Owner/Admin, ADR-0049): asks for the password when the session has not been
 * re-authenticated recently, then downloads the file the API streams. Members do not see it.
 */
export function ExportContactsButton({
  filters,
}: {
  filters: Record<string, string[] | string | undefined>;
}) {
  const { base } = useWorkspace();
  const canExport = useCan('contacts.export');
  const [reauth, setReauth] = useState(false);
  const [pending, setPending] = useState(false);
  if (!canExport) return null;

  const run = async () => {
    setPending(true);
    try {
      const body = Object.fromEntries(
        Object.entries(filters).filter(
          ([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0),
        ),
      );
      const res = await fetch(`/api/v1${base}/contacts/export`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'lga-web' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const error = await ApiError.fromResponse(res);
        if (error.code === 'REAUTH_REQUIRED') {
          setReauth(true);
          return;
        }
        throw error;
      }
      const count = Number(res.headers.get('x-export-count') ?? '0');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = fileNameOf(res.headers.get('content-disposition'));
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast.success(`Exported ${plural(count, 'contact')}.`);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 sm:min-h-9"
        disabled={pending}
        onClick={() => void run()}
      >
        {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Download aria-hidden />}
        {pending ? 'Exporting…' : 'Export CSV'}
      </Button>
      <ReauthDialog open={reauth} onOpenChange={setReauth} onDone={() => void run()} />
    </>
  );
}

// ------------------------------------------------------------------ shared form bits

const NONE = '__none__';
const blank = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);
const nullable = (v: string | undefined) => (v && v.trim() ? v.trim() : null);

/** Every ICP version, for the grid's ICP filter (leads may belong to an older version). */
export function useIcpFilterOptions(): Option[] {
  const { base, membership } = useWorkspace();
  const query = useQuery({
    queryKey: ['ws', membership.workspace.id, 'icps'],
    queryFn: () => api(`${base}/icps`, IcpOverviewSchema),
  });
  return useMemo(
    () =>
      (query.data?.profiles ?? []).flatMap((p) =>
        p.icps.map((i) => ({
          value: i.id,
          label: `${i.name} · ${p.name}${i.status === 'ACTIVE' ? '' : ` (${humanize(i.status)})`}`,
        })),
      ),
    [query.data],
  );
}

/** Active ICPs, fetched only while a dialog that needs them is open. */
function useActiveIcps(enabled: boolean) {
  const { base, membership } = useWorkspace();
  const query = useQuery({
    queryKey: ['ws', membership.workspace.id, 'icps'],
    queryFn: () => api(`${base}/icps`, IcpOverviewSchema),
    enabled,
  });
  const icps = useMemo(
    () =>
      (query.data?.profiles ?? []).flatMap((p) =>
        p.icps
          .filter((i) => i.status === 'ACTIVE')
          .map((i) => ({ id: i.id, name: i.name, profileName: p.name })),
      ),
    [query.data],
  );
  return { icps, isPending: query.isPending };
}

function OptionSelect({
  id,
  value,
  onChange,
  options,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  options: readonly Option[];
  placeholder: string;
}) {
  return (
    <Select value={value || NONE} onValueChange={(v) => onChange(v === NONE ? '' : v)}>
      <SelectTrigger id={id} className="min-h-11 w-full sm:min-h-9">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NONE}>{placeholder}</SelectItem>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function LawfulBasisField({
  value,
  onChange,
  error,
}: {
  value: string;
  onChange: (v: LawfulBasis) => void;
  error?: string | undefined;
}) {
  return (
    <fieldset className="space-y-2" aria-describedby={error ? 'lawful-basis-error' : undefined}>
      <legend className="mb-2 text-sm font-medium">Lawful basis (required)</legend>
      {LAWFUL_BASIS_OPTIONS.map((o) => (
        <label
          key={o.value}
          className={cn(
            'flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm',
            value === o.value && 'border-brand bg-brand-soft/40',
          )}
        >
          <input
            type="radio"
            name="lawfulBasis"
            value={o.value}
            checked={value === o.value}
            onChange={() => onChange(o.value)}
            className="mt-0.5 size-5 shrink-0 accent-[var(--brand)] sm:size-4"
          />
          <span>
            <span className="block font-medium">{o.label}</span>
            <span className="block text-muted-foreground">{o.help}</span>
          </span>
        </label>
      ))}
      {error && (
        <p id="lawful-basis-error" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </fieldset>
  );
}

function limitOf(error: unknown) {
  if (error instanceof ApiError && error.code === 'QUOTA_EXCEEDED') {
    const limit = error.extensions.limit as { used?: number; limit?: number } | undefined;
    if (typeof limit?.used === 'number' && typeof limit.limit === 'number') return limit;
  }
  return null;
}

// ------------------------------------------------------------------ add contact

const contactForm = z
  .object({
    firstName: z.string().max(100),
    lastName: z.string().max(100),
    email: z.union([z.literal(''), z.email('Enter a valid business email address.').max(254)]),
    title: z.string().max(200),
    companyName: z.string().max(200),
    companyWebsite: z.string().max(300),
    linkedinUrl: z.union([
      z.literal(''),
      z
        .string()
        .max(300)
        .regex(/linkedin\.com\//i, 'Enter a LinkedIn profile URL.'),
    ]),
    country: z.string(),
    lawfulBasis: z.union([z.literal(''), z.enum(LAWFUL_BASES)]),
    icpId: z.string(),
  })
  .refine((v) => v.lawfulBasis !== '', {
    message: 'Choose the lawful basis for storing this contact.',
    path: ['lawfulBasis'],
  })
  .refine((v) => Boolean(v.email.trim() || (v.firstName.trim() && v.lastName.trim())), {
    message: 'Enter an email, or a first and last name.',
    path: ['email'],
  });
type ContactForm = z.infer<typeof contactForm>;

const CONTACT_FIELDS = [
  'firstName',
  'lastName',
  'email',
  'title',
  'companyName',
  'companyWebsite',
  'linkedinUrl',
  'country',
  'lawfulBasis',
  'icpId',
];

/** PRD DISC-06 AC1: one contact by hand; the lawful basis is required. */
export function AddContactButton() {
  const { base, href, membership } = useWorkspace();
  const canEdit = useCan('contacts.edit');
  const router = useRouter();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState<{ used: number; limit: number } | null>(null);
  const [key, setKey] = useState(idempotencyKey);
  const { icps } = useActiveIcps(open);
  const form = useForm<ContactForm>({
    resolver: zodResolver(contactForm),
    mode: 'onBlur',
    defaultValues: {
      firstName: '',
      lastName: '',
      email: '',
      title: '',
      companyName: '',
      companyWebsite: '',
      linkedinUrl: '',
      country: '',
      lawfulBasis: '',
      icpId: '',
    },
  });
  const [cCountry, cBasis, cIcp] = useWatch({
    control: form.control,
    name: ['country', 'lawfulBasis', 'icpId'],
  });
  if (!canEdit) return null;
  const errors = form.formState.errors;
  const country = countryOptions();
  return (
    <>
      <Button className="min-h-11 sm:min-h-9" onClick={() => setOpen(true)}>
        <Plus aria-hidden /> Add contact
      </Button>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) {
            form.reset();
            setLimit(null);
            setKey(idempotencyKey());
          }
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Add a contact</DialogTitle>
            <DialogDescription>
              Business contacts only. Personal addresses (Gmail, Outlook and similar) are not
              stored.
            </DialogDescription>
          </DialogHeader>
          <form
            method="post"
            noValidate
            className="space-y-4"
            onSubmit={form.handleSubmit(async (v) => {
              setLimit(null);
              try {
                const contact = await api(`${base}/contacts`, ContactDetailSchema, {
                  method: 'POST',
                  headers: { 'idempotency-key': key },
                  body: {
                    firstName: blank(v.firstName),
                    lastName: blank(v.lastName),
                    email: blank(v.email),
                    title: blank(v.title),
                    companyName: blank(v.companyName),
                    companyWebsite: blank(v.companyWebsite),
                    linkedinUrl: blank(v.linkedinUrl),
                    country: blank(v.country),
                    lawfulBasis: v.lawfulBasis,
                    icpId: blank(v.icpId),
                  },
                });
                toast.success('Contact added.');
                void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
                setOpen(false);
                form.reset();
                setKey(idempotencyKey());
                router.push(href(`contacts/${contact.id}`));
              } catch (error) {
                const reached = limitOf(error);
                if (reached) {
                  setLimit(reached as { used: number; limit: number });
                  return;
                }
                if (
                  error instanceof ApiError &&
                  error.status === 409 &&
                  error.extensions.contactId
                ) {
                  form.setError('email', {
                    message: 'This contact already exists in your workspace.',
                  });
                  return;
                }
                applyApiError(error, form.setError, CONTACT_FIELDS);
              }
            })}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="First name" error={errors.firstName?.message}>
                {(p) => <Input {...p} autoComplete="off" {...form.register('firstName')} />}
              </Field>
              <Field label="Last name" error={errors.lastName?.message}>
                {(p) => <Input {...p} autoComplete="off" {...form.register('lastName')} />}
              </Field>
            </div>
            <Field label="Business email" error={errors.email?.message}>
              {(p) => <Input {...p} type="email" autoComplete="off" {...form.register('email')} />}
            </Field>
            <Field label="Job title" error={errors.title?.message}>
              {(p) => <Input {...p} {...form.register('title')} />}
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Company" error={errors.companyName?.message}>
                {(p) => <Input {...p} {...form.register('companyName')} />}
              </Field>
              <Field
                label="Company website"
                error={errors.companyWebsite?.message}
                hint="Defaults to the email's domain."
              >
                {(p) => (
                  <Input {...p} placeholder="acme.com" {...form.register('companyWebsite')} />
                )}
              </Field>
            </div>
            <Field label="LinkedIn profile URL" error={errors.linkedinUrl?.message}>
              {(p) => <Input {...p} type="url" {...form.register('linkedinUrl')} />}
            </Field>
            <Field label="Country" error={errors.country?.message}>
              {(p) => (
                <OptionSelect
                  id={p.id}
                  value={cCountry}
                  onChange={(v) => form.setValue('country', v)}
                  options={country}
                  placeholder="Not set"
                />
              )}
            </Field>
            <LawfulBasisField
              value={cBasis}
              onChange={(v) => form.setValue('lawfulBasis', v, { shouldValidate: true })}
              error={errors.lawfulBasis?.message}
            />
            <Field
              label="Also add as a lead for an ICP (optional)"
              hint={icps.length === 0 ? 'No active ICP yet.' : undefined}
            >
              {(p) => (
                <OptionSelect
                  id={p.id}
                  value={cIcp}
                  onChange={(v) => form.setValue('icpId', v)}
                  options={icps.map((i) => ({
                    value: i.id,
                    label: `${i.name} · ${i.profileName}`,
                  }))}
                  placeholder="Contact only"
                />
              )}
            </Field>
            {limit && (
              <LimitReachedPanel
                label="Stored contacts"
                used={limit.used}
                limit={limit.limit}
                isOwner={membership.roleKey === 'OWNER'}
              />
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Adding…">
                Add contact
              </SubmitButton>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ------------------------------------------------------------------ add company

const companyForm = z.object({
  name: z.string().trim().min(1, 'Enter the company name.').max(200),
  website: z.string().trim().min(3, 'Enter a website or domain, for example acme.com.').max(300),
  industry: z.string(),
  employeeRange: z.string(),
  hqCountry: z.string(),
});
type CompanyForm = z.infer<typeof companyForm>;

export function AddCompanyButton() {
  const { base, href, membership } = useWorkspace();
  const canEdit = useCan('contacts.edit');
  const router = useRouter();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState(idempotencyKey);
  const form = useForm<CompanyForm>({
    resolver: zodResolver(companyForm),
    mode: 'onBlur',
    defaultValues: { name: '', website: '', industry: '', employeeRange: '', hqCountry: '' },
  });
  const facts = useWatch({ control: form.control });
  if (!canEdit) return null;
  const errors = form.formState.errors;
  return (
    <>
      <Button className="min-h-11 sm:min-h-9" onClick={() => setOpen(true)}>
        <Plus aria-hidden /> Add company
      </Button>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) {
            form.reset();
            setKey(idempotencyKey());
          }
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Add a company</DialogTitle>
            <DialogDescription>Companies are matched by their website domain.</DialogDescription>
          </DialogHeader>
          <form
            method="post"
            noValidate
            className="space-y-4"
            onSubmit={form.handleSubmit(async (v) => {
              try {
                const company = await api(`${base}/companies`, CompanyDetailSchema, {
                  method: 'POST',
                  headers: { 'idempotency-key': key },
                  body: {
                    name: v.name,
                    website: v.website,
                    industry: blank(v.industry),
                    employeeRange: blank(v.employeeRange),
                    hqCountry: blank(v.hqCountry),
                  },
                });
                toast.success('Company added.');
                void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
                setOpen(false);
                router.push(href(`companies/${company.id}`));
              } catch (error) {
                applyApiError(error, form.setError, ['name', 'website']);
              }
            })}
          >
            <Field label="Company name" error={errors.name?.message}>
              {(p) => <Input {...p} {...form.register('name')} />}
            </Field>
            <Field label="Website" error={errors.website?.message}>
              {(p) => <Input {...p} placeholder="acme.com" {...form.register('website')} />}
            </Field>
            <CompanyFacts
              values={{
                industry: facts.industry ?? '',
                employeeRange: facts.employeeRange ?? '',
                hqCountry: facts.hqCountry ?? '',
              }}
              onChange={(k, v) => form.setValue(k, v)}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Adding…">
                Add company
              </SubmitButton>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

function CompanyFacts({
  values,
  onChange,
}: {
  values: { industry: string; employeeRange: string; hqCountry: string };
  onChange: (key: 'industry' | 'employeeRange' | 'hqCountry', value: string) => void;
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-3">
      <Field label="Industry">
        {(p) => (
          <OptionSelect
            id={p.id}
            value={values.industry}
            onChange={(v) => onChange('industry', v)}
            options={industryOptions}
            placeholder="Not set"
          />
        )}
      </Field>
      <Field label="Employees">
        {(p) => (
          <OptionSelect
            id={p.id}
            value={values.employeeRange}
            onChange={(v) => onChange('employeeRange', v)}
            options={sizeOptions}
            placeholder="Not set"
          />
        )}
      </Field>
      <Field label="Headquarters">
        {(p) => (
          <OptionSelect
            id={p.id}
            value={values.hqCountry}
            onChange={(v) => onChange('hqCountry', v)}
            options={countryOptions()}
            placeholder="Not set"
          />
        )}
      </Field>
    </div>
  );
}

// ------------------------------------------------------------------ edit

function staleToast(router: ReturnType<typeof useRouter>) {
  toast.error('Someone else changed this record. The latest version is now shown.');
  router.refresh();
}

const editContactForm = z.object({
  firstName: z.string().max(100),
  lastName: z.string().max(100),
  email: z.union([z.literal(''), z.email('Enter a valid business email address.').max(254)]),
  title: z.string().max(200),
  linkedinUrl: z.union([
    z.literal(''),
    z
      .string()
      .max(300)
      .regex(/linkedin\.com\//i, 'Enter a LinkedIn profile URL.'),
  ]),
  country: z.string(),
});
type EditContactForm = z.infer<typeof editContactForm>;

/** DISC-06 AC1: edit contact fields (If-Match); each change is recorded as a manual source. */
export function EditContactDialog({
  contact,
  open,
  onOpenChange,
}: {
  contact: ContactDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { base } = useWorkspace();
  const router = useRouter();
  const initial: EditContactForm = {
    firstName: contact.firstName ?? '',
    lastName: contact.lastName ?? '',
    email: contact.email ?? '',
    title: contact.title ?? '',
    linkedinUrl: contact.linkedinUrl ?? '',
    country: contact.country ?? '',
  };
  const form = useForm<EditContactForm>({
    resolver: zodResolver(editContactForm),
    mode: 'onBlur',
    values: initial,
  });
  const editCountry = useWatch({ control: form.control, name: 'country' });
  const errors = form.formState.errors;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Edit contact</DialogTitle>
          <DialogDescription>
            Changed fields are recorded as entered by you, with today&apos;s date.
          </DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={form.handleSubmit(async (v) => {
            const changed = Object.fromEntries(
              (Object.keys(v) as Array<keyof EditContactForm>)
                .filter((k) => v[k].trim() !== initial[k])
                .map((k) => [k, nullable(v[k])]),
            );
            if (Object.keys(changed).length === 0) {
              onOpenChange(false);
              return;
            }
            try {
              await api(`${base}/contacts/${contact.id}`, ContactDetailSchema, {
                method: 'PATCH',
                headers: { 'if-match': `W/"${contact.rowVersion}"` },
                body: changed,
              });
              toast.success('Contact saved.');
              onOpenChange(false);
              router.refresh();
            } catch (error) {
              if (error instanceof ApiError && error.status === 412) {
                onOpenChange(false);
                staleToast(router);
                return;
              }
              applyApiError(error, form.setError, Object.keys(initial));
            }
          })}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="First name" error={errors.firstName?.message}>
              {(p) => <Input {...p} {...form.register('firstName')} />}
            </Field>
            <Field label="Last name" error={errors.lastName?.message}>
              {(p) => <Input {...p} {...form.register('lastName')} />}
            </Field>
          </div>
          <Field
            label="Business email"
            error={errors.email?.message}
            hint="A new address shows as unverified until it is checked."
          >
            {(p) => <Input {...p} type="email" {...form.register('email')} />}
          </Field>
          <Field label="Job title" error={errors.title?.message}>
            {(p) => <Input {...p} {...form.register('title')} />}
          </Field>
          <Field label="LinkedIn profile URL" error={errors.linkedinUrl?.message}>
            {(p) => <Input {...p} type="url" {...form.register('linkedinUrl')} />}
          </Field>
          <Field label="Country">
            {(p) => (
              <OptionSelect
                id={p.id}
                value={editCountry}
                onChange={(v) => form.setValue('country', v)}
                options={countryOptions()}
                placeholder="Not set"
              />
            )}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={form.formState.isSubmitting}>Save changes</SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const editCompanyForm = companyForm.extend({ description: z.string().max(2000) });
type EditCompanyForm = z.infer<typeof editCompanyForm>;

export function EditCompanyDialog({
  company,
  open,
  onOpenChange,
}: {
  company: CompanyDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { base } = useWorkspace();
  const router = useRouter();
  const initial: EditCompanyForm = {
    name: company.name,
    website: company.domain,
    industry: company.industry ?? '',
    employeeRange: company.employeeRange ?? '',
    hqCountry: company.hqCountry ?? '',
    description: company.description ?? '',
  };
  const form = useForm<EditCompanyForm>({
    resolver: zodResolver(editCompanyForm),
    mode: 'onBlur',
    values: initial,
  });
  const editFacts = useWatch({ control: form.control });
  const errors = form.formState.errors;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Edit company</DialogTitle>
          <DialogDescription>Changed fields are recorded as entered by you.</DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={form.handleSubmit(async (v) => {
            const changed: Record<string, string | null> = {};
            for (const k of Object.keys(v) as Array<keyof EditCompanyForm>) {
              if (v[k].trim() === initial[k]) continue;
              changed[k] = k === 'name' || k === 'website' ? v[k].trim() : nullable(v[k]);
            }
            if (Object.keys(changed).length === 0) {
              onOpenChange(false);
              return;
            }
            try {
              await api(`${base}/companies/${company.id}`, CompanyDetailSchema, {
                method: 'PATCH',
                headers: { 'if-match': `W/"${company.rowVersion}"` },
                body: changed,
              });
              toast.success('Company saved.');
              onOpenChange(false);
              router.refresh();
            } catch (error) {
              if (error instanceof ApiError && error.status === 412) {
                onOpenChange(false);
                staleToast(router);
                return;
              }
              applyApiError(error, form.setError, ['name', 'website', 'description']);
            }
          })}
        >
          <Field label="Company name" error={errors.name?.message}>
            {(p) => <Input {...p} {...form.register('name')} />}
          </Field>
          <Field label="Website" error={errors.website?.message}>
            {(p) => <Input {...p} {...form.register('website')} />}
          </Field>
          <CompanyFacts
            values={{
              industry: editFacts.industry ?? '',
              employeeRange: editFacts.employeeRange ?? '',
              hqCountry: editFacts.hqCountry ?? '',
            }}
            onChange={(k, val) => form.setValue(k, val)}
          />
          <Field label="Description" error={errors.description?.message}>
            {(p) => <Input {...p} {...form.register('description')} />}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={form.formState.isSubmitting}>Save changes</SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Actions on a contact or company page: edit, exclude / include, delete (Owners and Admins).
 * A deleted record goes to "Recently deleted" for 30 days.
 */
export function RecordActions({
  resource,
  id,
  name,
  excluded,
  onEdit,
}: {
  resource: 'contacts' | 'companies';
  id: string;
  name: string;
  excluded: boolean;
  onEdit: () => void;
}) {
  const { href } = useWorkspace();
  const router = useRouter();
  const canEdit = useCan('contacts.edit');
  const canDelete = useCan('contacts.delete');
  const [confirm, setConfirm] = useState(false);
  const bulk = useBulk(resource, () => undefined);
  if (!canEdit) return null;
  const noun = resource === 'contacts' ? 'contact' : 'company';
  return (
    <>
      <Button variant="outline" className="min-h-11 sm:min-h-9" onClick={onEdit}>
        <Pencil aria-hidden /> Edit
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            className="min-h-11 min-w-11 sm:min-h-9"
            aria-label="More actions"
          >
            <MoreHorizontal aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onSelect={() =>
              bulk.mutate(
                { action: excluded ? 'include' : 'exclude', ids: [id] },
                { onSuccess: () => router.refresh() },
              )
            }
          >
            {excluded ? 'Include again' : `Exclude ${noun}`}
          </DropdownMenuItem>
          {canDelete && (
            <DropdownMenuItem className="text-destructive-text" onSelect={() => setConfirm(true)}>
              Delete {noun}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Delete ${name}?`}
        consequence={
          resource === 'companies'
            ? 'The company and its contacts are hidden everywhere. You can restore them from "Recently deleted" for 30 days; after that they are deleted permanently.'
            : 'The contact is hidden everywhere. You can restore it from "Recently deleted" for 30 days; after that it is deleted permanently.'
        }
        confirmLabel={`Delete ${noun}`}
        pending={bulk.isPending}
        onConfirm={() =>
          bulk.mutate(
            { action: 'delete', ids: [id] },
            {
              onSuccess: () => {
                setConfirm(false);
                router.push(href(resource));
              },
            },
          )
        }
      />
    </>
  );
}

// ------------------------------------------------------------------ add to list

const NEW_LIST = '__new__';

/**
 * Owner decision 2026-12-03: from Contacts, pick a list (or create one) and an ICP; contacts
 * without a lead for that ICP get one. From Find Leads, leads are added directly.
 */
export function AddToListDialog({
  open,
  onOpenChange,
  target,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: { contactIds: string[] } | { leadIds: string[] };
  onDone: () => void;
}) {
  const { base, href, membership } = useWorkspace();
  const qc = useQueryClient();
  const lists = useQuery({
    queryKey: ['ws', membership.workspace.id, 'lead-lists'],
    queryFn: () => api(`${base}/lead-lists`, Page(LeadListItemSchema)),
    enabled: open,
  });
  const needsIcp = 'contactIds' in target;
  const { icps } = useActiveIcps(open && needsIcp);
  const [listId, setListId] = useState('');
  const [newName, setNewName] = useState('');
  const [icpId, setIcpId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const items = lists.data?.data ?? [];
  const creating = listId === NEW_LIST || (listId === '' && items.length === 0);
  const effectiveIcp = icpId || (icps.length === 1 ? icps[0]!.id : '');
  const count = 'contactIds' in target ? target.contactIds.length : target.leadIds.length;

  const add = useMutation({
    mutationFn: async (): Promise<{ result: AddListMembersResult; name: string }> => {
      let id = listId;
      let name = items.find((l) => l.id === listId)?.name ?? '';
      if (creating) {
        const created = await api(`${base}/lead-lists`, LeadListSchema, {
          method: 'POST',
          body: { name: newName.trim() },
        });
        id = created.id;
        name = created.name;
      }
      const result = await api(`${base}/lead-lists/${id}/members`, AddListMembersResultSchema, {
        method: 'POST',
        body: needsIcp ? { contactIds: target.contactIds, icpId: effectiveIcp } : target,
      });
      return { result, name };
    },
    onSuccess: ({ result, name }) => {
      const parts = [`${plural(result.added, 'lead')} added to ${name}.`];
      if (result.leadsCreated) parts.push(`${plural(result.leadsCreated, 'new lead')} created.`);
      if (result.alreadyInList) parts.push(`${result.alreadyInList} already in the list.`);
      if (result.skipped)
        parts.push(`${result.skipped} excluded, suppressed or deleted, not added.`);
      toast.success(parts.join(' '));
      void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
      onOpenChange(false);
      setListId('');
      setNewName('');
      onDone();
    },
    onError: (e) => setError(errorMessage(e)),
  });

  const valid =
    (creating ? newName.trim().length > 0 : Boolean(listId)) && (!needsIcp || effectiveIcp);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add {plural(count, needsIcp ? 'contact' : 'lead')} to a list</DialogTitle>
          <DialogDescription>
            Lists hold leads: a contact becomes a lead for the ICP you choose.
          </DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            if (valid) add.mutate();
          }}
        >
          <Field label="List">
            {(p) => (
              <Select value={creating ? NEW_LIST : listId} onValueChange={setListId}>
                <SelectTrigger id={p.id} className="min-h-11 w-full sm:min-h-9">
                  <SelectValue placeholder="Choose a list" />
                </SelectTrigger>
                <SelectContent>
                  {items.map((l) => (
                    <SelectItem key={l.id} value={l.id}>
                      {l.name} ({l.membersCount})
                    </SelectItem>
                  ))}
                  <SelectItem value={NEW_LIST}>New list…</SelectItem>
                </SelectContent>
              </Select>
            )}
          </Field>
          {creating && (
            <Field label="New list name">
              {(p) => (
                <Input
                  {...p}
                  maxLength={100}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
              )}
            </Field>
          )}
          {needsIcp &&
            (icps.length === 0 ? (
              <p className="rounded-md border bg-muted/50 p-3 text-sm text-muted-foreground">
                Activate an ICP first: contacts join lists as leads for an ICP.{' '}
                <Link className="underline" href={href('icp')}>
                  Open Project docs
                </Link>
              </p>
            ) : (
              <Field label="ICP" hint="Contacts without a lead for this ICP get one.">
                {(p) => (
                  <Select value={effectiveIcp} onValueChange={setIcpId}>
                    <SelectTrigger id={p.id} className="min-h-11 w-full sm:min-h-9">
                      <SelectValue placeholder="Choose an ICP" />
                    </SelectTrigger>
                    <SelectContent>
                      {icps.map((i) => (
                        <SelectItem key={i.id} value={i.id}>
                          {i.name} · {i.profileName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            ))}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={add.isPending} pendingLabel="Adding…" disabled={!valid}>
              <ListChecks aria-hidden /> Add to list
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Country code list for filters (same names as the ICP editor). */
export const countryFilterOptions = (): Option[] =>
  countryOptions().filter((o) => (COUNTRY_CODES as readonly string[]).includes(o.value));
