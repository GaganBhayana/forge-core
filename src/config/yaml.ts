import { err, ok, type Result } from '../util/result.ts';

/** A JSON value, as produced by {@link parseYaml}. */
export type YamlValue = null | boolean | number | string | YamlValue[] | { [key: string]: YamlValue };

/** Why {@link parseYaml} rejected a document. */
export type YamlErrorCode =
  | 'too_large'
  | 'line_too_long'
  | 'too_deep'
  | 'invalid_character'
  | 'tab_indent'
  | 'bad_indentation'
  | 'syntax'
  | 'duplicate_key'
  | 'unterminated_string'
  | 'invalid_escape'
  | 'unterminated_flow'
  | 'anchor'
  | 'alias'
  | 'tag'
  | 'directive'
  | 'multiple_documents'
  | 'complex_key'
  | 'merge_key'
  | 'unsupported'
  | 'number_out_of_range';

/**
 * Where and why parsing failed. `line` and `column` start at 1; columns count UTF-16 code units.
 * The message never quotes the input, so it is safe to show or log for untrusted files.
 */
export interface YamlError {
  readonly code: YamlErrorCode;
  readonly message: string;
  readonly line: number;
  readonly column: number;
}

/** Limits for {@link parseYaml}; each must be a positive integer. */
export interface YamlOptions {
  /** Largest document in UTF-8 bytes. */
  readonly maxBytes?: number;
  /** Deepest nesting of lists and mappings, block or flow. */
  readonly maxDepth?: number;
  /** Longest line in UTF-16 code units. */
  readonly maxLineLength?: number;
}

/** Default limits: plenty for repo config files, small enough to parse untrusted ones safely. */
export const YAML_LIMITS = { maxBytes: 1_048_576, maxDepth: 32, maxLineLength: 16_384 } as const;

/** Thrown inside the parser and turned into a failed `Result` by {@link parseYaml}. */
class Failure {
  readonly error: YamlError;
  constructor(code: YamlErrorCode, message: string, line: number, col: number) {
    this.error = { code, message, line: line + 1, column: col + 1 };
  }
}

function fail(code: YamlErrorCode, message: string, line: number, col: number): never {
  throw new Failure(code, message, line, col);
}

interface State {
  readonly lines: readonly string[];
  /** `next[i]` is the first line at or after `i` that is not blank or a comment, or `lines.length`. */
  readonly next: Int32Array;
  readonly maxDepth: number;
}

/** A parsed node and the line after the last one it used. */
interface Parsed {
  readonly value: YamlValue;
  readonly next: number;
}

interface Key {
  readonly text: string;
  readonly quoted: boolean;
  readonly col: number;
  /** Column just after the `:`. */
  readonly after: number;
}

// C0 controls other than tab, LF and CR; DEL; C1 controls other than NEL; and the noncharacters U+FFFE/U+FFFF.
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u0084\u0086-\u009F￾￿]/;
const BLANK = /^[ \t]*(?:#|$)/;
// Inside a block scalar only spaces indent, so a line holding a tab is content, never an empty line.
const SPACES_ONLY = /^ *$/;
const FLOW_INDICATORS = ',[]{}';

/**
 * Parses the YAML subset used by repo config files into a JSON value: block mappings and
 * lists, single-line flow `[...]`/`{...}`, plain, single- and double-quoted scalars, `|`/`>`
 * block scalars, comments and one optional `---` document. Plain scalars resolve with the
 * YAML 1.2 core schema (`yes`/`no` stay strings); keys are always strings.
 *
 * Anchors, aliases, tags, directives, merge keys, complex keys, multiple documents and
 * multi-line plain, quoted or flow values are rejected (use a `|` or `>` block scalar for
 * long text), as are duplicate keys, tab indentation, plain values starting with an indicator
 * such as `]`, `@`, `|` or `>`, and documents over the {@link YAML_LIMITS}. Only spaces and tabs are white space
 * (other Unicode spaces are content), and only spaces indent. Runs in time linear in the input.
 * Throws a `RangeError` only for invalid options.
 */
export function parseYaml(text: string, options: YamlOptions = {}): Result<YamlValue, YamlError> {
  const maxBytes = limit('maxBytes', options.maxBytes);
  const maxDepth = limit('maxDepth', options.maxDepth);
  const maxLineLength = limit('maxLineLength', options.maxLineLength);
  try {
    if (Buffer.byteLength(text, 'utf8') > maxBytes) fail('too_large', `document is larger than ${maxBytes} bytes`, 0, 0);
    const lines = splitLines(text.startsWith('﻿') ? text.slice(1) : text, maxLineLength);
    const next = new Int32Array(lines.length + 1);
    next[lines.length] = lines.length;
    for (let i = lines.length - 1; i >= 0; i--) next[i] = BLANK.test(lines[i] as string) ? (next[i + 1] as number) : i;
    return ok(parseDocument({ lines, next, maxDepth }));
  } catch (caught) {
    if (caught instanceof Failure) return err(caught.error);
    throw caught;
  }
}

/** Formats an error as `file:line:column: message` (or `line:column: message` without a file). */
export function formatYamlError(error: YamlError, file?: string): string {
  return `${file === undefined ? '' : `${file}:`}${error.line}:${error.column}: ${error.message}`;
}

function limit(name: keyof YamlOptions, value: number | undefined): number {
  const resolved = value ?? YAML_LIMITS[name];
  if (!Number.isSafeInteger(resolved) || resolved < 1) throw new RangeError(`${name} must be a positive integer, got ${resolved}`);
  return resolved;
}

function splitLines(text: string, maxLineLength: number): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  lines.forEach((line, i) => {
    if (line.length > maxLineLength) fail('line_too_long', `line is longer than ${maxLineLength} characters`, i, maxLineLength);
    const bad = FORBIDDEN.exec(line);
    if (bad) fail('invalid_character', 'control characters are not allowed', i, bad.index);
  });
  return lines;
}

