'use client';

import { lazyDialog } from './lazy-dialog';

/** For what cannot be undone: the name has to be typed (PRD §9.1). Loads when it is opened. */
export const TypedConfirmDialog = lazyDialog(() =>
  import('./typed-confirm-form').then((m) => m.TypedConfirmDialog),
);
