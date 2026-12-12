import sanitizeHtml from 'sanitize-html';

// Server-side sanitising of inbound HTML (07 §7.4, SECURITY §7.3, TM-04, ADR-0063). Only this
// output is stored; the raw message is never kept. The web renders it in a sandboxed iframe with
// remote images off (Phase 4), so this is the first of two layers, not the only one.

/** Bodies above this size are cut, with a note (07 §7.4). */
export const MAX_BODY_CHARS = 512 * 1024;
export const TRUNCATED_NOTE = '[Message truncated]';

const STYLE_VALUE = [/^[#a-z0-9(),.%\s-]{1,64}$/i];

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p',
    'br',
    'div',
    'span',
    'a',
    'b',
    'strong',
    'i',
    'em',
    'u',
    'ul',
    'ol',
    'li',
    'blockquote',
    'table',
    'thead',
    'tbody',
    'tfoot',
    'tr',
    'td',
    'th',
    'img',
    'h1',
    'h2',
    'h3',
    'h4',
    'pre',
    'code',
    'hr',
  ],
  allowedAttributes: {
    a: ['href', 'rel'],
    img: ['data-lga-src', 'alt', 'width', 'height'],
    td: ['colspan', 'rowspan'],
    th: ['colspan', 'rowspan'],
    '*': ['style'],
  },
  allowedSchemes: ['https', 'mailto'],
  allowedSchemesByTag: {},
  allowProtocolRelative: false,
  allowedStyles: {
    '*': {
      color: STYLE_VALUE,
      'background-color': STYLE_VALUE,
      'text-align': [/^(left|right|center|justify)$/i],
      'font-weight': [/^(normal|bold|bolder|lighter|[1-9]00)$/i],
    },
  },
  // Dropped with their content: never rendered, never stored.
  nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript', 'title', 'head', 'template'],
  disallowedTagsMode: 'discard',
  transformTags: {
    a: (tagName, attribs) => ({
      tagName,
      attribs: {
        ...(attribs.href ? { href: attribs.href } : {}),
        rel: 'noopener noreferrer nofollow',
      },
    }),
    // Remote images are tracking pixels until the reader asks for them (01 §8): the source moves
    // to data-lga-src, which no browser loads. Only https and inline images survive.
    img: (tagName, attribs) => {
      const src = (attribs.src ?? '').trim();
      const keep =
        /^https:\/\//i.test(src) || /^data:image\/(png|gif|jpe?g|webp);base64,/i.test(src);
      const out: Record<string, string> = {};
      if (keep) out['data-lga-src'] = src;
      if (attribs.alt) out.alt = attribs.alt;
      if (attribs.width) out.width = attribs.width;
      if (attribs.height) out.height = attribs.height;
      return { tagName, attribs: out };
    },
  },
};

/** Sanitised HTML of an inbound body, cut at 512 KB with a note. */
export function sanitizeInboundHtml(html: string): string {
  const truncated = html.length > MAX_BODY_CHARS;
  const clean = sanitizeHtml(truncated ? html.slice(0, MAX_BODY_CHARS) : html, OPTIONS).trim();
  return truncated ? `${clean}\n<p><em>${TRUNCATED_NOTE}</em></p>` : clean;
}

/** Plain text of an inbound body, without control characters, cut at 512 KB with a note. */
export function cleanInboundText(text: string): string {
  // eslint-disable-next-line no-control-regex -- strips C0 controls except tab and newlines
  const clean = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return clean.length > MAX_BODY_CHARS
    ? `${clean.slice(0, MAX_BODY_CHARS)}\n${TRUNCATED_NOTE}`
    : clean;
}
