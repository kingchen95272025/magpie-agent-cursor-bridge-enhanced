import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {redact} from '../../control/diagnostics.js';

// Structured nightly report (issue #62): every scenario returns pass/fail/
// skipped plus samples and an optional reproduction hint. Strings are passed
// through the bridge diagnostics redactor before they are written.

function sanitize(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    const output = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'headers') continue;
      output[key] = sanitize(entry);
    }
    return output;
  }
  return value;
}

function markdownCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export function createReport({meta = {}} = {}) {
  const startedAt = new Date();
  const scenarios = [];
  return {
    add(entry) {
      scenarios.push(sanitize({
        id: entry.id,
        title: entry.title,
        status: entry.status,
        durationMs: entry.durationMs ?? 0,
        samples: entry.samples ?? [],
        untested: entry.untested ?? [],
        error: entry.error ? String(entry.error) : undefined,
        reproduction: entry.reproduction
      }));
    },
    json() {
      const summary = {
        total: scenarios.length,
        passed: scenarios.filter((entry) => entry.status === 'pass').length,
        failed: scenarios.filter((entry) => entry.status === 'fail').length,
        skipped: scenarios.filter((entry) => entry.status === 'skipped').length
      };
      return {
        schema: 1,
        kind: 'bridge-nightly-report',
        startedAt: startedAt.toISOString(),
        generatedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt.getTime(),
        environment: {
          platform: process.platform,
          arch: process.arch,
          osRelease: os.release(),
          node: process.version,
          host: os.hostname()
        },
        meta,
        summary,
        scenarios,
        untested: scenarios.flatMap((entry) => entry.untested.map((item) => ({scenario: entry.id, item})))
      };
    },
    markdown() {
      const report = this.json();
      const lines = [];
      lines.push('# Bridge nightly report');
      lines.push('');
      lines.push(`- Generated: ${report.generatedAt}`);
      lines.push(`- Platform: ${report.environment.platform} / ${report.environment.arch} (${report.environment.osRelease})`);
      lines.push(`- Node: ${report.environment.node}`);
      lines.push(`- Plugin: ${report.meta.pluginVersion ?? 'unknown'}; engine pin: ${report.meta.engineVersion ?? 'unknown'}`);
      lines.push(`- Summary: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.skipped} skipped (${report.summary.total} total)`);
      lines.push('');
      lines.push('| Scenario | Title | Status | Duration | Samples |');
      lines.push('|---|---|---|---|---|');
      for (const entry of report.scenarios) {
        lines.push(`| ${markdownCell(entry.id)} | ${markdownCell(entry.title)} | ${entry.status} | ${entry.durationMs} ms | ${entry.samples.length} |`);
      }
      const failed = report.scenarios.filter((entry) => entry.status === 'fail');
      if (failed.length) {
        lines.push('');
        lines.push('## Failures');
        for (const entry of failed) {
          lines.push('');
          lines.push(`### ${entry.id}: ${entry.title}`);
          lines.push('');
          lines.push('```text');
          lines.push(entry.error || 'unknown error');
          lines.push('```');
          if (entry.reproduction) {
            lines.push('');
            lines.push(`Reproduction: \`${entry.reproduction}\``);
          }
        }
      }
      const skipped = report.scenarios.filter((entry) => entry.status === 'skipped');
      if (skipped.length) {
        lines.push('');
        lines.push('## Skipped');
        for (const entry of skipped) {
          lines.push(`- ${entry.id}: ${entry.error || 'skipped'}`);
        }
      }
      if (report.untested.length) {
        lines.push('');
        lines.push('## Untested / limitations');
        for (const item of report.untested) {
          lines.push(`- ${item.scenario}: ${item.item}`);
        }
      }
      lines.push('');
      return lines.join('\n');
    },
    write({outDir, summaryFile = process.env.GITHUB_STEP_SUMMARY} = {}) {
      fs.mkdirSync(outDir, {recursive: true});
      const jsonPath = path.join(outDir, 'nightly-report.json');
      const mdPath = path.join(outDir, 'nightly-report.md');
      fs.writeFileSync(jsonPath, JSON.stringify(this.json(), null, 2) + '\n');
      const markdown = this.markdown();
      fs.writeFileSync(mdPath, markdown);
      if (summaryFile) {
        try {
          fs.appendFileSync(summaryFile, markdown + '\n');
        } catch {
          /* step summary is best effort */
        }
      }
      return {jsonPath, mdPath};
    }
  };
}
