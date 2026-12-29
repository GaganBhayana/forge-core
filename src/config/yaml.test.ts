import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatYamlError, parseYaml, YAML_LIMITS, type YamlErrorCode, type YamlOptions } from './yaml.ts';

const valid: [name: string, input: string, expected: unknown][] = [
  ['empty document', '', null],
  ['only comments and blank lines', '# nothing here\n\n   # still nothing\n', null],
  ['plain string at the root', 'hello world', 'hello world'],
  ['flat mapping', 'name: proof\nenabled: true\nlimit: 10\n', { name: 'proof', enabled: true, limit: 10 }],
  ['nested mapping', 'a:\n  b:\n    c: 1\n  d: 2\ne: 3', { a: { b: { c: 1 }, d: 2 }, e: 3 }],
  ['key with no value is null', 'a:\nb: 1', { a: null, b: 1 }],
  ['block list', '- one\n- two\n- 3', ['one', 'two', 3]],
  ['list under a key, indented', 'labels:\n  - bug\n  - docs', { labels: ['bug', 'docs'] }],
  ['list under a key at the same indent', 'labels:\n- bug\n- docs\nnext: x', { labels: ['bug', 'docs'], next: 'x' }],
  ['mappings inside a list', '- name: a\n  weight: 1\n- name: b\n  weight: 2', [{ name: 'a', weight: 1 }, { name: 'b', weight: 2 }]],
  ['list inside a list item', '- - a\n  - b\n- c', [['a', 'b'], 'c']],
  ['list item with its value on the next line', '-\n  a: 1\n-\n- x', [{ a: 1 }, null, 'x']],
  ['value on the next line', 'key:\n  just text', { key: 'just text' }],
  ['comments everywhere', '# head\na: 1 # trailing\n  # indented comment\nb: "x # y" # real comment\nc: d#e', { a: 1, b: 'x # y', c: 'd#e' }],
  ['CRLF line endings and a BOM', '\uFEFFa: 1\r\nb:\r\n  - x\r\n', { a: 1, b: ['x'] }],
  ['document start marker', '---\na: 1', { a: 1 }],
  ['document start marker with a comment, and an end marker', '--- # config\na: 1\n...\n# done', { a: 1 }],
  ['root mapping may be indented', '  a: 1\n  b: 2', { a: 1, b: 2 }],
  ['colon without a space stays in a plain value', 'url: https://example.com:8080/x', { url: 'https://example.com:8080/x' }],
  ['tab after the colon', 'a:\t1', { a: 1 }],
  ['values keep inner spaces and lose trailing ones', 'a: some  words   ', { a: 'some  words' }],
  ['quoted keys', '"a b": 1\n\'c:d\': 2', { 'a b': 1, 'c:d': 2 }],
  ['plain keys stay strings', '1: one\ntrue: yes\nnull: x', { '1': 'one', true: 'yes', null: 'x' }],
  ['__proto__ is an ordinary key', '__proto__:\n  polluted: true', JSON.parse('{"__proto__":{"polluted":true}}')],
  // Found by the FC-038 fuzzer: only spaces and tabs are trimmed; other Unicode white space is content.
  ['no-break space is content', '\u00a0', '\u00a0'],
  ['ideographic space at the end of a value is kept', 'k: J\u3000 ', { k: 'J\u3000' }],
  ['no-break space before the colon stays in the key', 'k\u00a0: 1', { 'k\u00a0': 1 }],
  ['line separator at the end of a flow item is kept', 'k: [a\u2028, b\t]', { k: ['a\u2028', 'b'] }],
  ['indicator characters later in a key', 'a|b: 1\na>b: 2\na-b: 3', { 'a|b': 1, 'a>b': 2, 'a-b': 3 }],
  ['a root block scalar ends at the document end marker', '>+\n\nx\n...\n', '\nx\n'],
  ['a tab before a plain list item is separation', '-\tx\n- [-a, ?b]', ['x', ['-a', '?b']]],
];

