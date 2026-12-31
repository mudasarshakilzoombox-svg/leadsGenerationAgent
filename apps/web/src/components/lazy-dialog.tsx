'use client';

import dynamic from 'next/dynamic';
import { type ComponentType, useState } from 'react';
import { CardSkeleton } from './states';

/** What a tab or a wizard step shows while its code loads. */
export function StepLoading() {
  return <CardSkeleton className="h-40" />;
}

/**
 * A dialog whose code is loaded the first time it is opened, so that a page does not pay for
 * forms most visits never see (JavaScript budget, ADR-0072). It stays mounted afterwards, so
 * closing it animates and gives the focus back as usual. `isOpen` is for dialogs that are open
 * while they have a record instead of an `open` prop.
 */
export function lazyDialog<P extends object>(
  load: () => Promise<ComponentType<P>>,
  isOpen: (props: P) => boolean = (props) => (props as { open?: boolean }).open === true,
): ComponentType<P> {
  const Loaded = dynamic(load, { ssr: false }) as ComponentType<P>;
  return function LazyDialog(props: P) {
    const open = isOpen(props);
    const [used, setUsed] = useState(open);
    if (open && !used) setUsed(true);
    return used || open ? <Loaded {...props} /> : null;
  };
}
