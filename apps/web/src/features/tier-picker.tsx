'use client';

// Lead refill (PRD CAM-14, ADR-0064): a running campaign's leads are refilled within a monthly
// credit cap. Shared by the campaign page and the wizard's Leads step (If-Match on the campaign).
import { LEAD_RUN_TIERS, type LeadRunTier } from '@lga/contracts';
import { Checkbox } from '@lga/ui/components/checkbox';

const TIER_LABELS: Record<LeadRunTier, string> = {
  A: 'Tier A',
  B: 'Tier B',
  C: 'Tier C',
  D: 'Tier D',
  UNSCORED: 'Not scored',
};

// ------------------------------------------------------------------ tiers

export function TierPicker({
  value,
  onChange,
  disabled,
  legend,
}: {
  value: LeadRunTier[];
  onChange: (next: LeadRunTier[]) => void;
  disabled?: boolean;
  legend: string;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{legend}</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-1">
        {LEAD_RUN_TIERS.map((t) => {
          const id = `tier-${legend.replace(/\W+/g, '-')}-${t}`;
          const on = value.includes(t);
          return (
            <label key={t} htmlFor={id} className="flex min-h-11 items-center gap-2 text-sm">
              <Checkbox
                id={id}
                checked={on}
                disabled={disabled || (on && value.length === 1)}
                onChange={(e) =>
                  onChange(e.target.checked ? [...value, t] : value.filter((x) => x !== t))
                }
              />
              {TIER_LABELS[t]}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
