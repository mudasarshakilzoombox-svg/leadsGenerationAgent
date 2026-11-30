import { createHash } from 'node:crypto';
import { DomUtils, parseDocument } from 'htmlparser2';

/**
 * HTML → clean page text for the Website Analyst (05 §3 `clean` step, AIC-PRE-08 input).
 *
 * - Parsed with htmlparser2 (a forgiving parser; nothing is ever executed or fetched).
 * - Boilerplate removed: scripts, styles, navigation, headers, footers, sidebars, forms.
 * - Hidden elements dropped (`hidden`, `aria-hidden`, inline `display:none`, `visibility:hidden`,
 *   `font-size:0`), and `hiddenTextFound` reported for the injection heuristics (AIC-PRE-09).
 * - Output is light Markdown: `#`/`##`/`###` headings, `- ` list items, one paragraph per line.
 * - Links are collected from the whole document (navigation included) for crawl discovery.
 */

export const MAX_PAGE_TEXT = 100_000;

export interface PageLink {
  href: string;
  text: string;
}

export interface ExtractedPage {
  title: string | null;
  description: string | null;
  text: string;
  links: PageLink[];
  hiddenTextFound: boolean;
  /** sha256 hex of `text`. */
  contentHash: string;
}

// Minimal structural view of htmlparser2's DOM (domhandler), so we need no extra dependency.
interface Node {
  type: string;
  parent: Node | null;
}
interface TextNode extends Node {
  data: string;
}
interface ElementNode extends Node {
  name: string;
  attribs: Record<string, string>;
  children: Node[];
}

const isElement = (n: Node): n is ElementNode =>
  n.type === 'tag' || n.type === 'script' || n.type === 'style';
const isText = (n: Node): n is TextNode => n.type === 'text';

const SKIP = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'iframe',
  'canvas',
  'object',
  'embed',
  'nav',
  'header',
  'footer',
  'aside',
  'form',
  'button',
  'select',
  'option',
  'input',
  'textarea',
  'head',
  'dialog',
  'map',
  'audio',
  'video',
  'picture',
  'img',
]);
const SKIP_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'search', 'dialog', 'menu']);
const BLOCK = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'ul',
  'ol',
  'li',
  'blockquote',
  'table',
  'tr',
  'td',
  'th',
  'dl',
  'dt',
  'dd',
  'figure',
  'figcaption',
  'address',
  'pre',
  'br',
  'hr',
  'body',
  'details',
  'summary',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'caption',
  'tbody',
  'thead',
]);
const HIDDEN_STYLE =
  /(display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?![.\d]*[1-9]))/i;

function isHidden(el: ElementNode): boolean {
  const a = el.attribs;
  return (
    'hidden' in a ||
    a['aria-hidden'] === 'true' ||
    (a.style !== undefined && HIDDEN_STYLE.test(a.style)) ||
    a.type === 'hidden'
  );
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

class TextBuilder {
  readonly lines: string[] = [];
  private buffer = '';
  prefix = '';
  hiddenTextFound = false;

  add(text: string) {
    this.buffer += text;
  }

  flush() {
    const text = collapse(this.buffer);
    this.buffer = '';
    if (text) this.lines.push(`${this.prefix}${text}`);
  }

  walk(node: Node): void {
    if (isText(node)) {
      this.add(node.data);
      return;
    }
    if (!isElement(node)) return;
    const name = node.name.toLowerCase();
    const role = node.attribs.role?.toLowerCase();
    if (isHidden(node)) {
      if (collapse(DomUtils.textContent(node as never)).length > 0) this.hiddenTextFound = true;
      return;
    }
    if (SKIP.has(name) || (role && SKIP_ROLES.has(role))) return;

    const heading = /^h([1-6])$/.exec(name);
    if (heading) {
      this.flush();
      const level = Math.min(Number(heading[1]), 3);
      const saved = this.prefix;
      this.prefix = `${'#'.repeat(level)} `;
      for (const child of node.children) this.walk(child);
      this.flush();
      this.prefix = saved;
      return;
    }
    if (name === 'li') {
      this.flush();
      const saved = this.prefix;
      this.prefix = '- ';
      for (const child of node.children) this.walk(child);
      this.flush();
      this.prefix = saved;
      return;
    }
    if (BLOCK.has(name)) {
      this.flush();
      for (const child of node.children) this.walk(child);
      this.flush();
      return;
    }
    // Inline element: keep words apart where markup separated them.
    for (const child of node.children) this.walk(child);
    if (name === 'td' || name === 'th') this.add(' ');
  }
}

function findFirst(root: Node[], test: (el: ElementNode) => boolean): ElementNode | null {
  return DomUtils.findOne(test, root as never, true);
}

function metaContent(root: Node[], names: string[]): string | null {
  const el = findFirst(root, (e) => {
    if (e.name !== 'meta') return false;
    const key = (e.attribs.name ?? e.attribs.property ?? '').toLowerCase();
    return names.includes(key);
  });
  const value = el?.attribs.content ? collapse(el.attribs.content) : '';
  return value ? value.slice(0, 500) : null;
}

export function extractPageText(html: string): ExtractedPage {
  const doc = parseDocument(html, { decodeEntities: true, lowerCaseTags: true });
  const root = doc.children as unknown as Node[];

  const titleEl = findFirst(root, (e) => e.name === 'title');
  const title = titleEl
    ? collapse(DomUtils.textContent(titleEl as never)).slice(0, 300) || null
    : null;
  const description = metaContent(root, ['description', 'og:description']);

  const links: PageLink[] = [];
  for (const a of DomUtils.findAll(
    (e: ElementNode) => e.name === 'a' && typeof e.attribs.href === 'string',
    root as never,
  ) as unknown as ElementNode[]) {
    if (links.length >= 1_000) break;
    const rel = (a.attribs.rel ?? '').toLowerCase();
    if (rel.includes('nofollow')) continue;
    links.push({
      href: a.attribs.href!,
      text: collapse(DomUtils.textContent(a as never)).slice(0, 120),
    });
  }

  // Main content when the page marks it and it has substance; otherwise the whole body.
  const builder = new TextBuilder();
  const main = findFirst(root, (e) => e.name === 'main' || e.attribs.role === 'main');
  const body = findFirst(root, (e) => e.name === 'body');
  const start = main && collapse(DomUtils.textContent(main as never)).length >= 200 ? main : body;
  for (const child of start ? start.children : root) builder.walk(child);
  builder.flush();
  // Hidden text anywhere (including outside main) is a signal for the injection heuristics.
  if (start !== body && body) {
    const probe = new TextBuilder();
    for (const child of body.children) probe.walk(child);
    builder.hiddenTextFound ||= probe.hiddenTextFound;
  }

  const lines = builder.lines.filter((line, i, all) => line !== all[i - 1]);
  if (description && !lines.some((l) => l.includes(description))) lines.unshift(description);
  let text = lines.join('\n');
  if (text.length > MAX_PAGE_TEXT) text = text.slice(0, MAX_PAGE_TEXT);

  return {
    title,
    description,
    text,
    links,
    hiddenTextFound: builder.hiddenTextFound,
    contentHash: createHash('sha256').update(text).digest('hex'),
  };
}

export function contentHashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
