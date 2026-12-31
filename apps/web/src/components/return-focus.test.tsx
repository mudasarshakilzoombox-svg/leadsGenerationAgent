// @vitest-environment jsdom
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@lga/ui/components/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@lga/ui/components/dropdown-menu';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@lga/ui/components/sheet';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, it } from 'vitest';

afterEach(cleanup);

// WCAG 2.4.3: dialogs are opened by state here, so Radix has no trigger to go back to.

function Example({ kind }: { kind: 'dialog' | 'sheet' | 'menu' }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button>Before</button>
      {kind === 'menu' ? (
        <DropdownMenu>
          <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem onSelect={() => setOpen(true)}>Rename</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <button onClick={() => setOpen(true)}>Actions</button>
      )}
      {kind === 'sheet' ? (
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent>
            <SheetTitle>Rename</SheetTitle>
            <SheetDescription>Text</SheetDescription>
          </SheetContent>
        </Sheet>
      ) : (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent>
            <DialogTitle>Rename</DialogTitle>
            <DialogDescription>Text</DialogDescription>
            <input autoFocus aria-label="Name" />
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

it.each(['dialog', 'sheet', 'menu'] as const)(
  'gives the focus back to the button that opened it (%s)',
  async (kind) => {
    const user = userEvent.setup();
    render(<Example kind={kind} />);
    const actions = screen.getByRole('button', { name: 'Actions' });
    actions.focus();
    await user.keyboard('{Enter}');
    if (kind === 'menu') {
      await screen.findByRole('menu');
      await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    }
    await screen.findByRole('dialog', { name: 'Rename' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(actions));
  },
);
