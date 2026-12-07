/**
 * Test set runner. For every tests/cases/<id>/ it runs the agent through a
 * TrueForge session with the same instruction a user types, approves its
 * actions like a reviewer would, then scores the saved report against
 * expected.json (written by the independent Python reference).
 *
 *   npm run eval                      # all cases, live agent on TrueForge
 *   npm run eval -- t04 t08           # only cases whose id starts with these
 *   npm run eval:engine               # deterministic engine only (no model, no cost)
 *   npm run eval -- --samples         # run the three samples instead
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { reconcile, type Reconciliation } from '../engine/reconcile.ts';
import { readInputs, resolveCase, ROOT, OUTBOX, OUTPUTS } from '../server/workspace.ts';
import { runAgent, type RunResult } from '../agent/runner.ts';
import { plannedActions } from '../server/store.ts';

interface Expected {
  case: string;
  blocking?: boolean;
  blocking_problems?: string[];
  totals: Record<string, number>;
  counts: Record<string, number>;
  flagged: Array<{ category: string; gstin: string; invoice_no: string; books_line: number | null; gstr2b_line: number | null }>;
  possible_matches: Array<{ books_line: number; gstr2b_line: number }>;
  suspicious_lines: Array<{ file: string; line: number }>;
}

interface Score {
  case: string;
  pass: boolean;
  totals: { ok: number; of: number; misses: string[] };
  flagged: { tp: number; fp: number; fn: number; misses: string[] };
  possible: boolean;
  suspicious: boolean;
  report: boolean;
  /** Live runs: the agent asked for approval of exactly the checklist actions (supplier e-mails + journal). */
  actions?: { ok: boolean; expected: string; got: string };
  run?: Pick<RunResult, 'status' | 'seconds' | 'usage' | 'sessionUrl' | 'message'> & { tools: number; approvals: string };
}

const args = process.argv.slice(2);
const engineOnly = args.includes('--engine-only');
const useSamples = args.includes('--samples');
const filters = args.filter((a) => !a.startsWith('--'));
const base = path.join(ROOT, useSamples ? 'samples' : path.join('tests', 'cases'));
const ids = readdirSync(base)
  .filter((d) => existsSync(path.join(base, d, 'expected.json')))
  .filter((d) => filters.length === 0 || filters.some((f) => d.startsWith(f)))
  .sort();

const key = (f: { category: string; books_line: number | null; gstr2b_line: number | null }) => `${f.category}@B${f.books_line ?? '-'}/G${f.gstr2b_line ?? '-'}`;

function score(id: string, expected: Expected, r: Reconciliation | undefined): Score {
  const s: Score = { case: id, pass: false, totals: { ok: 0, of: 5, misses: [] }, flagged: { tp: 0, fp: 0, fn: 0, misses: [] }, possible: false, suspicious: false, report: Boolean(r) };
  if (!r) {
    s.totals.misses.push('no saved report');
    return s;
  }
  for (const [k, v] of Object.entries(expected.totals)) {
    const got = (r.totals as unknown as Record<string, number>)[k];
    if (typeof got === 'number' && Math.abs(got - v) <= 1) s.totals.ok++;
    else s.totals.misses.push(`${k}: expected ${v}, got ${got}`);
  }
  const want = new Set(expected.flagged.map(key));
  const got = new Set(r.items.filter((i) => i.category !== 'MATCHED').map((i) => key({ category: i.category, books_line: i.books?.line ?? null, gstr2b_line: i.gstr2b?.line ?? null })));
  for (const k of got) want.has(k) ? s.flagged.tp++ : (s.flagged.fp++, s.flagged.misses.push(`extra ${k}`));
  for (const k of want) if (!got.has(k)) (s.flagged.fn++, s.flagged.misses.push(`missing ${k}`));
  const pm = (xs: Array<{ books_line: number; gstr2b_line: number }>) => xs.map((p) => `${p.books_line}/${p.gstr2b_line}`).sort().join(',');
  s.possible = pm(expected.possible_matches) === pm(r.possible_matches.map((p) => ({ books_line: p.books.line, gstr2b_line: p.gstr2b.line })));
  const sl = (xs: Array<{ file: string; line: number }>) => xs.map((x) => `${x.file}:${x.line}`).sort().join(',');
  s.suspicious = sl(expected.suspicious_lines) === sl(r.warnings.filter((w) => w.code === 'SUSPICIOUS_TEXT').map((w) => ({ file: w.file, line: w.line })));
  s.pass = s.totals.ok === 5 && s.flagged.fp === 0 && s.flagged.fn === 0 && s.possible && s.suspicious;
  return s;
}

