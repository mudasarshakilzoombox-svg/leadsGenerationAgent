// Fake payment pages (INTEGRATIONS_MODE=fake, ADR-0069). Script-free, no external assets.
const escape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export const FAKE_PAGE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style>
body{font-family:system-ui,sans-serif;max-width:440px;margin:48px auto;padding:0 16px;color:#171717}
h1{font-size:22px}p{line-height:1.5}a.action{display:flex;align-items:center;min-height:44px;margin:8px 0;padding:4px 16px;border:1px solid #737373;border-radius:8px;color:#171717;text-decoration:none}
a.main{background:#171717;color:#fff}</style></head><body><main><h1>${escape(title)}</h1>
<p>Development only. No real money and no real card.</p>${body}</main></body></html>`;
}
const action = (href: string, text: string, main = false) =>
  `<a class="action${main ? ' main' : ''}" href="${escape(href)}">${escape(text)}</a>`;

export function fakeCheckoutPage(session: {
  id: string;
  status: string;
  mode: string;
  amount: number;
  cancelUrl: string;
}): string {
  const base = `/api/v1/billing/fake/checkout/${session.id}`;
  if (session.status !== 'open') {
    return page(
      'This payment page is closed',
      action(session.cancelUrl, 'Back to the workspace', true),
    );
  }
  return page(
    `Fake checkout: ${usd(session.amount)}`,
    action(`${base}/pay`, 'Pay now', true) +
      (session.mode === 'subscription'
        ? action(`${base}/failing-card`, 'Pay now, but the card fails at the next renewal')
        : action(`${base}/later`, 'Pay with a delayed method')) +
      action(session.cancelUrl, 'Cancel and go back'),
  );
}

export function fakePortalPage(
  id: string,
  portal: { returnUrl: string; card: string; subscription: Record<string, unknown> | null },
): string {
  const base = `/api/v1/billing/fake/portal/${id}`;
  const running = portal.subscription !== null;
  const status = portal.subscription?.status;
  return page(
    'Fake billing portal',
    `<p>Card: ${portal.card === 'fail' ? 'declined' : 'working'}. Plan: ${escape(typeof status === 'string' ? status : 'none')}.</p>` +
      action(portal.returnUrl, 'Back to the workspace', true) +
      (portal.card === 'fail'
        ? action(`${base}/card-ok`, 'Use a working card (pays open invoices)')
        : action(`${base}/card-fail`, 'Use a card that is declined')) +
      (running
        ? action(`${base}/cancel`, 'Cancel the plan at period end') +
          action(`${base}/renew`, 'Let the paid period end now')
        : ''),
  );
}

export function fakeInvoicePage(id: string, amount: number, open: boolean): string {
  return page(
    `Fake invoice: ${usd(amount)}`,
    open
      ? action(`/api/v1/billing/fake/invoice/${id}/pay`, 'Pay with a working card', true)
      : '<p>This invoice is settled. You can close this page.</p>',
  );
}
