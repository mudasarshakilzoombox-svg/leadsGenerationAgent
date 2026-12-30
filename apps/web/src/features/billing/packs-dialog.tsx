'use client';

import type { Billing, PackKey } from '@lga/contracts';
import { CREDIT_PACK_VALIDITY_MONTHS } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Loader2 } from 'lucide-react';
import { formatCredits } from '@/features/billing-credits';
import { formatMoney } from '@/lib/format';
import { useCheckout } from './shared';

/** One-off credit packs (BIL-04): paid plans only (owner decision 2026-12-30). */
export function PacksDialog({ packs, onClose }: { packs: Billing['packs']; onClose: () => void }) {
  const checkout = useCheckout();
  const busy = checkout.isPending || checkout.isSuccess;
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Buy credits</DialogTitle>
          <DialogDescription>
            Valid for {CREDIT_PACK_VALIDITY_MONTHS} months and used after your plan&apos;s monthly
            credits. Prices are before tax.
          </DialogDescription>
        </DialogHeader>
        <ul className="space-y-2">
          {packs.map((p) => (
            <li
              key={p.key}
              className="flex items-center justify-between gap-3 rounded-lg border p-3 text-sm"
            >
              <span>
                <span className="block font-medium">{formatCredits(p.credits)} credits</span>
                <span className="tabular text-muted-foreground">{formatMoney(p.priceCents)}</span>
              </span>
              <Button
                variant="outline"
                className="h-11 sm:h-9"
                disabled={busy}
                onClick={() => checkout.mutate({ kind: 'PACK', packKey: p.key as PackKey })}
              >
                {busy &&
                  checkout.variables?.kind === 'PACK' &&
                  checkout.variables.packKey === p.key && (
                    <Loader2 className="animate-spin" aria-hidden />
                  )}
                Buy
                <span className="sr-only"> {formatCredits(p.credits)} credits</span>
              </Button>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
