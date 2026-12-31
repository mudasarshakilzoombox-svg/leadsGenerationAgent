import Link from 'next/link';
import { serverEnv } from '@/env';

/** The contact address in running text, or a link to the contact page while none is set. */
export function ContactLink() {
  const email = serverEnv.SUPPORT_EMAIL;
  return email ? (
    <a href={`mailto:${email}`}>{email}</a>
  ) : (
    <Link href="/contact">contact page</Link>
  );
}