const scalars: [input: string, expected: unknown][] = [
  ['null', null], ['Null', null], ['NULL', null], ['~', null],
  ['true', true], ['True', true], ['TRUE', true], ['false', false], ['False', false],
  ['yes', 'yes'], ['no', 'no'], ['on', 'on'], ['off', 'off'], ['nULL', 'nULL'],
  ['0', 0], ['-12', -12], ['+7', 7], ['007', 7], ['0o17', 15], ['0x1F', 31],
  ['1.5', 1.5], ['-0.25', -0.25], ['.5', 0.5], ['1.', 1], ['1e3', 1000], ['2.5E-2', 0.025],
  ['1.10', 1.1], ['v1.10', 'v1.10'], ['1_000', '1_000'], ['0x', '0x'], ['12:30', '12:30'],
  ['"quoted"', 'quoted'], ["'single'", 'single'], ["'it''s'", "it's"], ['""', ''], ["''", ''],
  ['"\\t\\n\\\\\\"\\/\\x41\\u00e9\\U0001F600\\0"', '\t\n\\"/Aé\u{1F600}\0'],
  ['"true"', 'true'], ['"10"', '10'], ['-x', '-x'], ['a-b', 'a-b'],
  ['[]', []], ['{}', {}], ['[a, "b c", 3, true, null]', ['a', 'b c', 3, true, null]],
  ['[a, b, ]', ['a', 'b']], ['[[1, 2], [], {x: 1}]', [[1, 2], [], { x: 1 }]],
  ['{a: 1, "b": [x, y], c}', { a: 1, b: ['x', 'y'], c: null }], ['{"a":1}', { a: 1 }],
  ['{url: http://x.io/a}', { url: 'http://x.io/a' }], ['[a b, c]  # comment', ['a b', 'c']],
];

const blockScalars: [name: string, input: string, expected: string][] = [
  ['literal keeps line breaks and clips the end', 'a: |\n  one\n    two\n\n  three\n\n\nb: x', 'one\n  two\n\nthree\n'],
  ['literal strip', 'a: |-\n  one\n  two\n\n', 'one\ntwo'],
  ['literal keep', 'a: |+\n  one\n\n\n', 'one\n\n\n'],
  ['folded joins lines', 'a: >\n  one\n  two\n\n  three\n', 'one two\nthree\n'],
  ['folded keeps more-indented lines', 'a: >-\n  one\n    code\n  two', 'one\n  code\ntwo'],
  ['comment-like text inside is content', 'a: |\n  # not a comment\n  x: y', '# not a comment\nx: y\n'],
  ['empty block scalar', 'a: |\nb: 1', ''],
  // Found by the FC-038 fuzzer: keep chomping kept no line breaks when the scalar had no content.
  ['empty keep scalar keeps its empty lines', 'a: |+\n  \n\nb: 1', '\n\n'],
  ['empty keep scalar at the end of the document', 'a: >+\n\n', '\n'],
  ['empty strip and clip scalars stay empty', 'a: |-\n\n', ''],
  ['leading empty lines no deeper than the first line', 'a: |\n \n  \n  x', '\n\nx\n'],
  ['a tab after the indentation is content', 'a: |\n  \t\nb: 1', '\t\n'],
  ['a tab-only line inside the scalar is content', 'a: |\n  x\n  \t\n  y', 'x\n\t\ny\n'],
];

