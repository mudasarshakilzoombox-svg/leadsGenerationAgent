'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

// Radix gives the focus back only to a dialog's own trigger. Most of our dialogs are opened by
// state, from a button or a menu item, so without this the focus is lost when they close
// (WCAG 2.4.3).

const inMenu = (e: Element) => e.closest('[role=menu],[role=listbox]') !== null;

/** The last focused control outside a menu: a menu item is gone by the time its dialog closes. */
let lastControl: HTMLElement | null = null;
if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (event) => {
    if (event.target instanceof HTMLElement && !inMenu(event.target)) lastControl = event.target;
  });
}

function openerNow(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body && !inMenu(active)
    ? active
    : lastControl;
}

/** Rendered inside the content, so it looks once per opening and before the focus moves in. */
export function RememberOpener({ remember }: { remember: (opener: HTMLElement | null) => void }) {
  const [opener] = useState(() => (typeof document === 'undefined' ? null : openerNow()));
  useEffect(() => remember(opener), [opener, remember]);
  return null;
}

/** `onCloseAutoFocus` for a dialog or sheet; a caller's own handler comes first. */
export function useReturnFocus(onCloseAutoFocus?: (event: Event) => void) {
  const opener = useRef<HTMLElement | null>(null);
  const remember = useCallback((element: HTMLElement | null) => {
    opener.current = element;
  }, []);
  return {
    remember,
    onCloseAutoFocus: (event: Event) => {
      onCloseAutoFocus?.(event);
      if (event.defaultPrevented || !opener.current?.isConnected) return;
      event.preventDefault();
      opener.current.focus();
    },
  };
}
