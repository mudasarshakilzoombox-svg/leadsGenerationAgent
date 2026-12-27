import type { ReactNode } from 'react';

/** Opening block of an inner public page: eyebrow, h1 and one paragraph, entering once. */
export function PageHero({
  eyebrow,
  title,
  text,
  children,
}: {
  eyebrow: string;
  title: string;
  text?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="relative isolate overflow-hidden">
      <div
        aria-hidden
        className="absolute inset-x-0 top-0 -z-10 h-[28rem] bg-[radial-gradient(ellipse_60%_60%_at_50%_0%,color-mix(in_oklch,var(--brand)_14%,transparent),transparent_70%)]"
      />
      <div className="mx-auto max-w-3xl px-5 pt-36 pb-16 text-center sm:px-8 sm:pt-40">
        <p className="mk-rise text-sm font-medium text-brand-text">{eyebrow}</p>
        <h1
          className="mk-rise mt-4 text-4xl leading-[1.08] font-semibold tracking-[-0.035em] text-balance sm:text-5xl lg:text-6xl"
          style={{ ['--mk-delay' as string]: '70ms' }}
        >
          {title}
        </h1>
        {text && (
          <p
            className="mk-rise mx-auto mt-5 max-w-2xl text-base leading-relaxed text-muted-foreground text-pretty sm:text-lg"
            style={{ ['--mk-delay' as string]: '140ms' }}
          >
            {text}
          </p>
        )}
        {children}
      </div>
    </section>
  );
}
