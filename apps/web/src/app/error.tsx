'use client';

import { Button } from '@lga/ui/components/button';
import { useSupportEmail } from '@/lib/support';

/** Page-level error state (PRD §9.1): plain language, retry, reference for support. */
export default function ErrorPage({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  const support = useSupportEmail();
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center gap-4 px-4 text-center">
      <h1 className="text-xl font-semibold">Something went wrong</h1>
      <p className="text-muted-foreground">
        Please try again.
        {support && (
          <>
            {' '}
            If the problem continues, contact{' '}
            <a className="underline underline-offset-4" href={`mailto:${support}`}>
              support
            </a>
            .
          </>
        )}
      </p>
      {error.digest ? (
        <p className="font-mono text-xs text-muted-foreground">Reference: {error.digest}</p>
      ) : null}
      <Button onClick={retry}>Try again</Button>
    </main>
  );
}
