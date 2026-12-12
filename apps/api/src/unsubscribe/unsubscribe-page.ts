// Minimal HTML for /u/:token (SND-05, ADR-0062): no scripts, no external assets, no tracking.
// The page never shows the recipient's address; it names the sender only.
import { APP_NAME } from '@lga/shared';

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

export const UNSUBSCRIBE_PAGE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escape(title)}</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f5f5f4;color:#171717;padding:24px}
  main{width:100%;max-width:440px;background:#fff;border:1px solid #e7e5e4;border-radius:12px;padding:32px}
  h1{font-size:22px;line-height:1.3;margin:0 0 12px}
  p{font-size:16px;line-height:1.5;margin:0 0 16px;color:#404040}
  button{width:100%;min-height:48px;border:0;border-radius:8px;background:#171717;color:#fff;
    font-size:16px;font-weight:600;cursor:pointer}
  button:hover{background:#262626}
  button:focus-visible{outline:3px solid #2563eb;outline-offset:2px}
  small{display:block;margin-top:20px;font-size:13px;color:#737373}
</style>
</head>
<body><main>${body}<small>Sent with ${escape(APP_NAME)}.</small></main></body>
</html>`;
}

export function confirmPage(senderName: string): string {
  return layout(
    'Unsubscribe',
    `<h1>Unsubscribe from ${escape(senderName)}?</h1>
<p>You will stop getting emails from ${escape(senderName)} sent through this service.</p>
<form method="post"><input type="hidden" name="confirm" value="1"><button type="submit">Unsubscribe</button></form>`,
  );
}

export function donePage(senderName: string): string {
  return layout(
    'You are unsubscribed',
    `<h1>You are unsubscribed</h1>
<p>${escape(senderName)} will not email you again through this service. You don't need to do anything else.</p>`,
  );
}

export function invalidPage(): string {
  return layout(
    'Link not valid',
    `<h1>This link is not valid</h1>
<p>The unsubscribe link may have been cut off. To stop these emails, reply to the email with the word "unsubscribe".</p>`,
  );
}

export function failedPage(): string {
  return layout(
    'Something went wrong',
    `<h1>Something went wrong</h1>
<p>We could not record your request. Please try the link again in a minute, or reply to the email with the word "unsubscribe".</p>`,
  );
}
