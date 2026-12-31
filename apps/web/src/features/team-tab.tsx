'use client';

import { LocalTime } from '@/components/local-time';
import { lazyDialog } from '@/components/lazy-dialog';
import {
  ASSIGNABLE_ROLE_VALUES,
  type AssignableRole,
  type InvitationSummary,
  InvitationSummarySchema,
  type MemberSummary,
  MemberSummarySchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@lga/ui/components/dropdown-menu';
import { Avatar, AvatarFallback } from '@lga/ui/components/misc';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Crown,
  Loader2,
  LogOut,
  Mail,
  MoreHorizontal,
  RefreshCw,
  Trash2,
  UserPlus,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { StatusBadge } from '@/components/data';
import { ReauthDialog } from '@/components/reauth-dialog';
import { ConfirmDialog, ErrorPanel, PermissionPanel, TableSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatRelative, humanize, initials } from '@/lib/format';
import { useWorkspace } from '@/lib/workspace-context';
import { hardNavigate } from '@/lib/navigate';
import { useTeam } from './team-data';

const InviteDialog = lazyDialog(() => import('./team-invite').then((m) => m.InviteDialog));

function MemberRow({
  m,
  canManage,
  isSelf,
  onRemove,
  onTransfer,
}: {
  m: MemberSummary;
  canManage: boolean;
  isSelf: boolean;
  onRemove: () => void;
  onTransfer: () => void;
}) {
  const { base, membership } = useWorkspace();
  const queryClient = useQueryClient();
  const isOwnerViewer = membership.roleKey === 'OWNER';
  const changeRole = useMutation({
    mutationFn: (roleKey: AssignableRole) =>
      api(`${base}/members/${m.id}`, MemberSummarySchema, { method: 'PATCH', body: { roleKey } }),
    onSuccess: async (updated) => {
      toast.success(`${updated.name ?? updated.email} is now ${humanize(updated.roleKey)}`);
      await queryClient.invalidateQueries({ queryKey: ['ws', membership.workspace.id, 'members'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  return (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <Avatar className="size-9">
        <AvatarFallback>{initials(m.name, m.email[0]?.toUpperCase())}</AvatarFallback>
      </Avatar>
      {/* The role picker goes below the name on phones instead of squeezing it. */}
      <div className="min-w-0 flex-[1_1_7rem]">
        <p className="truncate text-sm font-medium">
          {m.name ?? m.email} {isSelf && <span className="text-muted-foreground">(you)</span>}
        </p>
        <p className="truncate text-xs text-muted-foreground">
          {m.email} · joined <LocalTime iso={m.joinedAt} />
        </p>
      </div>
      {m.roleKey === 'OWNER' ? (
        <span className="inline-flex items-center gap-1 text-sm font-medium">
          <Crown className="size-4 text-warning" aria-hidden /> Owner
        </span>
      ) : canManage && !isSelf ? (
        <Select
          value={m.roleKey}
          onValueChange={(v) => changeRole.mutate(v as AssignableRole)}
          disabled={changeRole.isPending}
        >
          <SelectTrigger className="w-36" aria-label={`Role for ${m.name ?? m.email}`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ASSIGNABLE_ROLE_VALUES.map((r) => (
              <SelectItem key={r} value={r}>
                {humanize(r)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <StatusBadge status={m.roleKey} label={humanize(m.roleKey)} />
      )}
      {m.roleKey !== 'OWNER' && (canManage || isSelf) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={`Actions for ${m.name ?? m.email}`}>
              <MoreHorizontal aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {isOwnerViewer && m.roleKey === 'ADMIN' && (
              <DropdownMenuItem onSelect={onTransfer}>
                <Crown aria-hidden /> Make Owner
              </DropdownMenuItem>
            )}
            <DropdownMenuItem variant="destructive" onSelect={onRemove}>
              {isSelf ? <LogOut aria-hidden /> : <Trash2 aria-hidden />}{' '}
              {isSelf ? 'Leave workspace' : 'Remove from workspace'}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}

function InvitationRow({ inv }: { inv: InvitationSummary }) {
  const { base, membership } = useWorkspace();
  const queryClient = useQueryClient();
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ['ws', membership.workspace.id, 'invitations'] });
  const resend = useMutation({
    mutationFn: () =>
      api(`${base}/invitations/${inv.id}/resend`, InvitationSummarySchema, { method: 'POST' }),
    onSuccess: async () => (toast.success(`Invitation sent again to ${inv.email}`), refresh()),
    onError: (e) => toast.error(errorMessage(e)),
  });
  const revoke = useMutation({
    mutationFn: () => api(`${base}/invitations/${inv.id}`, null, { method: 'DELETE' }),
    onSuccess: async () => (toast.success('Invitation revoked'), refresh()),
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <span className="flex size-9 items-center justify-center rounded-full bg-muted">
        <Mail className="size-4 text-muted-foreground" aria-hidden />
      </span>
      <div className="min-w-0 flex-[1_1_12rem]">
        <p className="truncate text-sm font-medium">{inv.email}</p>
        <p className="text-xs text-muted-foreground">
          {humanize(inv.roleKey)} ·{' '}
          {inv.status === 'EXPIRED' ? 'expired' : `expires ${formatRelative(inv.expiresAt)}`}
        </p>
      </div>
      <Button
        variant="outline"
        size="sm"
        onClick={() => resend.mutate()}
        disabled={resend.isPending}
      >
        {resend.isPending ? (
          <Loader2 className="animate-spin" aria-hidden />
        ) : (
          <RefreshCw aria-hidden />
        )}{' '}
        Resend
      </Button>
      <Button variant="ghost" size="sm" onClick={() => revoke.mutate()} disabled={revoke.isPending}>
        Revoke
      </Button>
    </li>
  );
}

export function TeamTab() {
  const { base, user, membership } = useWorkspace();
  const queryClient = useQueryClient();
  const { members, invitations, canManage, ws } = useTeam();
  const [inviteOpen, setInviteOpen] = useState(false);
  const [removing, setRemoving] = useState<MemberSummary | null>(null);
  const [transferTo, setTransferTo] = useState<MemberSummary | null>(null);
  const [reauthOpen, setReauthOpen] = useState(false);

  const remove = useMutation({
    mutationFn: (m: MemberSummary) => api(`${base}/members/${m.id}`, null, { method: 'DELETE' }),
    onSuccess: async (_v, m) => {
      setRemoving(null);
      if (m.userId === user.id) {
        toast.success(`You left ${membership.workspace.name}`);
        hardNavigate('/workspaces');
        return;
      }
      toast.success(
        `${m.name ?? m.email} was removed. Their mailboxes are paused and moved to the Owner.`,
      );
      await queryClient.invalidateQueries({ queryKey: ['ws', ws, 'members'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const transfer = useMutation({
    mutationFn: (m: MemberSummary) =>
      api(`${base}/transfer-ownership`, null, { method: 'POST', body: { memberId: m.id } }),
    onSuccess: () => {
      toast.success('Ownership transferred. You are now an Admin.');
      window.location.reload();
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === 'REAUTH_REQUIRED') {
        setReauthOpen(true);
        return;
      }
      setTransferTo(null);
      toast.error(errorMessage(e));
    },
  });

  return (
    <div className="space-y-6">
      <Card className="gap-2">
        <CardHeader className="flex flex-row items-start justify-between gap-2">
          <div className="space-y-1">
            <CardTitle className="text-base">Members</CardTitle>
            <CardDescription>Roles take effect on each person&apos;s next action.</CardDescription>
          </div>
          {canManage ? (
            <Button onClick={() => setInviteOpen(true)}>
              <UserPlus aria-hidden /> Invite
            </Button>
          ) : null}
        </CardHeader>
        <CardContent>
          {members.isPending ? (
            <TableSkeleton rows={3} columns={3} />
          ) : members.isError ? (
            <ErrorPanel error={members.error} onRetry={() => void members.refetch()} />
          ) : (
            <ul className="divide-y">
              {members.data.data.map((m) => (
                <MemberRow
                  key={m.id}
                  m={m}
                  canManage={canManage}
                  isSelf={m.userId === user.id}
                  onRemove={() => setRemoving(m)}
                  onTransfer={() => setTransferTo(m)}
                />
              ))}
            </ul>
          )}
          {canManage && members.data?.data.length === 1 && (
            <p className="pt-3 text-sm text-muted-foreground">
              It&apos;s only you so far. Invite your team to share the work.
            </p>
          )}
        </CardContent>
      </Card>
      {canManage ? (
        <Card className="gap-2">
          <CardHeader>
            <CardTitle className="text-base">Pending invitations</CardTitle>
            <CardDescription>Pending invitations count toward your seats.</CardDescription>
          </CardHeader>
          <CardContent>
            {invitations.isPending ? (
              <TableSkeleton rows={2} columns={3} />
            ) : invitations.isError ? (
              <ErrorPanel error={invitations.error} onRetry={() => void invitations.refetch()} />
            ) : invitations.data.data.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">No pending invitations.</p>
            ) : (
              <ul className="divide-y">
                {invitations.data.data.map((inv) => (
                  <InvitationRow key={inv.id} inv={inv} />
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      ) : (
        <PermissionPanel what="invitations" />
      )}
      <InviteDialog open={inviteOpen} onOpenChange={setInviteOpen} />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={
          removing?.userId === user.id
            ? `Leave ${membership.workspace.name}?`
            : `Remove ${removing?.name ?? removing?.email}?`
        }
        consequence={
          removing?.userId === user.id
            ? 'You will lose access to this workspace immediately. An Admin can invite you again.'
            : 'They lose access immediately. Their campaigns stay; their mailboxes are paused and reassigned to the Owner.'
        }
        confirmLabel={removing?.userId === user.id ? 'Leave workspace' : 'Remove member'}
        pending={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing)}
      />
      <ConfirmDialog
        open={transferTo !== null && !reauthOpen}
        onOpenChange={(o) => !o && setTransferTo(null)}
        title={`Make ${transferTo?.name ?? transferTo?.email} the Owner?`}
        consequence="They get full control including billing and deletion. You become an Admin. This can only be undone by the new Owner."
        confirmLabel="Transfer ownership"
        pending={transfer.isPending}
        onConfirm={() => transferTo && transfer.mutate(transferTo)}
      />
      <ReauthDialog
        open={reauthOpen}
        onOpenChange={setReauthOpen}
        onDone={() => transferTo && transfer.mutate(transferTo)}
      />
    </div>
  );
}
