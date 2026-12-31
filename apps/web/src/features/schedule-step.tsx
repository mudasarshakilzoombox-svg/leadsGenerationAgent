'use client';

// Campaign wizard (PRD CAM-01, CAM-02, CAM-03, CAM-06, CAM-07; ADR-0057). New campaigns start
// on Basics; once created, every step autosaves (800 ms debounce, If-Match on the campaign's row
// version). A concurrent change shows a reload prompt instead of overwriting. Review hosts the
// launch panel (drafts, launch checks, Launch or Submit for approval: P3.3, ADR-0058).
import { SendWindowSchema } from '@lga/contracts';
import { Checkbox } from '@lga/ui/components/checkbox';
import { Input } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useMemo, useState } from 'react';
import { Field } from '@/components/forms';
import { timeZones } from '@/lib/timezones';
import { toggleClass } from './campaign-basics';
import { Autosave, StepCard, DAYS } from './wizard-common';

// ------------------------------------------------------------------ 4 schedule

function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ScheduleStep({ auto }: { auto: Autosave }) {
  const { setup, queue } = auto;
  const [sendWindow, setSendWindow] = useState(setup.sendWindow);
  const [windowError, setWindowError] = useState<string>();
  const [startAt, setStartAt] = useState(toLocalInput(setup.startAt));
  const [cap, setCap] = useState(setup.dailyCap ? String(setup.dailyCap) : '');
  const zones = useMemo(() => timeZones(), []);

  const saveWindow = (next: typeof sendWindow) => {
    setSendWindow(next);
    const parsed = SendWindowSchema.safeParse(next);
    if (!parsed.success) return setWindowError(parsed.error.issues[0]?.message);
    setWindowError(undefined);
    queue({ sendWindow: parsed.data });
  };
  return (
    <StepCard
      title="Schedule"
      description="When emails go out. Delays between steps count in the recipient's time zone."
    >
      <div className="space-y-2">
        <p className="text-sm font-medium" id="days-label">
          Sending days
        </p>
        <div className="flex flex-wrap gap-2" role="group" aria-labelledby="days-label">
          {DAYS.map((day) => {
            const on = sendWindow.days.includes(day.value);
            return (
              <button
                key={day.value}
                type="button"
                aria-pressed={on}
                className={toggleClass(on)}
                onClick={() =>
                  saveWindow({
                    ...sendWindow,
                    days: on
                      ? sendWindow.days.filter((d) => d !== day.value)
                      : [...sendWindow.days, day.value].sort((a, b) => a - b),
                  })
                }
              >
                {day.label}
              </button>
            );
          })}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Field label="From">
          {(p) => (
            <Input
              {...p}
              type="time"
              step={900}
              value={sendWindow.start}
              onChange={(e) => saveWindow({ ...sendWindow, start: e.target.value })}
              className="h-11 sm:h-9"
            />
          )}
        </Field>
        <Field label="Until" error={windowError}>
          {(p) => (
            <Input
              {...p}
              type="time"
              step={900}
              value={sendWindow.end}
              onChange={(e) => saveWindow({ ...sendWindow, end: e.target.value })}
              className="h-11 sm:h-9"
            />
          )}
        </Field>
      </div>
      <div className="space-y-2">
        <p className="text-sm font-medium" id="tz-label">
          Time zone
        </p>
        <div className="flex flex-wrap gap-2" role="group" aria-labelledby="tz-label">
          <button
            type="button"
            aria-pressed={setup.timezoneMode === 'RECIPIENT'}
            className={toggleClass(setup.timezoneMode === 'RECIPIENT')}
            onClick={() => queue({ timezoneMode: 'RECIPIENT' }, 0)}
          >
            Each recipient&apos;s
          </button>
          <button
            type="button"
            aria-pressed={setup.timezoneMode === 'FIXED'}
            className={toggleClass(setup.timezoneMode === 'FIXED')}
            onClick={() =>
              queue(
                { timezoneMode: 'FIXED', timezone: setup.timezone ?? setup.workspaceTimezone },
                0,
              )
            }
          >
            One time zone
          </button>
        </div>
        <p className="text-xs text-muted-foreground">
          {setup.timezoneMode === 'RECIPIENT'
            ? `When a recipient's time zone is unknown, ${(setup.timezone ?? setup.workspaceTimezone).replaceAll('_', ' ')} is used.`
            : 'Every email follows this time zone.'}
        </p>
        {setup.timezoneMode === 'FIXED' && (
          <Select
            value={setup.timezone ?? setup.workspaceTimezone}
            onValueChange={(v) => queue({ timezone: v }, 0)}
          >
            <SelectTrigger aria-label="Campaign time zone" className="h-11 w-full sm:h-9 sm:w-80">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-h-72">
              {zones.map((z) => (
                <SelectItem key={z} value={z}>
                  {z.replaceAll('_', ' ')}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Start (optional)" hint="Leave empty to start as soon as it is launched.">
          {(p) => (
            <Input
              {...p}
              type="datetime-local"
              value={startAt}
              min={toLocalInput(new Date().toISOString())}
              onChange={(e) => {
                setStartAt(e.target.value);
                const d = e.target.value ? new Date(e.target.value) : null;
                if (!d) return queue({ startAt: null });
                if (!Number.isNaN(d.getTime()) && d.getTime() > Date.now())
                  queue({ startAt: d.toISOString() });
              }}
              className="h-11 sm:h-9"
            />
          )}
        </Field>
        <Field label="Daily cap (optional)" hint="At most this many emails a day for the campaign.">
          {(p) => (
            <Input
              {...p}
              type="number"
              inputMode="numeric"
              min={1}
              value={cap}
              onChange={(e) => {
                setCap(e.target.value);
                const n = Number(e.target.value);
                if (!e.target.value) queue({ dailyCap: null });
                else if (Number.isInteger(n) && n >= 1) queue({ dailyCap: n });
              }}
              className="h-11 sm:h-9"
            />
          )}
        </Field>
      </div>
      <label className="flex min-h-11 items-start gap-3" htmlFor="allow-catch-all">
        <Checkbox
          id="allow-catch-all"
          className="mt-0.5"
          checked={setup.allowCatchAll}
          onChange={(e) => queue({ allowCatchAll: e.target.checked }, 0)}
        />
        <span className="text-sm">
          <span className="font-medium">Include catch-all addresses</span>
          <span className="block text-muted-foreground">
            Their domain accepts every address, so delivery is less certain. Off by default.
          </span>
        </span>
      </label>
    </StepCard>
  );
}
