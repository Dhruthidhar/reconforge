import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { toCsv } from '../engine/csv.ts';
import { reconcile, type ReconcileFailure, type Reconciliation } from '../engine/reconcile.ts';
import { inr, renderReportHtml } from './report.ts';
import { LEDGER, OUTBOX, outputDir, readInputs, resolveCase } from './workspace.ts';

export interface ActionRecord {
  kind: 'vendor_email' | 'journal_posting' | 'report_saved';
  at: string;
  detail: string;
  link?: string;
  inputs_hash: string;
  key: string;
}

const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
export const inputsHash = (r: Reconciliation) => createHash('sha256').update(r.inputs.map((i) => i.sha256).join('|')).digest('hex').slice(0, 16);

export function runReconciliation(caseName: string): Reconciliation | ReconcileFailure {
  const ref = resolveCase(caseName);
  const result = reconcile(ref.name, readInputs(ref));
  if (result.ok) writeFileSync(path.join(outputDir(ref.name), 'reconciliation.json'), JSON.stringify(result, null, 2));
  return result;
}

/** The saved reconciliation, refused when the input files changed after it was computed. */
export function currentReconciliation(caseName: string): Reconciliation {
  const ref = resolveCase(caseName);
  const file = path.join(outputDir(ref.name), 'reconciliation.json');
  if (!existsSync(file)) throw new Error(`no reconciliation for "${ref.name}" yet; call reconcile first`);
  const saved = JSON.parse(readFileSync(file, 'utf8')) as Reconciliation;
  const fresh = reconcile(ref.name, readInputs(ref));
  if (!fresh.ok || inputsHash(fresh) !== inputsHash(saved)) {
    throw new Error(`the input files of "${ref.name}" changed after the last reconciliation; call reconcile again before acting`);
  }
  return saved;
}