function isMarker(raw: string, marker: '---' | '...'): boolean {
  return raw.startsWith(marker) && (raw.length === 3 || raw[3] === ' ' || raw[3] === '\t');
}

function parseDocument(s: State): YamlValue {
  const count = s.lines.length;
  let i = s.next[0] as number;
  if (i < count && s.lines[i]?.startsWith('%')) fail('directive', 'directives such as %YAML are not supported', i, 0);
  if (i < count && isMarker(s.lines[i] as string, '---')) {
    if (!BLANK.test((s.lines[i] as string).slice(3))) fail('unsupported', 'content on the "---" line is not supported', i, 0);
    i = s.next[i + 1] as number;
  }
  let value: YamlValue = null;
  if (i < count && !endsBlock(s, i)) {
    const parsed = parseNode(s, i, checkedIndent(s, i), -1, 0);
    value = parsed.value;
    i = s.next[parsed.next] as number;
  }
  if (i < count) {
    const raw = s.lines[i] as string;
    if (isMarker(raw, '...')) {
      const after = s.next[i + 1] as number;
      if (BLANK.test(raw.slice(3)) && after === count) return value;
      fail('multiple_documents', 'only one document is supported', after < count ? after : i, 0);
    }
    if (isMarker(raw, '---')) fail('multiple_documents', 'only one document is supported', i, 0);
    fail('syntax', 'unexpected content after the document', i, checkedIndent(s, i));
  }
  return value;
}

/** True when line `i` is a document marker, which ends every open block. */
function endsBlock(s: State, i: number): boolean {
  const raw = s.lines[i] as string;
  return isMarker(raw, '---') || isMarker(raw, '...');
}

function checkedIndent(s: State, i: number): number {
  const raw = s.lines[i] as string;
  const indent = indentOf(raw);
  if (raw[indent] === '\t') fail('tab_indent', 'tabs are not allowed for indentation', i, indent);
  return indent;
}

function indentOf(raw: string): number {
  let i = 0;
  while (raw[i] === ' ') i++;
  return i;
}

function skipSpaces(raw: string, col: number): number {
  while (raw[col] === ' ' || raw[col] === '\t') col++;
  return col;
}

function isSpaceOrEnd(raw: string, col: number): boolean {
  return col >= raw.length || raw[col] === ' ' || raw[col] === '\t';
}

/** True when only spaces and an optional comment follow `col` (a comment needs a space before it). */
function restIsBlank(raw: string, col: number): boolean {
  const p = skipSpaces(raw, col);
  return p >= raw.length || (raw[p] === '#' && p > col);
}

/**
 * Drops trailing spaces and tabs, the only white space in YAML. `trimEnd` would also drop
 * characters such as U+00A0 and U+3000, which are content.
 */
function trimSpaces(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  return text.slice(0, end);
}

function isSequenceMarker(raw: string, col: number): boolean {
  return raw[col] === '-' && isSpaceOrEnd(raw, col + 1);
}

