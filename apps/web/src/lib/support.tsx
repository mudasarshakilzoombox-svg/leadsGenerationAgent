'use client';

// The support address (ADR-0072): one server setting, `SUPPORT_EMAIL`, handed to client
// components by the root layout. Null while it is not set: then no contact link is shown.
import { createContext, type ReactNode, use } from 'react';

const SupportContext = createContext<string | null>(null);

export function SupportProvider({
  email,
  children,
}: {
  email: string | null;
  children: ReactNode;
}) {
  return <SupportContext value={email}>{children}</SupportContext>;
}

export function useSupportEmail(): string | null {
  return use(SupportContext);
}
