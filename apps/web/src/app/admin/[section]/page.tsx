import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import type { ComponentType } from 'react';
import { PageHeader } from '@/components/data';
import { PlatformAuditView } from '@/features/admin/audit';
import { TwoStepView } from '@/features/admin/gate';
import { HealthView } from '@/features/admin/health';
import { KillSwitchesView } from '@/features/admin/kill-switches';
import { ADMIN_SECTIONS } from '@/features/admin/sections';
import { SupportSessionsView } from '@/features/admin/support';
import { WorkspacesView } from '@/features/admin/workspaces';

const FlaggedView = () => <WorkspacesView flagged />;
const VIEWS: Record<string, ComponentType> = {
  workspaces: WorkspacesView,
  standing: FlaggedView,
  'kill-switches': KillSwitchesView,
  support: SupportSessionsView,
  health: HealthView,
  audit: PlatformAuditView,
  'two-step': TwoStepView,
};

type Props = { params: Promise<{ section: string }> };
const find = async (params: Props['params']) => {
  const { section } = await params;
  return ADMIN_SECTIONS.find((s) => s.slug === section);
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: (await find(params))?.label ?? 'Not found' };
}

export default async function AdminSectionPage({ params }: Props) {
  const section = await find(params);
  const View = section && VIEWS[section.slug];
  if (!View) notFound();
  return (
    <div className="space-y-6">
      <PageHeader title={section.label} description={section.description} />
      <View />
    </div>
  );
}
