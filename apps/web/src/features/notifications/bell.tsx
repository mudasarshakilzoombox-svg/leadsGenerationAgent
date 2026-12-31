'use client';

// The notification bell (PRD NOT-01, ADR-0067): unread count, the list and mark as read. One
// sheet for every size; it fills the screen on phones.
import { Button } from '@lga/ui/components/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@lga/ui/components/sheet';
import { Bell } from 'lucide-react';
import dynamic from 'next/dynamic';
import { useState } from 'react';
import { CardSkeleton } from '@/components/states';
import { useUnreadNotifications } from './unread-notifications';

// Loaded when the bell is opened (JavaScript budget, ADR-0072).
const NotificationList = dynamic(
  () => import('./notification-list').then((m) => m.NotificationList),
  { ssr: false, loading: () => <CardSkeleton /> },
);

export function NotificationBell({
  labelClassName,
  className,
}: {
  /** Shows the word next to the icon where there is room; only read out without it. */
  labelClassName?: string;
  className?: string;
}) {
  const unread = useUnreadNotifications();
  const [open, setOpen] = useState(false);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        {/* Named by its content, "Notifications 3 unread": a label must repeat what is visible. */}
        <Button variant="ghost" className={className}>
          <span className={labelClassName ?? 'sr-only'}>Notifications</span>{' '}
          <span className="relative order-first">
            <Bell className="size-4" aria-hidden />
            {unread > 0 && (
              <span className="absolute -top-2 left-2 min-w-4 rounded-full bg-destructive px-1 text-center text-[0.625rem] leading-4 font-semibold text-white">
                {unread > 99 ? '99+' : unread}
                <span className="sr-only"> unread</span>
              </span>
            )}
          </span>
        </Button>
      </SheetTrigger>
      <SheetContent side="right" className="gap-0 max-sm:w-full max-sm:max-w-none">
        <SheetHeader className="border-b">
          <SheetTitle>Notifications</SheetTitle>
          <SheetDescription className="sr-only">
            What happened in this workspace, newest first.
          </SheetDescription>
        </SheetHeader>
        <NotificationList unread={unread} onClose={() => setOpen(false)} />
      </SheetContent>
    </Sheet>
  );
}