function checkDepth(s: State, depth: number, line: number, col: number): void {
  if (depth > s.maxDepth) fail('too_deep', `nesting is deeper than ${s.maxDepth} levels`, line, col);
}

/** Rejects node properties and reserved indicators at the start of a node. */
function checkNodeStart(raw: string, line: number, col: number): void {
  const ch = raw[col];
  if (ch === '&') fail('anchor', 'anchors (&name) are not supported', line, col);
  if (ch === '*') fail('alias', 'aliases (*name) are not supported', line, col);
  if (ch === '!') fail('tag', 'tags (!tag) are not supported', line, col);
  if (ch === '%' || ch === '@' || ch === '`' || ch === ',' || ch === ']' || ch === '}') {
    fail('syntax', 'a plain value cannot start with this character; quote it', line, col);
  }
  if (ch === '?' && isSpaceOrEnd(raw, col + 1)) fail('complex_key', 'complex keys ("? ") are not supported', line, col);
}

/** Parses the node that starts at `col` on `line`; block collections there take `col` as their indent. */
function parseNode(s: State, line: number, col: number, parentIndent: number, depth: number): Parsed {
  const raw = s.lines[line] as string;
  checkNodeStart(raw, line, col);
  if (isSequenceMarker(raw, col)) return parseSequence(s, line, col, depth + 1);
  const key = scanKey(raw, line, col);
  if (key) return parseMapping(s, line, col, depth + 1, key);
  return parseInline(s, line, col, parentIndent, depth);
}

/** A value on the lines after a `key:` or `-` with nothing else on its line. */
function parseIndentedValue(s: State, from: number, indent: number, depth: number, allowSameIndentList: boolean): Parsed {
  const j = s.next[from] as number;
  if (j < s.lines.length && !endsBlock(s, j)) {
    const ind = checkedIndent(s, j);
    if (ind > indent) return parseNode(s, j, ind, indent, depth);
    if (allowSameIndentList && ind === indent && isSequenceMarker(s.lines[j] as string, ind)) return parseSequence(s, j, ind, depth + 1);
  }
  return { value: null, next: from };
}

/**
 * The line index of the next entry of a block collection at `indent`, or -1 when the
 * collection ends. Fails on lines indented deeper than the collection.
 */
function nextEntry(s: State, from: number, indent: number): number {
  const j = s.next[from] as number;
  if (j >= s.lines.length || endsBlock(s, j)) return -1;
  const ind = checkedIndent(s, j);
  if (ind < indent) return -1;
  if (ind > indent) {
    fail('bad_indentation', 'unexpected indentation; to continue a value on the next line, use a | or > block scalar', j, ind);
  }
  return j;
}

function parseSequence(s: State, line: number, indent: number, depth: number): Parsed {
  checkDepth(s, depth, line, indent);
  const items: YamlValue[] = [];
  let i = line;
  let col = indent;
  for (;;) {
    const raw = s.lines[i] as string;
    const c = skipSpaces(raw, col + 1);
    const gap = raw.slice(col + 1, c).indexOf('\t');
    if (gap >= 0 && (isSequenceMarker(raw, c) || scanKey(raw, i, c))) {
      fail('tab_indent', 'tabs are not allowed for indentation', i, col + 1 + gap);
    }
    const item = restIsBlank(raw, col + 1) ? parseIndentedValue(s, i + 1, indent, depth, false) : parseNode(s, i, c, indent, depth);
    items.push(item.value);
    const j = nextEntry(s, item.next, indent);
    if (j < 0 || !isSequenceMarker(s.lines[j] as string, indent)) return { value: items, next: item.next };
    i = j;
    col = indent;
  }
}

function parseMapping(s: State, line: number, indent: number, depth: number, first: Key): Parsed {
  checkDepth(s, depth, line, indent);
  const map: { [key: string]: YamlValue } = {};
  let i = line;
  let key = first;
  for (;;) {
    const raw = s.lines[i] as string;
    checkKey(map, key, i);
    const entry = restIsBlank(raw, key.after)
      ? parseIndentedValue(s, i + 1, indent, depth, true)
      : parseInline(s, i, skipSpaces(raw, key.after), indent, depth);
    define(map, key.text, entry.value);
    const j = nextEntry(s, entry.next, indent);
    if (j < 0) return { value: map, next: entry.next };
    const nextRaw = s.lines[j] as string;
    checkNodeStart(nextRaw, j, indent);
    const nextKey = scanKey(nextRaw, j, indent);
    if (!nextKey) fail('syntax', 'expected a "key: value" entry', j, indent);
    i = j;
    key = nextKey;
  }
}

