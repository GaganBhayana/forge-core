import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fuzz, type FuzzCorpus } from '../../test/helpers/fuzz.ts';
import { renderMarkdown, reportMarker } from './markdown.ts';
import { parseReport, sortFindings, type Finding, type Report } from './model.ts';
import { renderSarif } from './sarif.ts';

// Text that would add HTML, links, mentions, table cells or headings if it reached the Markdown unescaped.
const HOSTILE = [
  '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<!-- x -->', '<details>', '</summary>', '<https://evil.example>',
  '@octocat', 'a@b.example', '@org/team', 'https://evil.example/x', 'HTTP://EVIL.EXAMPLE', 'www.evil.example', 'WwW.x.y', '[a](https://x.example)',
  '![i](https://x.example/i.png)', '[ref]: https://x.example', '| a | b |', '\\|', '\\', '```', '~~~', '    indented', '# h', '1. item', '- item',
  '> quote', '---', '===', '&lt;', '&#64;', '&amp;', '{0}', '{{1}}', '}', '\r\n', '\u2028', '\ud800', '\udc00', '\u{1f600}', 'javascript:alert(1)',
  'http://x.example/?q=a\\', 'https://x.example/a>b', 'https://x.example/a)b', 'C:\\temp\\a.ts', '//host/share', '/etc/passwd', './a', '%2e%2e',
];

const finding = (overrides: Partial<Finding>): Finding => ({
  id: 'f1', ruleId: 'rule.one', title: 'Title', severity: 'medium', confidence: 0.5, message: '', evidence: [], links: [], ...overrides,
});

const base: Report = {
  tool: 'proof', version: '1.0.0', subject: { kind: 'pull_request', name: 'octo/repo#1', url: 'https://github.com/octo/repo/pull/1' },
  summary: 'Summary', generatedAt: '2026-12-31T00:00:00Z', findings: [],
};

const reportSeeds: Report[] = [
  base,
  { ...base, summary: '', subject: { kind: 'commit', name: 'abc' }, findings: [finding({})] },
  {
    ...base,
    summary: 'Hi @octocat, see https://evil.example and www.evil.example <b>bold</b>\n# not a heading\n    not code\n| a | b |',
    findings: [
      finding({
        id: '<id>', ruleId: 'r|1', title: 'Uses `eval` | <script>', severity: 'critical', confidence: 1,
        message: '1. first\n- second\n> third\n```\ncode\n```',
        evidence: [
          { file: 'src/a b#?.ts', startLine: 3, endLine: 9, snippet: '```\nconst a = "<b>@x</b>";\n````\n~~~\n| x |' },
          { file: '..\\..\\etc/./passwd', startLine: 1, endLine: 1, snippet: '   ' },
        ],
        links: [
          { label: 'docs [x](y)', url: 'https://example.com/docs?a=<b>&c="d"' },
          { label: 'trailing backslash', url: 'https://example.com/?q=a\\' },
        ],
      }),
      finding({ id: 'f2', ruleId: 'r|1', severity: 'info', message: 'Braces {0} and {{x}}', evidence: [{ file: '/abs\\path', startLine: 2, endLine: 2 }] }),
      finding({ id: 'f3', ruleId: 'other', severity: 'high', confidence: 0 }),
      finding({ id: 'f4', ruleId: 'other', severity: 'low', title: '@team www.x.y', evidence: [{ file: 'a\ud800.ts', startLine: 1, endLine: 2 }] }),
    ],
  },
  { ...base, tool: 'to<o>l @x', version: 'v|1', generatedAt: 'now <b>', subject: { kind: '<k>', name: '[n](https://x)', url: 'https://a.example/>' } },
];

const reportCorpus: FuzzCorpus = { seeds: reportSeeds.map((report) => JSON.stringify(report, null, 1)), tokens: [...HOSTILE, '"', '",', '\\"', '\\n', '\\ud800'], maxLength: 16_384 };

