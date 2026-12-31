import { Info } from 'lucide-react';
import type { ReactNode } from 'react';
import { PageHero } from './page-hero';

export interface LegalSection {
  id: string;
  title: string;
  body: ReactNode;
}

/** Plain-language policy page: a summary note, a sticky contents list and numbered sections. */
export function LegalPage({
  eyebrow,
  title,
  intro,
  updated,
  note,
  sections,
}: {
  eyebrow: string;
  title: string;
  intro: string;
  updated: string;
  note?: ReactNode;
  sections: LegalSection[];
}) {
  return (
    <>
      <PageHero eyebrow={eyebrow} title={title} text={intro}>
        <p
          className="mk-rise mt-6 text-sm text-muted-foreground"
          style={{ ['--mk-delay' as string]: '200ms' }}
        >
          Last updated {updated}
        </p>
      </PageHero>
      <div className="mx-auto grid grid-cols-1 max-w-6xl gap-12 px-5 pb-24 sm:px-8 lg:grid-cols-[14rem_1fr]">
        <nav aria-label="On this page" className="hidden lg:block">
          <div className="sticky top-24">
            <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
              On this page
            </p>
            <ol className="mt-3 space-y-1 border-l text-sm">
              {sections.map((s) => (
                <li key={s.id}>
                  <a
                    href={`#${s.id}`}
                    className="-ml-px flex min-h-8 items-center border-l border-transparent pl-4 text-muted-foreground transition-colors hover:border-foreground hover:text-foreground"
                  >
                    {s.title}
                  </a>
                </li>
              ))}
            </ol>
          </div>
        </nav>
        <article className="min-w-0">
          {note && (
            <div className="mb-10 flex gap-3 rounded-2xl border bg-muted/50 p-5 text-sm leading-relaxed">
              <Info className="mt-0.5 size-4 shrink-0 text-brand-text" aria-hidden />
              <div>{note}</div>
            </div>
          )}
          <div className="space-y-12">
            {sections.map((s, i) => (
              <section key={s.id} id={s.id} className="scroll-mt-24">
                <h2 className="flex items-baseline gap-3 text-xl font-semibold tracking-tight sm:text-2xl">
                  <span className="font-mono text-sm text-muted-foreground">
                    {String(i + 1).padStart(2, '0')}
                  </span>
                  {s.title}
                </h2>
                <div className="mt-4 space-y-4 text-[0.9375rem] leading-relaxed text-muted-foreground [&_li]:pl-1 [&_strong]:font-medium [&_strong]:text-foreground [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-5 [&_a]:font-medium [&_a]:text-foreground [&_a]:underline [&_a]:underline-offset-4">
                  {s.body}
                </div>
              </section>
            ))}
          </div>
        </article>
      </div>
    </>
  );
}
