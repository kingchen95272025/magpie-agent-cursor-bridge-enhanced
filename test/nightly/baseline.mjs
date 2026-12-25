import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import platform from '../../lib/platform.js';

// Baseline helpers for the performance (D1–D6) and disk (E1–E8) reports
// (issue #62 batch 4): percentile summaries, per-platform baseline files under
// test/nightly/baselines/<platform>/ and a percent-change comparison against
// the previous baseline. Baseline files are committed after a stable run; the
// nightly report only warns on regressions (no hard threshold yet).

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function platformKey() {
  try {
    return platform.integrityKeyFor();
  } catch {
    return `${process.platform}-${process.arch}`;
  }
}

export function summarize(values) {
  const clean = values.filter((value) => Number.isFinite(value)).sort((left, right) => left - right);
  if (!clean.length) return {samples: 0, p50: null, p95: null, max: null, avg: null};
  const pick = (percent) => clean[Math.min(clean.length - 1, Math.max(0, Math.ceil((percent / 100) * clean.length) - 1))];
  const avg = clean.reduce((sum, value) => sum + value, 0) / clean.length;
  return {
    samples: clean.length,
    p50: Number(pick(50).toFixed(1)),
    p95: Number(pick(95).toFixed(1)),
    max: Number(clean[clean.length - 1].toFixed(1)),
    avg: Number(avg.toFixed(1))
  };
}

export function baselinePath(name, {root = repoRoot, key = platformKey()} = {}) {
  const base = process.env.CURSOR_BRIDGE_BASELINE_DIR || path.join(root, 'test/nightly/baselines');
  return path.join(base, key, `${name}.json`);
}

export function loadBaseline(name, options = {}) {
  try {
    return JSON.parse(fs.readFileSync(baselinePath(name, options), 'utf8'));
  } catch {
    return null;
  }
}

export function writeBaseline(name, payload, options = {}) {
  const file = baselinePath(name, options);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n');
  return file;
}

/** Flattens nested numeric metrics into `path -> number` for comparison. */
export function flattenMetrics(value, prefix = '', out = {}) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    out[prefix] = value;
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, entry] of Object.entries(value)) {
      flattenMetrics(entry, prefix ? `${prefix}.${key}` : key, out);
    }
  }
  return out;
}

export function compareMetrics(current, previous) {
  if (!previous) return {available: false, changes: []};
  const before = flattenMetrics(previous.metrics || previous);
  const now = flattenMetrics(current);
  const changes = [];
  for (const [key, value] of Object.entries(now)) {
    const baseline = before[key];
    if (!Number.isFinite(baseline) || baseline === 0) continue;
    const percent = ((value - baseline) / baseline) * 100;
    if (Math.abs(percent) < 0.05) continue;
    changes.push({
      metric: key,
      baseline: Number(baseline.toFixed(2)),
      current: Number(value.toFixed(2)),
      changePercent: Number(percent.toFixed(1))
    });
  }
  return {available: true, changes};
}

export function comparisonMarkdown(comparison) {
  if (!comparison?.available || !comparison.changes.length) return ['- 基线对比：暂无上一基线文件'];
  const lines = ['| 指标 | 上一基线 | 本次 | 变化 |', '|---|---|---|---|'];
  for (const change of comparison.changes) {
    lines.push(`| ${change.metric} | ${change.baseline} | ${change.current} | ${change.changePercent >= 0 ? '+' : ''}${change.changePercent}% |`);
  }
  return lines;
}

export function writeSuiteReport({outDir, name, title, environment, metrics, comparison, sections = []}) {
  const generatedAt = new Date().toISOString();
  fs.mkdirSync(outDir, {recursive: true});
  const payload = {
    schema: 1,
    kind: name,
    generatedAt,
    platform: platformKey(),
    environment,
    metrics,
    baselineComparison: comparison || {available: false, changes: []}
  };
  const jsonPath = path.join(outDir, `${name}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(payload, null, 2) + '\n');
  const lines = [`# ${title}`, '', `- Generated: ${generatedAt}`, `- Platform: ${platformKey()}`, `- Plugin: ${environment.pluginVersion}; engine: ${environment.engineVersion}`, ''];
  for (const section of sections) {
    lines.push(`## ${section.title}`, '', ...section.lines, '');
  }
  lines.push('## 基线对比', '', ...comparisonMarkdown(comparison), '');
  const mdPath = path.join(outDir, `${name}.md`);
  fs.writeFileSync(mdPath, lines.join('\n'));
  return {jsonPath, mdPath, payload};
}
