'use client';

import { TooltipProvider } from '@lga/ui/components/tooltip';
import type { ReactNode } from 'react';
import { DataProviders } from './data-providers';

/** Around the signed-in app and the console: data, toasts and tooltips. */
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <DataProviders>
      <TooltipProvider>{children}</TooltipProvider>
    </DataProviders>
  );
}
