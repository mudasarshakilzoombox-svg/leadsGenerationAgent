'use client';

// Quick start and lead refill (PRD CAM-13, CAM-14, ADR-0064). Quick start takes an active ICP to
// a Draft campaign: it estimates a lead search, then the API creates the campaign and a lead run
// that finds, checks, enrolls and writes step-1 drafts. The drafts wait for review. Lead refill
// keeps a running campaign supplied within a monthly credit cap.
import { StepLoading } from '@/components/lazy-dialog';
import dynamic from 'next/dynamic';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@lga/ui/components/tabs';
import { useRouter, useSearchParams } from 'next/navigation';
import { PageHeader } from '@/components/data';
import { useWorkspace } from '@/lib/workspace-context';
import { QuickStartForm } from './campaign-quick-start';

const NewCampaignView = dynamic(() => import('./new-campaign').then((m) => m.NewCampaignView), {
  loading: StepLoading,
});

// ------------------------------------------------------------------ new campaign

const MODES = [
  { key: 'quick', label: 'Quick start' },
  { key: 'step', label: 'Step by step' },
] as const;

/** `/campaigns/new`: Quick start (default) or the step-by-step wizard (`?mode=step`). */
export function NewCampaignTabs() {
  const { href } = useWorkspace();
  const router = useRouter();
  const params = useSearchParams();
  const mode = params.get('mode') === 'step' ? 'step' : 'quick';
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader
        title="New campaign"
        description={
          mode === 'quick'
            ? 'Pick an ICP and we prepare the campaign: leads found, checked, scored and drafted for your review.'
            : 'Pick who to target. Leads, senders, schedule and the sequence come next.'
        }
        back={{ href: href('campaigns'), label: 'Campaigns' }}
      />
      <Tabs
        value={mode}
        onValueChange={(v) =>
          router.replace(href(v === 'step' ? 'campaigns/new?mode=step' : 'campaigns/new'))
        }
      >
        <TabsList aria-label="How to create">
          {MODES.map((m) => (
            <TabsTrigger key={m.key} value={m.key}>
              {m.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="quick">
          <QuickStartForm />
        </TabsContent>
        <TabsContent value="step">
          <NewCampaignView embedded />
        </TabsContent>
      </Tabs>
    </div>
  );
}
