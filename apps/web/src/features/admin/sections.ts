// Pages of the Super Admin console (PRD SA-01 to SA-06, ADR-0071).
import {
  Building2,
  Eye,
  Gauge,
  KeyRound,
  type LucideIcon,
  OctagonPause,
  ScrollText,
  ShieldCheck,
} from 'lucide-react';

export interface AdminSection {
  slug: string;
  label: string;
  icon: LucideIcon;
  description: string;
}

export const ADMIN_SECTIONS: AdminSection[] = [
  {
    slug: 'workspaces',
    label: 'Workspaces',
    icon: Building2,
    description:
      'Every workspace with its plan, numbers and standing. Open one to change credits, limits or standing.',
  },
  {
    slug: 'standing',
    label: 'Standing',
    icon: ShieldCheck,
    description:
      'Workspaces that are not in good standing, with the last 7 days of sending behind the flag.',
  },
  {
    slug: 'kill-switches',
    label: 'Kill switches',
    icon: OctagonPause,
    description:
      'Stop sending, AI or a provider at once. Replies, unsubscribes and bounces keep working.',
  },
  {
    slug: 'support',
    label: 'Support access',
    icon: Eye,
    description:
      'Who looked into which workspace, when and why. The customer sees each visit in their audit log.',
  },
  {
    slug: 'health',
    label: 'System health',
    icon: Gauge,
    description: 'Services, queues, providers and AI spend. Refreshed every 15 seconds.',
  },
  {
    slug: 'audit',
    label: 'Platform audit log',
    icon: ScrollText,
    description: 'Every change made from this console or on the server, with the reason given.',
  },
  {
    slug: 'two-step',
    label: 'Two-step sign-in',
    icon: KeyRound,
    description: 'Your authenticator app and recovery codes.',
  },
];
