'use client';

// Which notifications are also emailed, for this member in this workspace (PRD NOT-02).
import {
  ALWAYS_EMAIL_TYPES,
  NOTIFICATION_CATALOG,
  type NotificationPreferences,
  NotificationPreferencesSchema,
  OPTIONAL_EMAIL_TYPES,
  type UpdateNotificationPreferences,
} from '@lga/contracts';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Checkbox } from '@lga/ui/components/checkbox';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, Lock } from 'lucide-react';
import { useId } from 'react';
import { toast } from 'sonner';
import { CardSkeleton, ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';

export function NotificationPreferencesCard() {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  const key = ['ws', membership.workspace.id, 'notification-preferences'];
  const prefs = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/notification-preferences`, NotificationPreferencesSchema),
  });
  const save = useMutation({
    mutationFn: (body: UpdateNotificationPreferences) =>
      api(`${base}/notification-preferences`, NotificationPreferencesSchema, {
        method: 'PATCH',
        body,
      }),
    // Shown at once, taken back when the server says no.
    onMutate: async (body) => {
      await qc.cancelQueries({ queryKey: key });
      const before = qc.getQueryData<NotificationPreferences>(key);
      if (before)
        qc.setQueryData<NotificationPreferences>(key, {
          dailyDigest: body.dailyDigest ?? before.dailyDigest,
          emails: { ...before.emails, ...body.emails },
        });
      return before;
    },
    onSuccess: () => toast.success('Notification settings saved.'),
    onError: (e, _body, before) => {
      if (before) qc.setQueryData(key, before);
      toast.error(errorMessage(e));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
  return (
    <Card id="notifications" className="scroll-mt-20 gap-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Bell className="size-4 text-muted-foreground" aria-hidden /> Email notifications
        </CardTitle>
        <CardDescription>
          What we email you about {membership.workspace.name}. The bell always shows everything.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {prefs.isPending ? (
          <CardSkeleton />
        ) : !prefs.data ? (
          <ErrorPanel error={prefs.error} onRetry={() => void prefs.refetch()} />
        ) : (
          <ul className="divide-y">
            <Choice
              label="Daily summary"
              description="At 7:00 in your time zone: the replies that still wait for an answer. No email when there are none."
              checked={prefs.data.dailyDigest}
              onChange={(dailyDigest) => save.mutate({ dailyDigest })}
            />
            {OPTIONAL_EMAIL_TYPES.map((type) => (
              <Choice
                key={type}
                {...NOTIFICATION_CATALOG[type]}
                checked={prefs.data.emails[type]}
                onChange={(on) => save.mutate({ emails: { [type]: on } })}
              />
            ))}
            {ALWAYS_EMAIL_TYPES.map((type) => (
              <Choice key={type} {...NOTIFICATION_CATALOG[type]} checked />
            ))}
          </ul>
        )}
        <p className="mt-3 flex items-start gap-2 text-xs text-muted-foreground">
          <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          Emails with a lock can&apos;t be turned off: your sending stops, or a teammate waits,
          until someone acts.
        </p>
      </CardContent>
    </Card>
  );
}

function Choice({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  /** Left out for the emails that are always sent. */
  onChange?: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <li>
      <label className="flex min-h-11 cursor-pointer items-start gap-3 py-3">
        <Checkbox
          className="mt-0.5"
          checked={checked}
          disabled={!onChange}
          aria-describedby={id}
          onChange={(e) => onChange?.(e.target.checked)}
        />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 text-sm font-medium">
            {label}
            {!onChange && <Lock className="size-3.5 text-muted-foreground" aria-hidden />}
          </span>
          <span id={id} className="block text-xs text-muted-foreground">
            {description}
            {!onChange && ' Always sent.'}
          </span>
        </span>
      </label>
    </li>
  );
}
