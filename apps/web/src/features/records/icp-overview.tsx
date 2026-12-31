'use client';

import { type IcpOverview } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Plus, Target } from 'lucide-react';
import Link from 'next/link';
import { PageHeader, StatusBadge } from '@/components/data';
import { EmptyState } from '@/components/states';
import { ProfileIcpsSection } from '../profile-icps';
import { useCan, useWorkspace } from '@/lib/workspace-context';

// ------------------------------------------------------------------ ICP builder

export function IcpView({ data }: { data: IcpOverview }) {
  const { href } = useWorkspace();
  const canEdit = useCan('business.edit');
  return (
    <div className="space-y-6">
      <PageHeader
        title="Project docs"
        description="What the agent knows about your business: your website analysis, offer and ideal customer profiles (ICPs)."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
              <Link href={href('business-profiles')}>All businesses</Link>
            </Button>
            {canEdit && (
              <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
                <Link href={href('business-profiles/new')}>
                  <Plus aria-hidden /> Add business
                </Link>
              </Button>
            )}
          </div>
        }
      />
      {data.profiles.length === 0 ? (
        <EmptyState
          icon={Target}
          title="Your business profiles will appear here"
          description="The guided setup adds your website, reviews what the agent learned and picks who you sell to. About 5 minutes."
          action={
            canEdit ? (
              <Button className="min-h-11 sm:min-h-9" asChild>
                <Link href={href('onboarding')}>Start guided setup</Link>
              </Button>
            ) : undefined
          }
        />
      ) : (
        data.profiles.map((p) => (
          <section key={p.id} className="space-y-3" aria-labelledby={`bp-${p.id}`}>
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={`bp-${p.id}`} className="text-base font-semibold">
                {p.name}
              </h2>
              <span className="text-sm text-muted-foreground">{p.domain}</span>
              <StatusBadge
                status={p.status}
                label={p.status === 'READY' ? 'Confirmed' : undefined}
              />
              <Button
                variant="outline"
                size="sm"
                className="min-h-11 sm:ml-auto sm:min-h-8"
                asChild
              >
                <Link href={href(`business-profiles/${p.id}`)}>
                  {p.status === 'DRAFT' ? 'Review profile' : 'Open profile'}
                </Link>
              </Button>
            </div>
            {p.summary && <p className="max-w-3xl text-sm text-muted-foreground">{p.summary}</p>}
            <ProfileIcpsSection profileId={p.id} profileStatus={p.status} />
          </section>
        ))
      )}
    </div>
  );
}
