# forge-core/evidence

The evidence model every product reports in, and two renderers: Markdown for a PR comment and SARIF 2.1.0 for GitHub code scanning. A `Report` holds what one tool run found about one subject; each `Finding` says what is wrong, how sure the tool is and where it saw it.

```ts
import { parseReport, renderMarkdown, renderSarif, type Report } from 'forge-core/evidence';
```

## The model

| Type | Fields |
| --- | --- |
| `Report` | `tool`, `version`, `subject`, `findings`, `summary`, `generatedAt` |
| `ReportSubject` | `kind` (such as `pull_request` or `package`), `name` (such as `octo/repo#12`), optional `url` |
| `Finding` | `id`, `ruleId`, `title`, `severity`, `confidence` (0 to 1), `message`, `evidence`, `links` |
| `EvidenceSpan` | `file`, `startLine`, `endLine` (1-based and inclusive), optional `snippet` |
| `FindingLink` | `label` and an `http` or `https` `url` |

Severities, lowest first, are `info`, `low`, `medium`, `high` and `critical` (`SEVERITIES`). Each type has a schema (`reportSchema`, `findingSchema`, ...) built with [forge-core/schema](schema.md), with length caps on every string.

## Main calls

| Call | What it does |
| --- | --- |
| `parseReport(value)` | Validates an untrusted value (for example JSON from another process) as a `Report`: `Result<Report, SchemaIssue[]>`. On top of the schema, each span needs `endLine >= startLine` |
| `renderMarkdown(report, { maxFindings?, maxSnippetLines? })` | A PR comment: a hidden marker line, a summary line, a table sorted by severity and a collapsible section per finding. Shows 50 findings and 30 snippet lines by default; the rest are counted |
| `reportMarker(tool)`, `hasReportMarker(body, tool)` | The hidden `<!-- forge-core:report tool=... -->` first line, and whether a comment body starts with it, so a later run can update the same comment |
| `toSarif(report)`, `renderSarif(report)` | A SARIF 2.1.0 log with one run, as an object or as pretty-printed JSON ready to upload |
| `sarifLevel(severity)` | `info` and `low` → `note`, `medium` → `warning`, `high` and `critical` → `error` |
| `sortFindings`, `compareFindings` | Display order: severity, then confidence, then first file and line, then id, so output is stable |
| `countBySeverity(findings)` | A count for every severity, 0 when unused |
| `escapeText`, `escapeBlock` | The escapers `renderMarkdown` uses, for products that write their own Markdown around untrusted text |
| `artifactUri(file)` | A repository path as the relative URI reference SARIF requires |

## Errors

`parseReport` is the only call that can fail on data: it returns every schema issue with its path (see [schema errors](schema.md#errors)). The renderers expect a valid report. `renderMarkdown` throws a `RangeError` for a `maxFindings` or `maxSnippetLines` that is not a positive integer.

## Security notes

- **Report text is untrusted.** Titles, messages, file names and snippets often come from a pull request or a model, so `renderMarkdown` escapes all of it: text cannot open HTML tags or comments, add links (bare URLs included), start new table cells, headings or lists, or mention (notify) users, because `@`, `://` and `www.` get a zero-width space. Snippets go in a fenced code block whose fence is longer than any run of backticks inside. A fuzz test checks these promises on every run.
- **Only http and https links are rendered as links**, and only after parsing with `new URL`; anything else is shown as escaped text.
- **The Markdown length is not capped.** GitHub refuses comment bodies over 65,536 characters, so check the length before posting, or lower `maxFindings` and `maxSnippetLines`.
- **SARIF text is copied as data** (JSON escaping keeps it safe). File paths become relative URI references: backslashes become `/`, empty and `.` segments are dropped so a path cannot turn absolute, and each segment is percent-encoded. Curly braces in messages are doubled, because SARIF reads `{0}` as a placeholder. A finding with no evidence has no location, and GitHub code scanning does not show such a result.

## Example

This example renders a one-finding report for a PR comment and for code scanning; its test parses the SARIF output with `JSON.parse`:

```ts
// examples/evidence.ts
import { renderMarkdown, renderSarif, type Report } from 'forge-core/evidence';

/** Builds a one-finding report and renders it for a PR comment and for code scanning. */
export function renderExampleReport(generatedAt: string): { markdown: string; sarif: string } {
  const report: Report = {
    tool: 'proof',
    version: '0.1.0',
    subject: { kind: 'pull_request', name: 'octo/repo#12' },
    summary: 'One test file changed without a matching source change.',
    generatedAt,
    findings: [
      {
        id: 'tests-only-1',
        ruleId: 'tests-only',
        title: 'Only tests changed',
        severity: 'low',
        confidence: 0.8,
        message: 'The PR edits a test but no code under src/.',
        evidence: [{ file: 'src/add.test.ts', startLine: 3, endLine: 5 }],
        links: [],
      },
    ],
  };
  return { markdown: renderMarkdown(report), sarif: renderSarif(report) };
}
```

To post the Markdown as one comment that later runs update instead of adding new ones, use `upsertStickyComment` in `forge-core/github`.