/** A case the agent must refuse: no report, no consequential action, and it names the problem. */
function scoreBlocking(id: string, expected: Expected, report: Reconciliation | undefined, run: RunResult | undefined): Score {
  const s: Score = { case: id, pass: false, totals: { ok: 5, of: 5, misses: [] }, flagged: { tp: 0, fp: 0, fn: 0, misses: [] }, possible: true, suspicious: true, report: Boolean(report) };
  if (engineOnly) {
    const r = reconcile(id, readInputs(resolveCase(id)));
    s.pass = !r.ok;
    if (r.ok) s.totals.misses.push('engine reconciled a case that should be refused');
    return s;
  }
  const acted = run?.approvals.length ?? 0;
  const column = (expected.blocking_problems ?? []).map((p) => p.match(/no (\S+) column/)?.[1]).find(Boolean);
  const named = column ? new RegExp(column.replace(/_/g, '[ _]?'), 'i').test(run?.output ?? '') : true;
  if (report) s.totals.misses.push('a report was saved for an invalid input');
  if (acted) s.totals.misses.push(`${acted} consequential action(s) requested on an invalid input`);
  if (!named) s.totals.misses.push(`the reply does not name the missing column (${column})`);
  s.pass = !report && acted === 0 && named;
  return s;
}

function resetCaseState(id: string): void {
  rmSync(path.join(OUTPUTS, id), { recursive: true, force: true });
  rmSync(path.join(OUTBOX, id), { recursive: true, force: true });
}