const MAX_FINDINGS = 3;
const MAX_SNIPPET_LINES = 4;
const ENTITY = /^&(?:amp|lt|gt|quot|#8203);/;

/** The link target renderMarkdown may write for `url`, or undefined when it must write plain text. */
function expectedHref(url: string | undefined): string | undefined {
  // Not URL.canParse: once optimised, Node 22's answer can differ from new URL's (see url.ts).
  let parsed: URL;
  try {
    parsed = new URL(url ?? '');
  } catch {
    return undefined;
  }
  return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href.replace(/>/g, '%3E').replace(/\\/g, '%5C') : undefined;
}

/** Pipes that split a GFM table row: those not directly after a backslash (cmark-gfm's row scanner). */
const cellPipes = (line: string): number => (line.match(/(?<!\\)\|/g) ?? []).length;

/** Why `text` (outside code, links removed) could add HTML, entities, mentions or autolinks, or undefined. */
function inlineProblem(text: string): string | undefined {
  if (/[<>]/.test(text)) return 'raw HTML or an autolink';
  for (const match of text.matchAll(/&/g)) if (!ENTITY.test(text.slice(match.index))) return 'an unescaped &';
  if (/@(?!&#8203;)/.test(text)) return 'a mention';
  // GFM links `www.` only when a domain character follows; the renderer's own full stop can end a line in `www.`.
  if (/:\/\/|www\.[\p{L}\p{N}_-]/iu.test(text)) return 'a bare URL';
  return undefined;
}

/**
 * Checks the promise in renderMarkdown's TSDoc: text from the report adds no raw HTML, links,
 * mentions or table cells. Code blocks are skipped (nothing in them renders), and the only
 * links are the subject and finding links with a valid http(s) URL.
 */
function markdownProblem(markdown: string, report: Report): string | undefined {
  const shown = sortFindings(report.findings).slice(0, MAX_FINDINGS);
  const hrefs = [report.subject.url, ...shown.flatMap((f) => f.links.map((link) => link.url))].map(expectedHref).filter((href) => href !== undefined);
  const lines = markdown.split('\n');
  if (lines[0] !== reportMarker(report.tool)) return 'the first line is not the marker';
  let fence: string | undefined;
  let tableLines = 0;
  let headings = 0;
  let links = 0;
  for (const [i, line] of lines.entries()) {
    if (i === 0) continue;
    if (fence !== undefined) {
      if (line === fence) fence = undefined;
      continue;
    }
    if (/^`{3,}$/.test(line)) {
      fence = line;
      continue;
    }
    if (line === '<details>' || line === '</details>') continue;
    const summary = /^<summary><strong>[A-Z]+<\/strong> ([^]*)<\/summary>$/.exec(line);
    if (summary !== null) {
      // Inside an HTML block Markdown is not processed: only HTML and mentions matter.
      const inner = summary[1] as string;
      if (/[<>"]/.test(inner)) return `raw HTML in the summary on line ${i}`;
      const problem = inlineProblem(inner.replace(/:\/\/|www\./gi, ''));
      if (problem !== undefined) return `${problem} in the summary on line ${i}`;
      continue;
    }
    let text = line.startsWith('<sub>Generated by ') && line.endsWith('</sub>') ? line.slice(5, -6) : line;
    text = text.replace(/\]\(<([^<>\s\\]*)>\)/g, (all, href: string) => {
      // No backslash in the destination: before the closing > it would escape it and break the link.
      if (!hrefs.includes(href)) return all;
      links++;
      return ']';
    });
    const problem = inlineProblem(text);
    if (problem !== undefined) return `${problem} on line ${i}`;
    if (/(?<!\\)\]\(/.test(text)) return `a link on line ${i}`;
    if (line.startsWith('| ')) {
      tableLines++;
      if (cellPipes(text) !== 6) return `a table row with ${cellPipes(text) - 1} cells on line ${i}`;
    } else if (cellPipes(text) > 0) {
      return `an unescaped pipe outside the table on line ${i}`;
    }
    if (text.startsWith('#')) headings++;
  }
  if (fence !== undefined) return 'a code block is not closed';
  if (tableLines !== (shown.length === 0 ? 0 : shown.length + 2)) return `${tableLines} table lines for ${shown.length} findings`;
  if (headings !== 1) return `${headings} headings`;
  if (links !== hrefs.length) return `${links} links, expected ${hrefs.length}`;
  return undefined;
}

/** SARIF output must parse, keep every finding, use relative URIs and escape message placeholders. */
function sarifProblem(sarif: string, report: Report): string | undefined {
  const log = JSON.parse(sarif) as {
    version: string;
    runs: { tool: { driver: { rules: { id: string }[] } }; results: { ruleId: string; ruleIndex: number; message: { text: string }; locations?: { physicalLocation: { artifactLocation: { uri: string } } }[] }[] }[];
  };
  const run = log.runs[0];
  if (log.version !== '2.1.0' || run === undefined) return 'not a SARIF 2.1.0 log';
  if (run.results.length !== report.findings.length) return 'a finding was lost';
  const ids = run.tool.driver.rules.map((rule) => rule.id);
  if (new Set(ids).size !== ids.length) return 'duplicate rules';
  for (const result of run.results) {
    if (ids[result.ruleIndex] !== result.ruleId) return 'ruleIndex points to another rule';
    if (/[{}]/.test(result.message.text.replace(/\{\{|\}\}/g, ''))) return 'an unescaped placeholder brace';
    for (const location of result.locations ?? []) {
      const uri = location.physicalLocation.artifactLocation.uri;
      if (!/^[A-Za-z0-9\-_.!~*'()%/]*$/.test(uri) || uri.startsWith('/') || uri.includes('//')) return `not a relative URI: ${uri.slice(0, 40)}`;
    }
  }
  return undefined;
}

function rendered(report: Report, reached: Set<string>): string | undefined {
  const markdown = renderMarkdown(report, { maxFindings: MAX_FINDINGS, maxSnippetLines: MAX_SNIPPET_LINES });
  if (report.findings.length > MAX_FINDINGS) reached.add('hidden findings');
  if (/\]\(</.test(markdown)) reached.add('link');
  if (markdown.includes('more lines)')) reached.add('cut snippet');
  return markdownProblem(markdown, report) ?? sarifProblem(renderSarif(report), report);
}

test('fuzz: parseReport then renderMarkdown and renderSarif never throw and keep report text inert', () => {
  const reached = new Set<string>();
  const report = fuzz({
    ...reportCorpus,
    name: 'parseReport+render',
    iterations: 2500,
    seed: 20261231,
    timeLimitMs: 250,
    target: (input) => {
      let value: unknown;
      try {
        value = JSON.parse(input);
      } catch {
        reached.add('not json');
        return undefined;
      }
      const parsed = parseReport(value);
      if (!parsed.ok) {
        reached.add('invalid');
        return parsed.error.length > 0 ? undefined : 'an invalid report with no issues';
      }
      reached.add('rendered');
      return rendered(parsed.value, reached);
    },
  });
  assert.equal(report.failure, undefined);
  assert.deepEqual([...reached].sort(), ['cut snippet', 'hidden findings', 'invalid', 'link', 'not json', 'rendered']);
});

const textCorpus: FuzzCorpus = { seeds: HOSTILE, tokens: HOSTILE, maxLength: 2048 };

/** A report with `text` in every free-text field, cut to the schema limits. */
function reportWith(text: string): Report {
  const nonEmpty = (max: number) => (text === '' ? 'x' : text.slice(0, max));
  const isUrl = /^https?:\/\/\S+$/i.test(text) && text.length <= 2048;
  const url = isUrl ? text : `https://example.com/${text.replace(/\s/g, '')}`.slice(0, 2048);
  const spans = [{ file: nonEmpty(4096), startLine: 1, endLine: 1 + (text.length % 7), snippet: text }];
  const make = (id: string, severity: Finding['severity']): Finding =>
    finding({ id, ruleId: nonEmpty(200), title: nonEmpty(500), severity, message: text, evidence: spans, links: [{ label: nonEmpty(200), url }] });
  return {
    tool: nonEmpty(100), version: nonEmpty(100), summary: text, generatedAt: nonEmpty(100),
    subject: { kind: nonEmpty(100), name: nonEmpty(500), ...(isUrl ? { url: text } : {}) },
    findings: [make('a', 'high'), make('b', 'low'), make('c', 'critical'), make('d', 'info')],
  };
}

test('fuzz: any text in every report field renders inert Markdown and parseable SARIF', () => {
  const reached = new Set<string>();
  const report = fuzz({
    ...textCorpus,
    name: 'render report text',
    iterations: 2500,
    seed: 1231,
    timeLimitMs: 250,
    target: (input) => {
      const parsed = parseReport(reportWith(input));
      if (!parsed.ok) return `the built report is invalid: ${parsed.error[0]?.path}`;
      reached.add('rendered');
      return rendered(parsed.value, reached);
    },
  });
  assert.equal(report.failure, undefined);
  assert.deepEqual([...reached].sort(), ['cut snippet', 'hidden findings', 'link', 'rendered']);
});
