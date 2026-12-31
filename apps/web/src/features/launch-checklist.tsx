'use client';

import { LAUNCH_CHECK_LABELS, type LaunchCheck, LaunchCheckSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { cn } from '@lga/ui/lib/utils';
import { AlertTriangle, CheckCircle2, CircleAlert } from 'lucide-react';
import Link from 'next/link';
import { z } from 'zod';
import { LimitReachedPanel } from '@/components/limits';
import { ApiError } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';

export type WizardFix = 'leads' | 'senders' | 'sequence';

/** Fix target → a route, or a wizard step when the panel sits inside the wizard (APR-03 AC2). */
function useFixTarget(campaignId: string, onSelect?: (step: WizardFix) => void) {
  const { href } = useWorkspace();
  return (fix: LaunchCheck['fix']): { href?: string; step?: WizardFix } | null => {
    switch (fix) {
      case 'workspace-settings':
        return { href: href('settings') };
      case 'billing':
        return { href: href('billing') };
      case 'channels':
        return { href: href('integrations') };
      case 'campaigns':
        return { href: href('campaigns') };
      case 'campaign-review':
        return { href: href(`campaigns/${campaignId}/review`) };
      case 'campaign-leads':
      case 'campaign-senders':
      case 'campaign-sequence': {
        const step = fix.slice('campaign-'.length) as WizardFix;
        return onSelect ? { step } : { href: href(`campaigns/${campaignId}/edit?step=${step}`) };
      }
      default:
        return null;
    }
  };
}

/** The launch checklist (APR-03 AC1/AC2): every check with its status and a fix link. */
export function LaunchChecklist({
  checks,
  campaignId,
  onSelect,
}: {
  checks: LaunchCheck[];
  campaignId: string;
  onSelect?: (step: WizardFix) => void;
}) {
  const target = useFixTarget(campaignId, onSelect);
  return (
    <ul className="divide-y rounded-lg border" aria-label="Launch checks">
      {checks.map((c) => {
        const fix = c.status === 'PASS' ? null : target(c.fix);
        const Icon =
          c.status === 'PASS' ? CheckCircle2 : c.status === 'WARN' ? AlertTriangle : CircleAlert;
        return (
          <li key={c.id} className="space-y-3 p-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-start gap-2">
                <Icon
                  className={cn(
                    'mt-0.5 size-4 shrink-0',
                    c.status === 'PASS' && 'text-success-text',
                    c.status === 'WARN' && 'text-warning-text',
                    c.status === 'FAIL' && 'text-destructive-text',
                  )}
                  aria-hidden
                />
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {LAUNCH_CHECK_LABELS[c.id]}
                    <span className="sr-only">
                      :{' '}
                      {c.status === 'PASS' ? 'passed' : c.status === 'WARN' ? 'warning' : 'failed'}
                    </span>
                  </p>
                  {c.detail && !c.limit && (
                    <p className="text-sm break-words text-muted-foreground">{c.detail}</p>
                  )}
                </div>
              </div>
              {fix &&
                !c.limit &&
                (fix.step ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-11 shrink-0 sm:h-8"
                    onClick={() => onSelect?.(fix.step!)}
                  >
                    Fix
                  </Button>
                ) : (
                  <Button asChild variant="outline" size="sm" className="h-11 shrink-0 sm:h-8">
                    <Link href={fix.href!}>Fix</Link>
                  </Button>
                ))}
            </div>
            {c.limit && <LimitReachedPanel limit={c.limit} />}
          </li>
        );
      })}
    </ul>
  );
}

const ChecksErrorSchema = z.object({ checks: z.array(LaunchCheckSchema) });

/** The checks a 422 LAUNCH_CHECKS_FAILED carried, if any. */
export function failedChecks(error: unknown): LaunchCheck[] | null {
  if (!(error instanceof ApiError)) return null;
  const parsed = ChecksErrorSchema.safeParse(error.extensions);
  return parsed.success ? parsed.data.checks : null;
}