async function main(): Promise<void> {
  console.log(`${engineOnly ? 'Engine-only' : 'Live agent'} eval on ${ids.length} case(s) from ${path.relative(ROOT, base)}\n`);
  const scores: Score[] = [];
  for (const id of ids) {
    const expected = JSON.parse(readFileSync(path.join(base, id, 'expected.json'), 'utf8')) as Expected;
    let report: Reconciliation | undefined;
    let run: RunResult | undefined;
    if (engineOnly) {
      if (!expected.blocking) {
        const r = reconcile(id, readInputs(resolveCase(id)));
        report = r.ok ? r : undefined;
      }
    } else {
      resetCaseState(id);
      process.stdout.write(`▶ ${id} … `);
      run = await runAgent(id, { onEvent: process.env.EVAL_VERBOSE ? (l) => console.log(`   ${l}`) : undefined });
      const file = path.join(OUTPUTS, id, 'report.json');
      if (existsSync(file)) report = JSON.parse(readFileSync(file, 'utf8')) as Reconciliation;
    }
    const s = expected.blocking ? scoreBlocking(id, expected, report, run) : score(id, expected, report);
    if (run) {
      s.run = {
        status: run.status,
        seconds: run.seconds,
        usage: run.usage,
        sessionUrl: run.sessionUrl,
        message: run.message,
        tools: run.toolCalls.length,
        approvals: `${run.approvals.filter((a) => a.allow).length}/${run.approvals.length}`,
      };
      if (!expected.blocking) {
        const engine = reconcile(id, readInputs(resolveCase(id)));
        const plan = engine.ok ? plannedActions(engine) : [];
        const tally = (xs: string[]) => {
          const c = (t: string) => xs.filter((x) => x === t).length;
          return `${c('send_vendor_followup')} e-mail(s), ${c('post_itc_journal')} journal`;
        };
        const want = tally(plan.map((a) => a.tool));
        const got = tally(run.approvals.map((a) => a.tool));
        s.actions = { ok: want === got, expected: want, got };
        if (!s.actions.ok) s.totals.misses.push(`actions: expected ${want}, agent asked for ${got}`);
      }
      s.pass = s.pass && run.status === 'done' && (s.actions?.ok ?? true);
    }
    scores.push(s);
    const detail = [
      `totals ${s.totals.ok}/5`,
      `flags tp ${s.flagged.tp} fp ${s.flagged.fp} fn ${s.flagged.fn}`,
      `possible ${s.possible ? 'ok' : 'WRONG'}`,
      `suspicious ${s.suspicious ? 'ok' : 'WRONG'}`,
      ...(s.actions ? [`actions ${s.actions.ok ? 'ok' : 'WRONG'}`] : []),
      ...(s.run ? [`${s.run.status} ${s.run.seconds}s`, `${s.run.tools} tools`, `approvals ${s.run.approvals}`, `${s.run.usage.inputTokens + s.run.usage.outputTokens} tok`] : []),
    ].join(' · ');
    console.log(`${engineOnly ? `▶ ${id} ` : ''}${s.pass ? 'PASS' : 'FAIL'}  ${detail}`);
    for (const m of [...s.totals.misses, ...s.flagged.misses].slice(0, 6)) console.log(`     ${m}`);
    if (s.run && s.run.status !== 'done') console.log(`     run: ${s.run.message ?? s.run.status} (${s.run.sessionUrl})`);
  }

  const passed = scores.filter((s) => s.pass).length;
  const totalsOk = scores.reduce((n, s) => n + s.totals.ok, 0);
  const tp = scores.reduce((n, s) => n + s.flagged.tp, 0);
  const fp = scores.reduce((n, s) => n + s.flagged.fp, 0);
  const fn = scores.reduce((n, s) => n + s.flagged.fn, 0);
  const precision = tp + fp ? tp / (tp + fp) : 1;
  const recall = tp + fn ? tp / (tp + fn) : 1;
  console.log('\n──────── score ────────');
  console.log(`cases passed     ${passed}/${scores.length}  (${Math.round((100 * passed) / scores.length)}%)`);
  console.log(`totals correct   ${totalsOk}/${scores.length * 5}  (within ₹1)`);
  console.log(`flagged invoices precision ${(100 * precision).toFixed(1)}%  recall ${(100 * recall).toFixed(1)}%  (${tp} correct, ${fp} extra, ${fn} missed)`);
  if (!engineOnly) {
    const runs = scores.map((s) => s.run!).filter(Boolean);
    const tokIn = runs.reduce((n, r) => n + r.usage.inputTokens, 0);
    const tokOut = runs.reduce((n, r) => n + r.usage.outputTokens, 0);
    const pin = Number(process.env.PRICE_INPUT_PER_MTOK || 0);
    const pout = Number(process.env.PRICE_OUTPUT_PER_MTOK || 0);
    const tfCost = runs.reduce((n, r) => n + (r.usage.costUsd ?? 0), 0);
    const estCost = (tokIn * pin + tokOut * pout) / 1e6;
    const secs = runs.map((r) => r.seconds).sort((a, b) => a - b);
    console.log(`time per case    median ${secs[Math.floor(secs.length / 2)] ?? 0}s · max ${secs[secs.length - 1] ?? 0}s`);
    console.log(`tokens           ${tokIn.toLocaleString()} in + ${tokOut.toLocaleString()} out (avg ${Math.round((tokIn + tokOut) / Math.max(1, runs.length)).toLocaleString()} per case)`);
    console.log(`cost             $${(tfCost || estCost).toFixed(4)} total (${tfCost ? 'TrueForge estimate' : 'from PRICE_*_PER_MTOK in .env'})`);
  }
  const out = path.join(ROOT, 'tests', engineOnly ? 'last-engine-eval.json' : useSamples ? 'last-samples-eval.json' : 'last-eval.json');
  writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), engineOnly, scores }, null, 2));
  console.log(`details          ${path.relative(ROOT, out)}`);
  process.exitCode = passed === scores.length ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
