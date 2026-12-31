'use client';

import { type LawfulBasis } from '@lga/contracts';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { cn } from '@lga/ui/lib/utils';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { z } from 'zod';
import { Field } from '@/components/forms';
import { type Option } from '@/components/multi-select';
import { countryOptions } from '@/lib/countries';
import { LAWFUL_BASIS_OPTIONS } from '../lawful-basis';
import { industryOptions, sizeOptions } from './filters';

// ------------------------------------------------------------------ shared form bits

const NONE = '__none__';
export const blank = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);
export const nullable = (v: string | undefined) => (v && v.trim() ? v.trim() : null);

export function OptionSelect({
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

export function LawfulBasisField({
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
        <p id="lawful-basis-error" className="text-sm text-destructive-text">
          {error}
        </p>
      )}
    </fieldset>
  );
}

// ------------------------------------------------------------------ add company

export const companyForm = z.object({
  name: z.string().trim().min(1, 'Enter the company name.').max(200),
  website: z.string().trim().min(3, 'Enter a website or domain, for example acme.com.').max(300),
  industry: z.string(),
  employeeRange: z.string(),
  hqCountry: z.string(),
});
export type CompanyForm = z.infer<typeof companyForm>;

export function CompanyFacts({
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

export function staleToast(router: ReturnType<typeof useRouter>) {
  toast.error('Someone else changed this record. The latest version is now shown.');
  router.refresh();
}
