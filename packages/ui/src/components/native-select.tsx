import type * as React from 'react';
import { cn } from '../lib/utils';

/**
 * The browser's own select, styled like our inputs. For long, plain lists (time zones): phones show
 * their picker, typing jumps to an entry, and it adds no JavaScript (ADR-0072).
 */
function NativeSelect({ className, ...props }: React.ComponentProps<'select'>) {
  return (
    <select
      data-slot="native-select"
      className={cn(
        'h-11 w-full min-w-0 rounded-md border border-control bg-background px-3 text-base text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive sm:h-9 sm:pointer-coarse:h-11 md:text-sm dark:bg-input/30 dark:[&>option]:bg-popover',
        className,
      )}
      {...props}
    />
  );
}

export { NativeSelect };
