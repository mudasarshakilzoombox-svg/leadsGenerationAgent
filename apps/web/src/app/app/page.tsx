import { redirect } from 'next/navigation';
import { getSessionOrNull, homePath } from '@/lib/auth/session';

/**
 * App entry (`/app`): signed-in users go to their workspace, everyone else signs in.
 * `/` is the public site; sign-in flows land here.
 */
export default async function AppEntryPage() {
  const session = await getSessionOrNull();
  redirect(session ? homePath(session) : '/login');
}
