import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

/** A link found in a Markdown file: its target as written and the 1-based line it is on. */
export interface MarkdownLink {
  readonly target: string;
  readonly line: number;
}

/** A relative link or anchor that does not resolve, as `file:line: target: reason`. */
export interface BrokenLink {
  readonly file: string;
  readonly line: number;
  readonly target: string;
  readonly reason: string;
}

/** A target with a scheme (`https:`, `mailto:`) or a protocol-relative `//host`: not checked here. */
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/**
 * Inline links and images `[text](target "title")`, with the target optionally in `<...>`.
 * The text may hold one level of brackets, as in `[`a[0]`](x)`, and a bare target one level
 * of balanced parentheses, as in `(docs/a(b).md)`.
 */
const INLINE_LINK = /!?\[(?:[^[\]]|\[[^\]]*\])*\]\(\s*(?:<([^>\n]*)>|((?:[^\s()]|\([^\s()]*\))*))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;

/**
 * Reference definitions `[label]: target` at the start of a line. A label starting with `^`
 * is a footnote definition (`[^1]: text`), whose text is not a link.
 */
const REFERENCE_DEFINITION = /^ {0,3}\[(?!\^)[^\]]+\]:\s*(?:<([^>\n]*)>|(\S+))/;

/** `id="..."` or `name="..."` on an HTML element, which GitHub also accepts as an anchor. */
const HTML_ANCHOR = /<[a-z][^>]*\s(?:id|name)="([^"]+)"/gi;

/** Fence opener or closer: three or more backticks or tildes. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** The lines of `markdown` with those inside fenced code blocks (fences included) blanked. */
function blankFences(markdown: string): string[] {
  let fence: string | undefined;
  return markdown.split('\n').map((line) => {
    const marker = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      return '';
    }
    if (marker !== undefined) {
      fence = marker;
      return '';
    }
    return line;
  });
}

/**
 * Blanks out fenced code blocks and inline code spans, keeping line breaks, so links and
 * headings shown as code are not read as real ones.
 */
export function stripCode(markdown: string): string {
  return blankFences(markdown)
    .map((line) => line.replace(/(`+)[^`]*?\1/g, (span) => ' '.repeat(span.length)))
    .join('\n');
}

/** Every inline link, image and reference definition outside code, in file order. */
export function extractLinks(markdown: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  stripCode(markdown)
    .split('\n')
    .forEach((text, index) => {
      for (const match of text.matchAll(INLINE_LINK)) {
        links.push({ target: match[1] ?? match[2] ?? '', line: index + 1 });
      }
      const definition = REFERENCE_DEFINITION.exec(text);
      if (definition !== null) links.push({ target: definition[1] ?? definition[2] ?? '', line: index + 1 });
    });
  return links;
}

/**
 * The anchor GitHub gives a heading (as github-slugger does): links reduced to their text,
 * HTML tags dropped, lower case, everything but letters, marks, digits, connector
 * punctuation such as `_`, spaces and `-` dropped, and each space turned into `-`.
 * Emphasis with `_` (`_word_`) is not reduced, so avoid it in headings that are linked to.
 */
export function headingSlug(heading: string): string {
  return heading
    .replace(/!?\[((?:[^[\]]|\[[^\]]*\])*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/**
 * Every anchor a Markdown file offers: one per ATX heading (`#` to `######`) outside code,
 * with `-1`, `-2` ... added to repeats as GitHub does, plus HTML `id` and `name` attributes.
 * Setext headings (text underlined with `===` or `---`) are not read, so a link to one is
 * reported as broken; use `#` headings in pages that are linked to.
 */
export function anchorsOf(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  for (const line of stripCode(markdown).split('\n')) {
    for (const match of line.matchAll(HTML_ANCHOR)) anchors.add(match[1] ?? '');
  }
  // Headings are read with code spans intact, since `code` in a heading keeps its words.
  for (const line of blankFences(markdown)) {
    const heading = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (heading === null) continue;
    const base = headingSlug(heading[1] ?? '');
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return anchors;
}

/**
 * Checks every relative link and anchor in the Markdown files `files` (paths under `root`):
 * the target file or directory must exist inside `root`, and a `#anchor` into a Markdown
 * file (or the same file) must name one of its headings or HTML ids. Links with a scheme
 * are skipped; a fragment into a non-Markdown file (such as `#L10`) is not checked.
 */
export function checkLinks(root: string, files: readonly string[]): BrokenLink[] {
  const broken: BrokenLink[] = [];
  const anchorCache = new Map<string, Set<string>>();
  const anchorsFor = (path: string): Set<string> => {
    let anchors = anchorCache.get(path);
    if (anchors === undefined) {
      anchors = anchorsOf(readFileSync(path, 'utf8'));
      anchorCache.set(path, anchors);
    }
    return anchors;
  };
  const top = resolve(root);
  for (const file of files) {
    const source = resolve(top, file);
    for (const link of extractLinks(readFileSync(source, 'utf8'))) {
      const reason = checkTarget(top, source, link.target, anchorsFor);
      if (reason !== undefined) broken.push({ file, line: link.line, target: link.target, reason });
    }
  }
  return broken;
}

function checkTarget(
  root: string,
  source: string,
  target: string,
  anchorsFor: (path: string) => Set<string>,
): string | undefined {
  if (target === '') return 'empty link';
  if (EXTERNAL.test(target)) return undefined;
  const hash = target.indexOf('#');
  const pathPart = hash === -1 ? target : target.slice(0, hash);
  const fragment = hash === -1 ? undefined : target.slice(hash + 1);
  let path: string;
  try {
    path = decodeURIComponent(pathPart.split('?')[0] ?? '');
  } catch {
    return 'bad percent-encoding';
  }
  const resolved = path === '' ? source : path.startsWith('/') ? join(root, path) : resolve(dirname(source), path);
  const inside = relative(root, resolved);
  if (inside.startsWith(`..${sep}`) || inside === '..') return 'points outside the repository';
  if (!existsSync(resolved)) return `no such file ${inside}`;
  if (fragment === undefined || fragment === '') return undefined;
  if (statSync(resolved).isDirectory() || extname(resolved).toLowerCase() !== '.md') return undefined;
  let anchor: string;
  try {
    anchor = decodeURIComponent(fragment);
  } catch {
    return 'bad percent-encoding';
  }
  return anchorsFor(resolved).has(anchor) ? undefined : `no anchor #${fragment} in ${inside}`;
}

/** Formats broken links as `file:line: target: reason`, one per line. */
export function formatBrokenLinks(broken: readonly BrokenLink[]): string {
  return broken.map((b) => `${b.file}:${b.line}: ${b.target}: ${b.reason}`).join('\n');
}
