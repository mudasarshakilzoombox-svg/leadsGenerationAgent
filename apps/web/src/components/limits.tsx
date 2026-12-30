'use client';

import {
  BillingSchema,
  CONTACTS_WARN_PERCENT,
  type LimitInfo,
  LimitInfoSchema,
  type PlanLimitKey,
  usageLevel,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { useQuery } from '@tanstack/react-query';
import { Gauge } from 'lucide-react';
import Link from 'next/link';
import { api } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';

// Plan limits on screen (PRD §8.3, §9.1, ADR-0070). The API says which limit and how much is
// used; this file is the only place that says what to do about it.

interface LimitText {
  label: string;
  /** How to make room without paying. */
  free: string;
  /** Where to do that, inside the workspace. */
  manage: { label: string; path: string };
  /** Can be bought one by one on a paid plan. */
  addOn?: string;
}

const LIMITS: Record<PlanLimitKey, LimitText> = {
  seats: {
    label: 'Seat',
    free: 'cancel an open invitation or remove a member',
    manage: { label: 'Manage members', path: 'settings' },
    addOn: 'Add a seat',
  },
  mailboxes: {
    label: 'Mailbox',
    free: 'disconnect a mailbox you no longer use',
    manage: { label: 'Manage mailboxes', path: 'integrations' },
    addOn: 'Add a mailbox',
  },
  businessProfiles: {
    label: 'Business profile',
    free: 'archive a business you no longer work on',
    manage: { label: 'Manage businesses', path: 'business-profiles' },
  },
  contactsStored: {
    label: 'Stored contacts',
    free: 'delete contacts you no longer need',
    manage: { label: 'Manage contacts', path: 'contacts' },
  },
  activeCampaigns: {
    label: 'Active campaigns',
    free: 'pause or archive a campaign',
    manage: { label: 'See campaigns', path: 'campaigns' },
  },
};

const count = (n: number) => n.toLocaleString('en-US');

/** The limit a QUOTA_EXCEEDED answer carries; null for every other error. */
export function limitOfError(error: unknown): LimitInfo | null {
  if (!(error instanceof ApiError) || error.code !== 'QUOTA_EXCEEDED') return null;
  return LimitInfoSchema.safeParse(error.extensions.limit).data ?? null;
}

export function LimitReachedPanel({
  limit,
  onManagePage = false,
}: {
  limit: LimitInfo;
  /** The place to make room is this page (or behind this dialog): no link to it. */
  onManagePage?: boolean;
}) {
  const { membership, href } = useWorkspace();
  const text = LIMITS[limit.key];
  const isOwner = membership.roleKey === 'OWNER';
  const paid = membership.workspace.planKey !== 'trial';
  const buy = text.addOn && paid ? text.addOn : 'See plans';
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-lg border border-warning/40 bg-warning/5 p-5"
    >
      <div className="flex items-center gap-2 font-medium">
        <Gauge className="size-4 shrink-0 text-warning" aria-hidden />
        {text.label} limit reached ({count(limit.used)} of {count(limit.limit)})
      </div>
      <p className="text-sm text-muted-foreground">
        {isOwner
          ? `${text.addOn && paid ? `${text.addOn} or upgrade` : 'Upgrade your plan'}, or ${text.free}.`
          : `Ask your workspace Owner to upgrade the plan, or ${text.free}.`}
      </p>
      {(isOwner || !onManagePage) && (
        <div className="flex flex-col gap-2 sm:flex-row">
          {isOwner && (
            <Button asChild variant="outline" className="h-11 sm:h-9">
              <Link href={href('billing#plans')}>{buy}</Link>
            </Button>
          )}
          {!onManagePage && (
            <Button asChild variant="ghost" className="h-11 sm:h-9">
              <Link href={href(text.manage.path)}>{text.manage.label}</Link>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** From 90% of the stored contacts: a word before searches and imports stop adding any. */
export function ContactsLimitNotice({ onManagePage = false }: { onManagePage?: boolean }) {
  const { base, membership, href } = useWorkspace();
  const { data } = useQuery({
    queryKey: ['ws', membership.workspace.id, 'billing'],
    queryFn: () => api(`${base}/billing`, BillingSchema),
    staleTime: 60_000,
  });
  const contacts = data?.usage.contacts;
  if (!contacts || contacts.limit === null) return null;
  const level = usageLevel(contacts, CONTACTS_WARN_PERCENT);
  if (level === 'ok') return null;
  if (level === 'full') {
    return (
      <LimitReachedPanel
        limit={{ key: 'contactsStored', used: contacts.used, limit: contacts.limit }}
        onManagePage={onManagePage}
      />
    );
  }
  return (
    <div
      role="status"
      className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/5 p-4 text-sm sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="flex items-start gap-2">
        <Gauge className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
        <span>
          {count(contacts.used)} of {count(contacts.limit)} contacts stored. When it is full,
          searches and imports stop adding contacts.
        </span>
      </p>
      {membership.roleKey === 'OWNER' && (
        <Button asChild size="sm" variant="outline" className="h-11 shrink-0 sm:h-8">
          <Link href={href('billing#plans')}>See plans</Link>
        </Button>
      )}
    </div>
  );
}
