// Fills docs/brief/brief.html and docs/slides/slides.html with the numbers from
// tests/last-eval.json + tests/last-engine-eval.json and prints them to PDF
// with headless Chrome/Edge.  Usage: node scripts/build-docs.mjs [repo-url]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => JSON.parse(readFileSync(path.join(ROOT, p), 'utf8'));
const live = read(process.env.EVAL_FILE || 'tests/last-eval.json').scores;
const engine = read('tests/last-engine-eval.json').scores;
const repo = process.argv[2] || process.env.REPO_URL || 'github.com/<team>/reconforge';

const sum = (xs, f) => xs.reduce((n, x) => n + f(x), 0);
const pr = (xs) => {
  const tp = sum(xs, (s) => s.flagged.tp), fp = sum(xs, (s) => s.flagged.fp), fn = sum(xs, (s) => s.flagged.fn);
  return { p: tp + fp ? tp / (tp + fp) : 1, r: tp + fn ? tp / (tp + fn) : 1 };
};
const pct = (x) => `${(100 * x).toFixed(1).replace(/\.0$/, '')}%`;
const runs = live.map((s) => s.run).filter(Boolean);
const secs = runs.map((r) => r.seconds).sort((a, b) => a - b);
const median = secs[Math.floor(secs.length / 2)] ?? 0;
const tokens = Math.round(sum(runs, (r) => r.usage.inputTokens + r.usage.outputTokens) / Math.max(1, runs.length));
const costTf = sum(runs, (r) => r.usage.costUsd ?? 0);
const scored = live.filter((s) => s.actions);
const actionsOk = scored.filter((s) => s.actions.ok).length;
const enginePr = pr(engine), livePr = pr(live);
const vars = {
  REPO_URL: repo,
  ENGINE_CASES: `${engine.filter((s) => s.pass).length}/${engine.length}`,
  LIVE_CASES: `${live.filter((s) => s.pass).length}/${live.length}`,
  LIVE_CASES_SHORT: `${live.filter((s) => s.pass).length}/${live.length}`,
  ENGINE_TOTALS: `${sum(engine, (s) => s.totals.ok)}/${engine.length * 5}`,
  LIVE_TOTALS: `${sum(live, (s) => s.totals.ok)}/${live.length * 5}`,
  LIVE_TOTALS_PCT: pct(sum(live, (s) => s.totals.ok) / (live.length * 5)),
  ENGINE_PR: `${pct(enginePr.p)} / ${pct(enginePr.r)}`,
  LIVE_PR: `${pct(livePr.p)} / ${pct(livePr.r)}`,
  LIVE_P: pct(livePr.p),
  LIVE_R: pct(livePr.r),
  LIVE_ACTIONS: `${actionsOk}/${scored.length} cases`,
  LIVE_TIME: `${median} s`,
  LIVE_TIME_SHORT: `${Math.round(median)} s`,
  LIVE_TOKENS: tokens.toLocaleString('en-US'),
  LIVE_COST: costTf ? `$${costTf.toFixed(2)}` : '$0 (free tier)',
  LIVE_COST_SHORT: costTf ? `$${costTf.toFixed(2)}` : '$0',
  EXTRA_MODELS: process.env.EXTRA_MODELS_HTML || '',
};

const browsers = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];
const browser = browsers.find((b) => existsSync(b));
if (!browser) throw new Error('Chrome or Edge not found');
const profile = mkdtempSync(path.join(os.tmpdir(), 'reconforge-pdf-'));

for (const [src, out] of [
  ['docs/brief/brief.html', 'docs/ReconForge-brief.pdf'],
  ['docs/slides/slides.html', 'docs/ReconForge-slides.pdf'],
]) {
  let html = readFileSync(path.join(ROOT, src), 'utf8');
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (const [k, v] of Object.entries(vars)) html = html.replaceAll(`{{${k}}}`, k === 'EXTRA_MODELS' ? v : esc(v));
  const left = html.match(/\{\{[A-Z_]+\}\}/g);
  if (left) throw new Error(`${src}: unfilled ${[...new Set(left)].join(', ')}`);
  const filled = path.join(path.dirname(path.join(ROOT, src)), `.${path.basename(src, '.html')}.filled.html`);
  writeFileSync(filled, html);
  execFileSync(browser, ['--headless=new', '--disable-gpu', '--no-pdf-header-footer', `--user-data-dir=${profile}`, `--print-to-pdf=${path.join(ROOT, out)}`, pathToFileURL(filled).href], { stdio: 'ignore' });
  console.log(`wrote ${out}`);
}
console.log(vars);
