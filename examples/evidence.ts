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
