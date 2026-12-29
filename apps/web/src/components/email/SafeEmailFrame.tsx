// The ONLY place that renders HTML of an email (01-frontend §10, TM-04). The API sanitised it
// (07 §7.4); this is the second wall: a sandbox without any permission (no scripts, forms, popups
// or same-origin access) and its own content policy. Images load only when the reader asked.
const policy = (images: boolean) =>
  `default-src 'none'; img-src data:${images ? ' https:' : ''}; style-src 'unsafe-inline'`;

export function emailDocument(html: string, images: boolean): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${policy(images)}">`,
    '<meta name="referrer" content="no-referrer">',
    '<style>body{margin:0;padding:12px;font:14px/1.5 system-ui,sans-serif;color:#18181b;',
    'background:#fff;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style>',
    `</head><body>${html}</body></html>`,
  ].join('');
}

export function SafeEmailFrame({
  html,
  images,
  title,
}: {
  html: string;
  images: boolean;
  title: string;
}) {
  return (
    <iframe
      // Every permission stays off: an empty value is the strictest sandbox.
      sandbox=""
      referrerPolicy="no-referrer"
      srcDoc={emailDocument(html, images)}
      title={title}
      className="h-72 w-full resize-y rounded-md border bg-white"
    />
  );
}
