'use client';

import { useRef } from 'react';
import { useInView } from './motion';

/** Large lines that get a line drawn through them once, when the list scrolls into view. */
export function StrikeList({ items }: { items: readonly string[] }) {
  const ref = useRef<HTMLUListElement>(null);
  const inView = useInView(ref, { once: true, threshold: 0.4 });
  return (
    <ul ref={ref} className="space-y-4 sm:space-y-5">
      {items.map((item, i) => (
        <li
          key={item}
          className="text-2xl leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-4xl lg:text-5xl"
        >
          <span
            className="mk-strike box-decoration-clone text-muted-foreground"
            data-play={inView}
            style={{ ['--mk-delay' as string]: `${i * 220}ms` }}
          >
            {item}
          </span>
        </li>
      ))}
    </ul>
  );
}
