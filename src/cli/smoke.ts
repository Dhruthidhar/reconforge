// Quick engine check: npx tsx src/cli/smoke.ts <case-dir>...
import { readFileSync } from 'node:fs';
import { reconcile } from '../engine/reconcile.ts';

for (const dir of process.argv.slice(2)) {
  const r = reconcile(dir, { books: readFileSync(`${dir}/purchase_register.csv`, 'utf8'), gstr2b: readFileSync(`${dir}/gstr2b.csv`, 'utf8') });
  if (!r.ok) {
    console.log(dir, 'FAILED', r.errors);
    continue;
  }
  const counts = Object.fromEntries(Object.entries(r.counts).filter(([, v]) => v));
  console.log(dir, JSON.stringify(r.totals), JSON.stringify(counts), 'possible', r.possible_matches.length, 'warn', r.warnings.map((w) => `${w.code}@${w.line}`).join(' '));
}
