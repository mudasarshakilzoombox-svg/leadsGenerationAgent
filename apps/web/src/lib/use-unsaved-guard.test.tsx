// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import Link from 'next/link';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UNSAVED_MESSAGE, useUnsavedGuard } from './use-unsaved-guard';

function Page({ dirty, confirm }: { dirty: boolean; confirm: (m: string) => boolean }) {
  useUnsavedGuard(dirty, confirm);
  return (
    <>
      <Link href="/acme/sent">Sent</Link>
      <a href="https://example.com/">Elsewhere</a>
    </>
  );
}

afterEach(cleanup);

const click = (el: Element) => {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
  el.dispatchEvent(event);
  return event.defaultPrevented;
};

describe('unsaved-changes guard', () => {
  it('asks before following an internal link while dirty, and cancels on No', () => {
    const confirm = vi.fn(() => false);
    const { getByText } = render(<Page dirty confirm={confirm} />);
    expect(click(getByText('Sent'))).toBe(true);
    expect(confirm).toHaveBeenCalledWith(UNSAVED_MESSAGE);
  });

  it('lets the user leave on Yes, ignores external links and clean forms', () => {
    const yes = vi.fn(() => true);
    const { getByText, rerender } = render(<Page dirty confirm={yes} />);
    expect(click(getByText('Elsewhere'))).toBe(false);
    expect(yes).not.toHaveBeenCalled();
    const no = vi.fn(() => false);
    rerender(<Page dirty={false} confirm={no} />);
    getByText('Sent').addEventListener('click', (e) => e.preventDefault(), { once: true });
    click(getByText('Sent'));
    expect(no).not.toHaveBeenCalled();
  });

  it('warns on reload or tab close while dirty', () => {
    render(<Page dirty confirm={() => true} />);
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});
