'use client';

import { ThemeProvider } from 'next-themes';
import type { ReactNode } from 'react';
import { SupportProvider } from './support';

/**
 * Around every page. Keep it small: the public pages load nothing else (JavaScript budget,
 * ADR-0072). What only the app needs goes into `AppProviders`.
 */
export function RootProviders({
  children,
  nonce,
  supportEmail,
}: {
  children: ReactNode;
  nonce?: string | undefined;
  supportEmail: string | null;
}) {
  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
      nonce={nonce}
    >
      <SupportProvider email={supportEmail}>{children}</SupportProvider>
    </ThemeProvider>
  );
}
