'use client';

import type * as React from 'react';
import { cn } from '../lib/utils';

/**
 * A native checkbox, styled (no dependency). `indeterminate` shows a partial selection, for
 * "select all on this page" headers.
 */
function Checkbox({
  className,
  indeterminate = false,
  ...props
}: Omit<React.ComponentProps<'input'>, 'type'> & { indeterminate?: boolean }) {
  return (
    <input
      type="checkbox"
      data-slot="checkbox"
      ref={(el) => {
        if (el) el.indeterminate = indeterminate;
      }}
      aria-checked={indeterminate ? 'mixed' : undefined}
      className={cn(
        'size-4 shrink-0 cursor-pointer rounded accent-primary disabled:cursor-not-allowed disabled:opacity-50',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        className,
      )}
      {...props}
    />
  );
}

export { Checkbox };