const invalid: [name: string, input: string, code: YamlErrorCode, line: number, column: number][] = [
  ['anchor', 'a: &x 1', 'anchor', 1, 4],
  ['alias', 'a: 1\nb: *x', 'alias', 2, 4],
  ['anchor on a key', '&x a: 1', 'anchor', 1, 1],
  ['tag', 'a: !!str 1', 'tag', 1, 4],
  ['local tag', '- !thing x', 'tag', 1, 3],
  ['anchor in a flow list', 'a: [1, &x 2]', 'anchor', 1, 8],
  ['directive', '%YAML 1.2\n---\na: 1', 'directive', 1, 1],
  ['second document', 'a: 1\n---\nb: 2', 'multiple_documents', 2, 1],
  ['content after the end marker', 'a: 1\n...\nb: 2', 'multiple_documents', 3, 1],
  ['content on the start marker line', '--- a', 'unsupported', 1, 1],
  ['complex key', '? a\n: b', 'complex_key', 1, 1],
  ['flow collection as a key', '{a: 1}: b', 'syntax', 1, 7],
  ['merge key', 'base: {a: 1}\nx:\n  <<: {b: 2}', 'merge_key', 3, 3],
  ['merge key in a flow map', 'x: {<<: y}', 'merge_key', 1, 5],
  ['duplicate key', 'a: 1\nb: 2\na: 3', 'duplicate_key', 3, 1],
  ['duplicate key in a flow map', 'x: {a: 1, a: 2}', 'duplicate_key', 1, 11],
  ['tab indentation', 'a:\n\tb: 1', 'tab_indent', 2, 1],
  ['unexpected indentation', 'a: 1\n  b: 2', 'bad_indentation', 2, 3],
  ['plain value continued on the next line', 'a: one\n  two', 'bad_indentation', 2, 3],
  ['less indented sibling', 'a:\n    b: 1\n  c: 2', 'bad_indentation', 3, 3],
  ['list item after a key with a value', 'a: 1\n- b', 'syntax', 2, 1],
  // Found by the FC-038 fuzzer: these were read as the keys "- [x, {b", "- c" and "|a".
  ['list item holding ": " after a key with a value', 'a: 1\n- [x, {b: c}]', 'syntax', 2, 1],
  ['list item with a mapping inside a mapping', 'a:\n  b: 1\n  - c: 2', 'syntax', 3, 3],
  ['key starting with |', '|a: 1', 'syntax', 1, 2],
  ['key starting with >', '>a: 1', 'syntax', 1, 2],
  ['list item key starting with |', '- |a: 1', 'syntax', 1, 4],
  ['second key starting with |', 'a: 1\n|b: 2', 'syntax', 2, 1],
  ['flow map key starting with |', 'k: {|a: 1}', 'syntax', 1, 5],
  ['flow list item starting with >', 'k: [>a]', 'syntax', 1, 5],
  ['a lone - in a flow list', 'k: [-]', 'syntax', 1, 5],
  ['a lone ? as a flow map key', 'k: {?, a: 1}', 'syntax', 1, 5],
  ['a tab before a mapping in a list item', '- x\n-\tb: c', 'tab_indent', 2, 2],
  ['a tab before a list in a list item', '- \t- a', 'tab_indent', 1, 3],
  ['mapping on the same line as a key', 'a: b: c', 'syntax', 1, 5],
  ['list on the same line as a key', 'a: - b', 'syntax', 1, 4],
  ['text after a quoted value', 'a: "x" y', 'syntax', 1, 8],
  ['text after a flow list', 'a: [x] y', 'syntax', 1, 8],
  ['root text followed by more text', 'one\ntwo', 'syntax', 2, 1],
  ['key: value in a flow list', 'a: [x y: 1]', 'unsupported', 1, 8],
  ['empty flow entry', 'a: [x, , y]', 'syntax', 1, 8],
  ['multi-line flow list', 'a: [x,\n  y]', 'unterminated_flow', 1, 4],
  ['comment inside an open flow list', 'a: [x # ]', 'unterminated_flow', 1, 4],
  ['multi-line quoted string', 'a: "one\n  two"', 'unterminated_string', 1, 4],
  ['unknown escape', 'a: "\\q"', 'invalid_escape', 1, 5],
  ['short hex escape', 'a: "\\x4"', 'invalid_escape', 1, 5],
  ['code point too large', 'a: "\\U00110000"', 'invalid_escape', 1, 5],
  ['block indentation indicator', 'a: |2\n   x', 'unsupported', 1, 5],
  ['text after a block scalar header', 'a: | x\n  y', 'syntax', 1, 6],
  ['leading empty line indented more than the first line (fuzzer)', 'a: |-\n    \n  x', 'bad_indentation', 2, 3],
  ['a tab inside the indentation ends the block scalar (fuzzer)', 'a: |\n  x\n \t\n  y', 'bad_indentation', 4, 3],
  ['reserved indicator', 'a: @x', 'syntax', 1, 4],
  ['plain value starting with ]', 'a: ]', 'syntax', 1, 4],
  ['plain value starting with }', 'a: }', 'syntax', 1, 4],
  ['plain value starting with a comma', 'a: ,x', 'syntax', 1, 4],
  ['list item starting with ]', '- ]x', 'syntax', 1, 3],
  ['root value starting with }', '}', 'syntax', 1, 1],
  ['infinity', 'a: .inf', 'unsupported', 1, 4],
  ['NaN in a flow list', 'a: [.nan]', 'unsupported', 1, 5],
  ['integer beyond the safe range', 'id: 12345678901234567890', 'number_out_of_range', 1, 5],
  ['float overflow', 'a: 1e999', 'number_out_of_range', 1, 4],
  ['control character', 'a: 1\nb: x\u0007y', 'invalid_character', 2, 5],
  ['C1 control character', 'a: \u009b', 'invalid_character', 1, 4],
];