function checkKey(map: { [key: string]: YamlValue }, key: Key, line: number): void {
  if (!key.quoted && key.text === '<<') fail('merge_key', 'merge keys (<<) are not supported', line, key.col);
  if (Object.hasOwn(map, key.text)) fail('duplicate_key', 'duplicate key', line, key.col);
}

/** Adds an own property, so a `__proto__` key is data and never changes the prototype. */
function define(map: { [key: string]: YamlValue }, key: string, value: YamlValue): void {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Reads a block mapping key (`key:` or `"key":`) at `col`, or returns undefined if the line holds none. */
function scanKey(raw: string, line: number, col: number): Key | undefined {
  const ch = raw[col];
  if (ch === '"' || ch === "'") {
    const quoted = scanQuoted(raw, line, col);
    const p = skipSpaces(raw, quoted.end);
    return raw[p] === ':' && isSpaceOrEnd(raw, p + 1) ? { text: quoted.value, quoted: true, col, after: p + 1 } : undefined;
  }
  // A key never starts a list item or a block scalar, so `- a: 1` and `|a: 1` are not keys.
  if (ch === '[' || ch === '{' || ch === '|' || ch === '>' || isSequenceMarker(raw, col)) return undefined;
  for (let p = col; p < raw.length; p++) {
    const c = raw[p];
    if (c === '#' && p > col && (raw[p - 1] === ' ' || raw[p - 1] === '\t')) return undefined;
    if (c === ':' && isSpaceOrEnd(raw, p + 1)) {
      const text = trimSpaces(raw.slice(col, p));
      return text === '' ? undefined : { text, quoted: false, col, after: p + 1 };
    }
  }
  return undefined;
}

/** A value on the same line as its key or list marker: a scalar, a flow collection or a block scalar. */
function parseInline(s: State, line: number, col: number, parentIndent: number, depth: number): Parsed {
  const raw = s.lines[line] as string;
  checkNodeStart(raw, line, col);
  const ch = raw[col];
  if (ch === '|' || ch === '>') return parseBlockScalar(s, line, col, parentIndent);
  let value: YamlValue;
  let end: number;
  if (ch === '"' || ch === "'") ({ value, end } = scanQuoted(raw, line, col));
  else if (ch === '[' || ch === '{') ({ value, end } = parseFlow(s, line, col, depth + 1));
  else {
    if (isSequenceMarker(raw, col)) fail('syntax', 'a list cannot start on the same line as a key', line, col);
    let p = col;
    for (; p < raw.length; p++) {
      const c = raw[p];
      if (c === '#' && (raw[p - 1] === ' ' || raw[p - 1] === '\t')) break;
      if (c === ':' && isSpaceOrEnd(raw, p + 1)) {
        fail('syntax', 'a mapping cannot start on the same line as a key; quote values that contain ": "', line, p);
      }
    }
    return { value: resolvePlain(trimSpaces(raw.slice(col, p)), line, col), next: line + 1 };
  }
  if (!restIsBlank(raw, end)) fail('syntax', 'unexpected text after the value', line, skipSpaces(raw, end));
  return { value, next: line + 1 };
}

const ESCAPES: { readonly [key: string]: string } = {
  '0': '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b',
  ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: ' ', P: ' ',
};
const HEX_DIGITS: { readonly [key: string]: number } = { x: 2, u: 4, U: 8 };

/** Reads a single- or double-quoted scalar that must close on the same line. */
function scanQuoted(raw: string, line: number, col: number): { value: string; end: number } {
  const quote = raw[col];
  const parts: string[] = [];
  let start = col + 1;
  for (let p = start; p < raw.length; p++) {
    const c = raw[p];
    if (quote === "'" && c === "'") {
      parts.push(raw.slice(start, p));
      if (raw[p + 1] !== "'") return { value: parts.join(''), end: p + 1 };
      parts.push("'");
      start = ++p + 1;
    } else if (quote === '"' && c === '"') {
      parts.push(raw.slice(start, p));
      return { value: parts.join(''), end: p + 1 };
    } else if (quote === '"' && c === '\\') {
      parts.push(raw.slice(start, p));
      const code = raw[p + 1] ?? '';
      const digits = HEX_DIGITS[code];
      if (digits !== undefined) {
        const hex = raw.slice(p + 2, p + 2 + digits);
        const point = /^[0-9a-fA-F]+$/.test(hex) && hex.length === digits ? Number.parseInt(hex, 16) : -1;
        if (point < 0 || point > 0x10ffff) fail('invalid_escape', 'invalid escape sequence', line, p);
        parts.push(String.fromCodePoint(point));
        p += 1 + digits;
      } else {
        const escaped = Object.hasOwn(ESCAPES, code) ? ESCAPES[code] : undefined;
        if (escaped === undefined) {
          if (code === '') break;
          fail('invalid_escape', 'invalid escape sequence', line, p);
        }
        parts.push(escaped);
        p += 1;
      }
      start = p + 1;
    }
  }
  return fail('unterminated_string', 'quoted value does not end on this line (multi-line quoted values are not supported)', line, col);
}

/** Resolves a plain scalar with the YAML 1.2 core schema. */
function resolvePlain(text: string, line: number, col: number): YamlValue {
  if (/^(?:null|Null|NULL|~)$/.test(text)) return null;
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  let value: number | undefined;
  if (/^[-+]?[0-9]+$/.test(text)) value = Number(text);
  else if (/^0o[0-7]+$/.test(text)) value = Number.parseInt(text.slice(2), 8);
  else if (/^0x[0-9a-fA-F]+$/.test(text)) value = Number.parseInt(text.slice(2), 16);
  else if (/^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/.test(text)) {
    value = Number(text);
    if (!Number.isFinite(value)) fail('number_out_of_range', 'number is too large; quote it to keep it as text', line, col);
    return value;
  } else if (/^[-+]?\.(?:inf|Inf|INF)$|^\.(?:nan|NaN|NAN)$/.test(text)) {
    fail('unsupported', 'infinity and NaN cannot be represented in JSON', line, col);
  }
  if (value === undefined) return text;
  if (!Number.isSafeInteger(value)) fail('number_out_of_range', 'integer is beyond the safe range; quote it to keep it as text', line, col);
  return value;
}

function parseBlockScalar(s: State, line: number, col: number, parentIndent: number): Parsed {
  const raw = s.lines[line] as string;
  const folded = raw[col] === '>';
  let p = col + 1;
  const chomp = raw[p] === '-' ? 'strip' : raw[p] === '+' ? 'keep' : 'clip';
  if (chomp !== 'clip') p++;
  if (/[0-9]/.test(raw[p] ?? '')) fail('unsupported', 'block scalar indentation indicators are not supported', line, p);
  if (!isSpaceOrEnd(raw, p) || !restIsBlank(raw, p)) fail('syntax', 'unexpected text after the block scalar header', line, skipSpaces(raw, p));

  const count = s.lines.length;
  let first = line + 1;
  while (first < count && SPACES_ONLY.test(s.lines[first] as string)) first++;
  // A "---" or "..." line ends every block, also a block scalar at the root.
  const indent = first < count && !endsBlock(s, first) ? indentOf(s.lines[first] as string) : -1;
  if (indent <= parentIndent || indent < 0) {
    // No content: keep chomping still keeps one line break per empty line (YAML 1.2, example 8.6).
    return { value: chomp === 'keep' ? '\n'.repeat(first - line - 1) : '', next: line + 1 };
  }
  for (let i = line + 1; i < first; i++) {
    if (indentOf(s.lines[i] as string) > indent) {
      fail('bad_indentation', 'an empty line before a block scalar\'s first line is indented more than that line', i, indent);
    }
  }

  const body: string[] = [];
  let end = line + 1;
  for (; end < count; end++) {
    const text = s.lines[end] as string;
    const blank = SPACES_ONLY.test(text);
    if (!blank && (indentOf(text) < indent || endsBlock(s, end))) break;
    body.push(blank && text.length <= indent ? '' : text.slice(indent));
  }
  let last = body.length - 1;
  while (last >= 0 && body[last] === '') last--;
  const content = body.slice(0, last + 1);
  const value = folded ? fold(content) : content.join('\n');
  const trailing = body.length - content.length;
  const ending = content.length === 0 ? '' : chomp === 'strip' ? '' : chomp === 'clip' ? '\n' : '\n'.repeat(trailing + 1);
  return { value: value + ending, next: end };
}

/** Folds lines: single breaks between plain lines become spaces; empty and more-indented lines keep theirs. */
function fold(lines: readonly string[]): string {
  let out = '';
  let empty = 0;
  let started = false;
  let previousMoreIndented = false;
  for (const text of lines) {
    if (text === '') {
      empty++;
      continue;
    }
    const moreIndented = text[0] === ' ' || text[0] === '\t';
    if (!started) out += '\n'.repeat(empty);
    else if (moreIndented || previousMoreIndented) out += '\n'.repeat(empty + 1);
    else out += empty === 0 ? ' ' : '\n'.repeat(empty);
    out += text;
    started = true;
    previousMoreIndented = moreIndented;
    empty = 0;
  }
  return out;
}

/** Parses a `[...]` or `{...}` collection that must close on the same line. */
function parseFlow(s: State, line: number, col: number, depth: number): { value: YamlValue; end: number } {
  checkDepth(s, depth, line, col);
  const raw = s.lines[line] as string;
  const isMap = raw[col] === '{';
  const close = isMap ? '}' : ']';
  const list: YamlValue[] = [];
  const map: { [key: string]: YamlValue } = {};
  let p = col + 1;
  for (;;) {
    p = skipSpaces(raw, p);
    if (p >= raw.length || raw[p] === '#') fail('unterminated_flow', 'flow collections must close on the same line', line, col);
    if (raw[p] === close) return { value: isMap ? map : list, end: p + 1 };
    if (isMap) {
      const keyCol = p;
      if (raw[p] === '[' || raw[p] === '{') fail('complex_key', 'collection keys are not supported', line, p);
      const key = parseFlowScalar(raw, line, p, true);
      checkKey(map, { text: String(key.value), quoted: key.quoted, col: keyCol, after: key.end }, line);
      p = skipSpaces(raw, key.end);
      let value: YamlValue = null;
      if (raw[p] === ':') {
        p = skipSpaces(raw, p + 1);
        if (raw[p] !== ',' && raw[p] !== close) ({ value, end: p } = parseFlowItem(s, line, p, depth));
      }
      define(map, String(key.value), value);
    } else {
      const item = parseFlowItem(s, line, p, depth);
      p = skipSpaces(raw, item.end);
      if (raw[p] === ':') fail('unsupported', 'key: value pairs inside flow lists are not supported', line, p);
      list.push(item.value);
    }
    p = skipSpaces(raw, p);
    if (raw[p] === ',') p++;
    else if (p >= raw.length || raw[p] === '#') fail('unterminated_flow', 'flow collections must close on the same line', line, col);
    else if (raw[p] !== close) fail('syntax', `expected "," or "${close}"`, line, p);
  }
}

function parseFlowItem(s: State, line: number, col: number, depth: number): { value: YamlValue; end: number } {
  const raw = s.lines[line] as string;
  if (raw[col] === '[' || raw[col] === '{') return parseFlow(s, line, col, depth + 1);
  return parseFlowScalar(raw, line, col, false);
}

/** A quoted or plain scalar inside a flow collection. Keys stay text; values resolve like plain scalars. */
function parseFlowScalar(raw: string, line: number, col: number, isKey: boolean): { value: YamlValue; end: number; quoted: boolean } {
  checkNodeStart(raw, line, col);
  const ch = raw[col];
  if (ch === '"' || ch === "'") return { ...scanQuoted(raw, line, col), quoted: true };
  if (ch === ',' || ch === ']' || ch === '}' || isSequenceMarker(raw, col)) fail('syntax', 'expected a value', line, col);
  if (ch === '|' || ch === '>') fail('syntax', 'a plain value cannot start with this character; quote it', line, col);
  const after = raw[col + 1];
  if ((ch === '-' || ch === '?') && (after === undefined || FLOW_INDICATORS.includes(after))) fail('syntax', 'expected a value', line, col);
  let p = col;
  for (; p < raw.length; p++) {
    const c = raw[p] as string;
    if (FLOW_INDICATORS.includes(c)) break;
    if (c === ':' && (isSpaceOrEnd(raw, p + 1) || FLOW_INDICATORS.includes(raw[p + 1] as string))) break;
    if (c === '#' && (raw[p - 1] === ' ' || raw[p - 1] === '\t')) break;
  }
  const text = trimSpaces(raw.slice(col, p));
  if (text === '') fail('syntax', 'expected a value', line, col);
  return { value: isKey ? text : resolvePlain(text, line, col), end: p, quoted: false };
}
