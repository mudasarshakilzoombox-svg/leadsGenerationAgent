'use client';

import { StepLoading } from '@/components/lazy-dialog';
import dynamic from 'next/dynamic';
import { type WorkspaceDetail } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@lga/ui/components/tabs';
import { type LucideIcon, ScrollText, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { PageHeader } from '@/components/data';
import { WorkspaceSettings } from './workspace-settings';
import { Can, useWorkspace } from '@/lib/workspace-context';

// Not rendered on the server: its buttons would be there before the code that answers a click.
const ProfileTab = dynamic(() => import('./profile').then((m) => m.ProfileTab), {
  ssr: false,
  loading: StepLoading,
});
const SessionsTab = dynamic(() => import('./sessions-tab').then((m) => m.SessionsTab), {
  ssr: false,
  loading: StepLoading,
});
const TeamTab = dynamic(() => import('./team-tab').then((m) => m.TeamTab), {
  ssr: false,
  loading: StepLoading,
});

// ------------------------------------------------------------------ compliance link

/** Compliance (CMP-01/02, ADR-0051) and the audit log (CMP-06, ADR-0071) have their own pages. */
function PageCard({
  icon: Icon,
  title,
  description,
  path,
  action,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  path: string;
  action: string;
}) {
  const { href } = useWorkspace();
  return (
    <Card className="mb-6">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <Icon className="mt-0.5 size-5 shrink-0 text-brand" aria-hidden />
          <div className="space-y-1">
            <CardTitle className="text-base">{title}</CardTitle>
            <CardDescription>{description}</CardDescription>
          </div>
        </div>
        <Button asChild variant="outline" className="min-h-11 sm:min-h-9">
          <Link href={href(path)}>{action}</Link>
        </Button>
      </CardHeader>
    </Card>
  );
}

// ------------------------------------------------------------------ page

const TABS = ['workspace', 'team', 'sessions', 'profile'] as const;
type Tab = (typeof TABS)[number];

export function SettingsView({ workspace }: { workspace: WorkspaceDetail }) {
  const pathname = usePathname();
  const search = useSearchParams();
  // Sessions and profile are personal: in support view they would be the admin's own.
  const personal = !useWorkspace().support;
  const tabs = personal ? TABS : TABS.slice(0, 2);
  const tab = (tabs as readonly string[]).includes(search.get('tab') ?? '')
    ? (search.get('tab') as Tab)
    : 'workspace';
  return (
    <div className="space-y-6">
      <PageHeader title="Settings" description="Workspace details, your team and your account." />
      <Tabs
        value={tab}
        onValueChange={(v) => window.history.replaceState(null, '', `${pathname}?tab=${v}`)}
      >
        <TabsList>
          <TabsTrigger value="workspace">Workspace</TabsTrigger>
          <TabsTrigger value="team">Team</TabsTrigger>
          {personal && (
            <>
              <TabsTrigger value="sessions">Sessions</TabsTrigger>
              <TabsTrigger value="profile">Profile</TabsTrigger>
            </>
          )}
        </TabsList>
        <TabsContent value="workspace">
          <Can permission="compliance.manage">
            <PageCard
              icon={ShieldCheck}
              title="Compliance"
              description="Suppression list, and the countries your outreach is allowed to reach."
              path="settings/compliance"
              action="Open compliance"
            />
          </Can>
          <Can permission="audit.view">
            <PageCard
              icon={ScrollText}
              title="Audit log"
              description="Who changed what in this workspace, and when our support looked in."
              path="settings/audit-log"
              action="Open audit log"
            />
          </Can>
          <WorkspaceSettings initial={workspace} />
        </TabsContent>
        <TabsContent value="team">
          <TeamTab />
        </TabsContent>
        <TabsContent value="sessions">
          <SessionsTab />
        </TabsContent>
        <TabsContent value="profile">
          <ProfileTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