test('parses supported YAML into JSON values', () => {
  for (const [name, input, expected] of valid) {
    assert.deepEqual(parseYaml(input), { ok: true, value: expected }, name);
  }
});

test('resolves scalars with the YAML 1.2 core schema', () => {
  for (const [input, expected] of scalars) {
    assert.deepEqual(parseYaml(`v: ${input}`), { ok: true, value: { v: expected } }, input);
    assert.deepEqual(parseYaml(`- ${input}`), { ok: true, value: [expected] }, `list item ${input}`);
  }
});

test('parses literal and folded block scalars with chomping', () => {
  for (const [name, input, expected] of blockScalars) {
    const parsed = parseYaml(input);
    assert.ok(parsed.ok, name);
    assert.equal((parsed.value as Record<string, unknown>)['a'], expected, name);
  }
});

test('rejects unsupported or malformed YAML with a code, line and column', () => {
  for (const [name, input, code, line, column] of invalid) {
    const parsed = parseYaml(input);
    assert.equal(parsed.ok, false, name);
    if (parsed.ok) continue;
    assert.deepEqual({ code: parsed.error.code, line: parsed.error.line, column: parsed.error.column }, { code, line, column }, name);
    assert.ok(parsed.error.message.length > 0, name);
  }
});

test('error messages never repeat the input text', () => {
  const secret = 'ghp_SECRETVALUE123';
  const inputs = [
    `${secret}: &a 1`, `a: *${secret}`, `a: !${secret} x`, `${secret}: 1\n${secret}: 2`, `a: "${secret}\\q"`,
    `a: [${secret}`, `a: ${secret}: b`, `a: 1\n  ${secret}`, `${secret}\n${secret}`, `a: "${secret}`,
  ];
  for (const input of inputs) {
    const parsed = parseYaml(input);
    assert.equal(parsed.ok, false, input);
    if (!parsed.ok) assert.doesNotMatch(formatYamlError(parsed.error, '.proof.yml'), /SECRET/, input);
  }
});

test('a __proto__ key becomes an own property and leaves prototypes alone', () => {
  const parsed = parseYaml('__proto__: {polluted: true}\nx: {__proto__: 1}');
  assert.ok(parsed.ok);
  const value = parsed.value as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.ok(Object.hasOwn(value, '__proto__'));
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), JSON.parse('{"__proto__":{"polluted":true},"x":{"__proto__":1}}'));
});

test('a plain value continued on the next line points to block scalars', () => {
  const parsed = parseYaml('description: a long\n  sentence');
  assert.ok(!parsed.ok);
  assert.equal(parsed.error.code, 'bad_indentation');
  assert.match(parsed.error.message, /block scalar/);
  assert.deepEqual(parseYaml('description: >\n  a long\n  sentence'), { ok: true, value: { description: 'a long sentence\n' } });
});

