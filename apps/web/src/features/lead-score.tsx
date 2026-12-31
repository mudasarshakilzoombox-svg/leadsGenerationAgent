'use client';

import {
  type LeadItem,
  type ReasonOutcome,
  type ScoreReason,
  TIER_THRESHOLDS,
  type Tier,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@lga/ui/components/tooltip';
import { cn } from '@lga/ui/lib/utils';
import { Check, Loader2, Minus, X } from 'lucide-react';
import { ScoreBadge } from '@/components/data';

export const TIER_RANGE: Record<Tier, string> = {
  A: `${TIER_THRESHOLDS.A}–100`,
  B: `${TIER_THRESHOLDS.B}–${TIER_THRESHOLDS.A - 1}`,
  C: `${TIER_THRESHOLDS.C}–${TIER_THRESHOLDS.B - 1}`,
  D: `0–${TIER_THRESHOLDS.C - 1}`,
};

const OUTCOME: Record<ReasonOutcome, { icon: typeof Check; className: string; label: string }> = {
  MATCH: { icon: Check, className: 'text-success-text', label: 'Matches' },
  PARTIAL: { icon: Minus, className: 'text-warning-text', label: 'Partly' },
  UNKNOWN: { icon: Minus, className: 'text-muted-foreground', label: 'Unknown' },
  MISS: { icon: X, className: 'text-destructive-text', label: 'Does not match' },
};

export function ReasonLine({ reason }: { reason: ScoreReason }) {
  const o = OUTCOME[reason.outcome];
  const Icon = o.icon;
  return (
    <li className="flex items-start gap-2 text-sm">
      <Icon className={cn('mt-0.5 size-4 shrink-0', o.className)} aria-hidden />
      <span>
        <span className="sr-only">{o.label}: </span>
        {reason.text}
      </span>
    </li>
  );
}

// ------------------------------------------------------------------ grid cell

/** Score, tier and flags for the leads grids; the top reasons on hover or focus (SCO-02). */
export function LeadScoreCell({ lead }: { lead: LeadItem }) {
  const flags = (
    <>
      {lead.stage === 'DISQUALIFIED' && (
        <Badge variant="outline" className="text-destructive-text">
          Disqualified
        </Badge>
      )}
      {lead.stage === 'NOT_INTERESTED' && <Badge variant="outline">Not interested</Badge>}
      {lead.tierOverridden && <Badge variant="outline">Overridden</Badge>}
      {lead.scoringPending && !lead.tier && (
        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin" aria-hidden /> Scoring…
        </span>
      )}
    </>
  );
  const badge = <ScoreBadge tier={lead.tier} score={lead.score} />;
  if (lead.topReasons.length === 0) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {lead.scoringPending && !lead.tier ? null : badge}
        {flags}
      </span>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="tap rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            onClick={(e) => e.stopPropagation()}
          >
            {badge}
            {/* The visible score stays part of the accessible name (WCAG 2.5.3). */}
            <span className="sr-only">{`: ${lead.topReasons.map((r) => r.text).join('; ')}`}</span>
          </button>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          <ul className="space-y-1">
            {lead.topReasons.map((r) => (
              <li key={`${r.component}-${r.code}`}>
                {r.outcome === 'MATCH' ? '✓' : '✗'} {r.text}
              </li>
            ))}
          </ul>
        </TooltipContent>
      </Tooltip>
      {flags}
    </span>
  );
}
