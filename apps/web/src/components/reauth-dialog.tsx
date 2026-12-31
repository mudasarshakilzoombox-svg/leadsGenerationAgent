'use client';

import { lazyDialog } from './lazy-dialog';

/** Step-up (08-authentication §7): asks for the password, then retries the action. */
export const ReauthDialog = lazyDialog(() => import('./reauth-form').then((m) => m.ReauthDialog));