test('quoted values may start with flow indicators', () => {
  assert.deepEqual(parseYaml('a: "]"\nb: \'}\'\nc: ",x"'), { ok: true, value: { a: ']', b: '}', c: ',x' } });
});

test('formatYamlError gives file:line:column: message', () => {
  const parsed = parseYaml('a: 1\nb: &x 2');
  assert.ok(!parsed.ok);
  assert.equal(formatYamlError(parsed.error, '.proof.yml'), `.proof.yml:2:4: ${parsed.error.message}`);
  assert.equal(formatYamlError(parsed.error), `2:4: ${parsed.error.message}`);
});

function expectError(input: string, code: YamlErrorCode, options?: YamlOptions): void {
  const parsed = parseYaml(input, options);
  assert.equal(parsed.ok, false);
  assert.equal(!parsed.ok && parsed.error.code, code);
}

test('limits nesting depth in block and flow style', () => {
  const depth = YAML_LIMITS.maxDepth;
  const okList = `${'- '.repeat(depth)}x`;
  assert.ok(parseYaml(okList).ok);
  expectError(`${'- '.repeat(depth + 1)}x`, 'too_deep');
  expectError(`${'['.repeat(10_000)}`, 'too_deep');
  expectError(`a: ${'['.repeat(100_000)}`, 'too_deep', { maxLineLength: 200_000 });
  expectError(`a: ${'{b: '.repeat(depth + 1)}`, 'too_deep');
  const nested = Array.from({ length: depth + 1 }, (_, i) => `${' '.repeat(i)}k:`).join('\n');
  expectError(nested, 'too_deep');
  assert.ok(parseYaml(nested, { maxDepth: depth + 1 }).ok);
  expectError('a: [[1]]', 'too_deep', { maxDepth: 2 });
});

test('limits line length and document size', () => {
  expectError(`a: ${'x'.repeat(YAML_LIMITS.maxLineLength)}`, 'line_too_long');
  assert.ok(parseYaml(`a: ${'x'.repeat(YAML_LIMITS.maxLineLength - 3)}`).ok);
  expectError('a: 1\nb: 123456', 'line_too_long', { maxLineLength: 8 });
  const parsed = parseYaml('a: 1\nb: 123456', { maxLineLength: 8 });
  assert.deepEqual(!parsed.ok && [parsed.error.line, parsed.error.column], [2, 9]);
  expectError('x'.repeat(YAML_LIMITS.maxBytes + 1), 'too_large');
  expectError('a: é', 'too_large', { maxBytes: 4 });
  assert.ok(parseYaml('a: é', { maxBytes: 5 }).ok);
});

test('stays linear on hostile inputs', () => {
  const inputs = [
    `${'a: 1\n'.repeat(100_000)}`.replace(/a: 1\n/g, (_, i: number) => `k${i}: 1\n`),
    `a: ${':'.repeat(16_000)}\n`.repeat(60),
    `- ${'[a, '.repeat(30)}${']'.repeat(30)}\n`.repeat(30_000),
    `a: "${'\\"'.repeat(8_000)}"\n`.repeat(60),
    `a: |\n${'  # x\n'.repeat(150_000)}`,
    `${'- \n'.repeat(1)}${'  \n'.repeat(300_000)}x`,
  ];
  for (const input of inputs) {
    const started = performance.now();
    parseYaml(input);
    assert.ok(performance.now() - started < 2_000, `took ${Math.round(performance.now() - started)} ms`);
  }
});

test('throws for invalid limits, which are programmer errors', () => {
  assert.throws(() => parseYaml('a: 1', { maxDepth: 0 }), RangeError);
  assert.throws(() => parseYaml('a: 1', { maxBytes: 1.5 }), RangeError);
  assert.throws(() => parseYaml('a: 1', { maxLineLength: Number.NaN }), RangeError);
});
