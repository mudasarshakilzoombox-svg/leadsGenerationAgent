'use client';

// PRD BIZ-01 to BIZ-03 (P1.1): add a business by its website, watch the analysis, review and edit
// the extracted profile, confirm it ("Looks right"). Profiles are "projects" (ADR-0036).
import { Button } from '@lga/ui/components/button';
import Link from 'next/link';

/** Link card used on Project docs to reach a profile's review page. */
export function ReviewProfileLink({ href }: { href: string }) {
  return (
    <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" asChild>
      <Link href={href}>Review profile</Link>
    </Button>
  );
}