export function actions(caseName: string): ActionRecord[] {
  const file = path.join(outputDir(caseName), 'actions.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as ActionRecord[]) : [];
}

function recordAction(caseName: string, record: ActionRecord): void {
  const list = actions(caseName);
  list.push(record);
  writeFileSync(path.join(outputDir(caseName), 'actions.json'), JSON.stringify(list, null, 2));
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'supplier';

/** Writes a vendor follow-up e-mail to the mock outbox (workspace/outbox). Nothing leaves the machine. */
export function sendVendorFollowUp(caseName: string, gstin: string, note: string | undefined): { path: string; to: string; subject: string; body: string } {
  const r = currentReconciliation(caseName);
  const hash = inputsHash(r);
  const target = gstin.trim().toUpperCase();
  const follow = r.follow_ups.find((f) => f.gstin === target);
  if (!follow) {
    throw new Error(`no follow-up is needed for ${target}: it has no MISSING_IN_2B, VALUE_MISMATCH or BLOCKED_IN_2B invoices with ITC at risk. Suppliers that need one: ${r.follow_ups.map((f) => f.gstin).join(', ') || 'none'}`);
  }
  const key = `email:${target}`;
  if (actions(r.case).some((a) => a.key === key && a.inputs_hash === hash)) {
    throw new Error(`a follow-up to ${target} for these inputs is already in the outbox; not sending a duplicate`);
  }
  const to = `accounts@${slug(follow.supplier_name)}.example`;
  const subject = `GSTR-2B mismatch: ${follow.invoices.length} invoice(s), ITC ${inr(follow.at_risk)} on hold`;
  const lines = follow.invoices.map((i) => `  - ${i.invoice_no}: ${i.detail} (ITC on hold ${inr(i.at_risk)}; our ref ${i.item_id}, ${i.citation})`);
  const cleanNote = (note ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 1200);
  const body = [
    `Dear ${follow.supplier_name || 'Sir/Madam'} (GSTIN ${follow.gstin}),`,
    '',
    'While reconciling our purchase register with GSTR-2B for this period we found the following:',
    ...lines,
    '',
    'Please upload or amend these invoices in your GSTR-1/IFF so that they appear in our GSTR-2B, or let us know if our records are wrong.',
    ...(cleanNote ? ['', cleanNote] : []),
    '',
    'Regards,',
    'Accounts Payable',
  ].join('\n');
  const dir = path.join(OUTBOX, r.case);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${now().replace(/[:T]/g, '-').replace('Z', '')}-${target}.eml`);
  writeFileSync(file, `To: ${to}\nFrom: accounts-payable@buyer.example\nSubject: ${subject}\nX-ReconForge-Case: ${r.case}\nX-ReconForge-Inputs: ${hash}\n\n${body}\n`);
  recordAction(r.case, { kind: 'vendor_email', at: now(), detail: `to ${to}: ${subject}`, link: `/outbox/${encodeURIComponent(r.case)}/${encodeURIComponent(path.basename(file))}`, inputs_hash: hash, key });
  return { path: path.relative(path.dirname(OUTBOX), file).replace(/\\/g, '/'), to, subject, body };
}

/**
 * Moves ITC that is not claimable this period into an "ITC on hold" ledger
 * (workspace/ledger/journal.csv): one journal line pair per invoice, each
 * citing its source row. The total posted equals itc_at_risk.
 */
export function postItcJournal(caseName: string): { journal_id: string; lines: number; total: number; file: string } {
  const r = currentReconciliation(caseName);
  const hash = inputsHash(r);
  const key = 'journal';
  if (actions(r.case).some((a) => a.key === key && a.inputs_hash === hash)) {
    throw new Error(`the ITC hold journal for "${r.case}" and these inputs is already posted; not posting it twice`);
  }
  const items = r.items.filter((i) => i.books && i.at_risk > 0);
  if (items.length === 0) throw new Error('there is no ITC at risk, so there is nothing to post');
  const journalId = `JV-${r.case}-${hash.slice(0, 6)}`.toUpperCase();
  const date = now().slice(0, 10);
  const rows: Array<Array<string | number>> = [];
  let total = 0;
  for (const i of items) {
    const narration = `${i.id} ${i.category} ${i.gstin} inv ${i.invoice_no}`;
    rows.push([journalId, date, r.case, 'ITC on hold (GSTR-2B reconciliation)', i.at_risk.toFixed(2), '', narration, i.citations[0]!]);
    rows.push([journalId, date, r.case, 'Input tax credit (IGST+CGST+SGST)', '', i.at_risk.toFixed(2), narration, i.citations[0]!]);
    total += Math.round(i.at_risk * 100);
  }
  const file = path.join(LEDGER, 'journal.csv');
  if (!existsSync(file)) writeFileSync(file, toCsv([['journal_id', 'date', 'case', 'account', 'debit', 'credit', 'narration', 'source']]));
  appendFileSync(file, toCsv(rows));
  const totalRupees = total / 100;
  recordAction(r.case, { kind: 'journal_posting', at: now(), detail: `${journalId}: ${items.length} invoice(s), ${inr(totalRupees)} moved to "ITC on hold"`, link: '/ledger', inputs_hash: hash, key });
  return { journal_id: journalId, lines: rows.length, total: totalRupees, file: 'workspace/ledger/journal.csv' };
}

export const MAX_FOLLOW_UPS = 5;

export interface PlannedAction {
  tool: 'send_vendor_followup' | 'post_itc_journal';
  args: { case: string; gstin?: string };
  why: string;
  key: string;
}

/** The consequential actions a reconciliation calls for: e-mails to the 5 suppliers with most ITC at risk, then the hold journal. */
export function plannedActions(r: Reconciliation): PlannedAction[] {
  const out: PlannedAction[] = r.follow_ups.slice(0, MAX_FOLLOW_UPS).map((f) => ({
    tool: 'send_vendor_followup',
    args: { case: r.case, gstin: f.gstin },
    why: `${f.supplier_name}: ${f.invoices.length} invoice(s), ITC ${inr(f.at_risk)} on hold`,
    key: `email:${f.gstin}`,
  }));
  if (r.totals.itc_at_risk > 0) out.push({ tool: 'post_itc_journal', args: { case: r.case }, why: `move ITC at risk ${inr(r.totals.itc_at_risk)} to "ITC on hold"`, key: 'journal' });
  return out;
}

const isDeclined = (a: PlannedAction, declined: string[]) =>
  declined.some((d) => (a.args.gstin ? d.toUpperCase().includes(a.args.gstin) : /journal/i.test(d)));

/** Planned actions that were neither carried out for these inputs nor reported as denied by the user. */
export function pendingActions(r: Reconciliation, declined: string[]): PlannedAction[] {
  const hash = inputsHash(r);
  const done = new Set(actions(r.case).filter((a) => a.inputs_hash === hash).map((a) => a.key));
  return plannedActions(r).filter((a) => !done.has(a.key) && !isDeclined(a, declined));
}

export function saveReport(caseName: string, summary: string, sessionUrl: string | undefined, declined: string[] = []): { json: string; html: string } {
  const r = currentReconciliation(caseName);
  const dir = outputDir(r.case);
  const savedAt = now();
  const hash = inputsHash(r);
  const acts = actions(r.case).filter((a) => a.inputs_hash === hash);
  const denied = plannedActions(r)
    .filter((a) => isDeclined(a, declined) && !acts.some((x) => x.key === a.key))
    .map((a) => ({ kind: a.tool === 'post_itc_journal' ? 'journal_posting' : 'vendor_email', at: savedAt, detail: `NOT DONE (denied by the user): ${a.why}` }));
  const shown = [...acts, ...denied];
  writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ ...r, summary, saved_at: savedAt, session_url: sessionUrl, actions: acts, denied_actions: denied }, null, 2));
  writeFileSync(path.join(dir, 'report.md'), summary);
  writeFileSync(path.join(dir, 'report.html'), renderReportHtml(r, { summary, savedAt, sessionUrl, actions: shown }));
  return { json: `workspace/outputs/${r.case}/report.json`, html: `/cases/${encodeURIComponent(r.case)}` };
}
