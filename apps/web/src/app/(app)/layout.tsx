import type { ReactNode } from 'react';
import { AppProviders } from '@/lib/providers';

export default function SignedInLayout({ children }: { children: ReactNode }) {
  return <AppProviders>{children}</AppProviders>;
}
