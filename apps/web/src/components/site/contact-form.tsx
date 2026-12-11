'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { Button } from '@lga/ui/components/button';
import { Input } from '@lga/ui/components/input';
import { cn } from '@lga/ui/lib/utils';
import { Check, Copy, MailCheck } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { Field, SubmitButton } from '@/components/forms';
import { CONTACT_TOPICS, type ContactTopic } from './site-config';
import { buildMailto } from './site-lib';

const TOPIC_VALUES = CONTACT_TOPICS.map((t) => t.value) as [ContactTopic, ...ContactTopic[]];

const ContactSchema = z.object({
  name: z.string().trim().min(1, 'Enter your name.').max(120, 'Use 120 characters or fewer.'),
  email: z.email('Enter a valid email address.').max(254),
  company: z.string().trim().max(160, 'Use 160 characters or fewer.').optional(),
  topic: z.enum(TOPIC_VALUES, 'Choose a topic.'),
  message: z
    .string()
    .trim()
    .min(10, 'Write at least 10 characters.')
    .max(1_500, 'Keep it under 1,500 characters so your email app can open it.'),
});
type ContactValues = z.infer<typeof ContactSchema>;

const textareaClass =
  'flex min-h-36 w-full rounded-md border border-input bg-transparent px-3 py-2 text-base shadow-xs transition-[color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 md:text-sm';

/**
 * Contact form with no backend: it validates, then opens the visitor's email app with the
 * message written (a `mailto:` link). Nothing is stored or sent by us.
 */
export function ContactForm() {
  const form = useForm<ContactValues>({
    resolver: zodResolver(ContactSchema),
    mode: 'onTouched',
    defaultValues: { name: '', email: '', company: '', topic: 'sales', message: '' },
  });
  const [opened, setOpened] = useState<{ to: string; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const errors = form.formState.errors;

  const submit = form.handleSubmit((values) => {
    const topic = CONTACT_TOPICS.find((t) => t.value === values.topic)!;
    const href = buildMailto({ ...values, to: topic.to, subject: topic.label });
    setOpened({
      to: topic.to,
      text: `${values.message}\n\n--\n${values.name}\n${values.email}${values.company ? `\n${values.company}` : ''}`,
    });
    // A mailto link leaves the page untouched: the email app opens and this tab stays.
    window.location.assign(href);
  });

  const copy = async () => {
    if (!opened) return;
    try {
      await navigator.clipboard.writeText(opened.text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  if (opened) {
    return (
      <div
        role="status"
        className="mk-pop flex flex-col items-start gap-5 rounded-2xl border bg-card p-6 shadow-sm sm:p-8"
      >
        <span className="flex size-12 items-center justify-center rounded-full bg-brand/15 text-brand-text">
          <MailCheck className="size-6" aria-hidden />
        </span>
        <div className="space-y-2">
          <h2 className="text-xl font-semibold">Your email is ready to send</h2>
          <p className="text-sm leading-relaxed text-muted-foreground">
            Your email app should have opened with the message filled in. Press send there. If
            nothing opened, copy the message and email it to{' '}
            <a
              href={`mailto:${opened.to}`}
              className="font-medium text-foreground underline underline-offset-4"
            >
              {opened.to}
            </a>
            .
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={copy}>
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
            {copied ? 'Copied' : 'Copy the message'}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setOpened(null);
              setCopied(false);
            }}
          >
            Edit the message
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form
      method="post"
      noValidate
      onSubmit={submit}
      aria-label="Contact"
      className="space-y-5 rounded-2xl border bg-card p-6 shadow-sm sm:p-8"
    >
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Name" error={errors.name?.message}>
          {(p) => <Input {...p} autoComplete="name" {...form.register('name')} />}
        </Field>
        <Field label="Work email" error={errors.email?.message}>
          {(p) => <Input {...p} type="email" autoComplete="email" {...form.register('email')} />}
        </Field>
      </div>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Company (optional)" error={errors.company?.message}>
          {(p) => <Input {...p} autoComplete="organization" {...form.register('company')} />}
        </Field>
        <Field label="Topic" error={errors.topic?.message}>
          {(p) => (
            <select
              {...p}
              {...form.register('topic')}
              className={cn(
                'flex h-11 w-full rounded-md border border-input bg-transparent px-3 text-base shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:h-9 md:text-sm',
                'dark:bg-input/30',
              )}
            >
              {CONTACT_TOPICS.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <Field
        label="Message"
        error={errors.message?.message}
        hint="Please leave out passwords, keys and details about the people you prospect."
      >
        {(p) => (
          <textarea {...p} rows={6} className={textareaClass} {...form.register('message')} />
        )}
      </Field>
      <div className="flex flex-col-reverse items-start gap-4 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-muted-foreground">
          Opens your email app with the message written. Nothing is stored on our side.
        </p>
        <SubmitButton pending={false} className="w-full rounded-full px-6 sm:w-auto">
          Write the email
        </SubmitButton>
      </div>
    </form>
  );
}
