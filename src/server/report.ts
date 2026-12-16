import type { Category, Item, Reconciliation } from '../engine/reconcile.ts';
import { CATEGORY_HELP, CATEGORY_ORDER, TOLERANCE_PAISE } from '../engine/reconcile.ts';

const toPaise = (n: number) => Math.round(n * 100);

/** Every ₹ figure the reconciliation produced, in paise, plus the ₹1 tolerance and negative source amounts quoted as DATA_ERROR. */
export function knownFigures(r: Reconciliation): Set<number> {
  const set = new Set<number>([0, TOLERANCE_PAISE]);
  const add = (n: number | undefined | null) => {
    if (typeof n === 'number' && Number.isFinite(n)) set.add(Math.abs(toPaise(n)));
  };
  Object.values(r.totals).forEach(add);
  for (const t of Object.values(r.category_totals)) [t.books_tax, t.gstr2b_tax, t.claimable, t.at_risk, t.unclaimed].forEach(add);
  for (const item of r.items) {
    [item.claimable, item.at_risk, item.unclaimed].forEach(add);
    for (const s of [item.books, item.gstr2b]) if (s?.amounts) Object.values(s.amounts).forEach(add);
    for (const d of item.differences ?? []) [d.books, d.gstr2b, d.difference].forEach(add);
    if (item.category === 'DATA_ERROR') for (const m of item.reason.matchAll(/negative amount (-\d+(?:\.\d+)?)/g)) add(Number(m[1]));
  }
  for (const f of r.follow_ups) {
    add(f.at_risk);
    f.invoices.forEach((i) => add(i.at_risk));
  }
  for (const p of r.possible_matches) [p.books.tax, p.gstr2b.tax].forEach(add);
  return set;
}

/**
 * Money amounts in free text: anything written with ₹ / Rs / INR, or any
 * number with exactly two decimals. Plain integers (counts, line numbers,
 * years) are not money and are not checked.
 */
export function moneyMentions(text: string): Array<{ raw: string; paise: number }> {
  const out: Array<{ raw: string; paise: number }> = [];
  const re = /(?:₹|\bRs\.?|\bINR)\s*(-?[\d,]+(?:\.\d+)?)|(?<![\w.,/-])(-?\d{1,3}(?:,\d{2,3})*\.\d{2}|-?\d+\.\d{2})(?![\d])/gi;
  for (const m of text.matchAll(re)) {
    const raw = (m[1] ?? m[2] ?? '').trim();
    const value = Number(raw.replace(/,/g, ''));
    if (raw && Number.isFinite(value)) out.push({ raw: m[0].trim(), paise: Math.abs(toPaise(value)) });
  }
  return out;
}

/** Commas, when used, must group the Indian way: 1,67,51,131.47. */
const badGrouping = (raw: string) => raw.includes(',') && !/^-?\d{1,2}(?:,\d{2})*,\d{3}(?:\.\d+)?$/.test(raw);

/** Returns the money figures in the text that do not appear anywhere in the reconciliation, or whose commas are misplaced. */
export function untracedFigures(text: string, r: Reconciliation): string[] {
  const known = knownFigures(r);
  return [...new Set(moneyMentions(text).filter((m) => !known.has(m.paise) || badGrouping(m.raw.replace(/[^\d.,-]/g, '').replace(/^\.|[.,]+$/g, ''))).map((m) => m.raw))];
}

export const inr = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function compactForModel(r: Reconciliation, opts: { maxItems?: number } = {}): Record<string, unknown> {
  const flagged = r.items.filter((i) => i.category !== 'MATCHED');
  const max = opts.maxItems ?? 60;
  const impact = (i: Item) => Math.max(i.at_risk, i.unclaimed);
  return {
    case: r.case,
    inputs: r.inputs.map((i) => `${i.file}: ${i.data_rows} data rows (sha256 ${i.sha256.slice(0, 12)})`),
    totals_inr: Object.fromEntries(Object.entries(r.totals).map(([k, v]) => [k, inr(v)])),
    how_totals_are_computed: {
      books_itc_total: 'sum of IGST+CGST+SGST over every purchase-register row whose amounts can be read',
      gstr2b_itc_total: 'same, over every GSTR-2B row',
      claimable_itc: 'MATCHED rows: books tax; VALUE_MISMATCH rows: the lower of books tax and GSTR-2B tax, or 0 if flagged TAX_HEAD_MISMATCH',
      itc_at_risk: 'books_itc_total - claimable_itc',
      unclaimed_in_2b: 'GSTR-2B tax of MISSING_IN_BOOKS rows whose ITC is available',
    },
    counts: Object.fromEntries(Object.entries(r.counts).filter(([, v]) => v > 0)),
    category_totals_inr: Object.fromEntries(
      Object.entries(r.category_totals)
        .filter(([, t]) => t.count > 0)
        .map(([c, { count, ...sums }]) => [c, { count, ...Object.fromEntries(Object.entries(sums).filter(([, v]) => v !== 0).map(([k, v]) => [k, inr(v)])) }]),
    ),
    flagged_items: flagged.slice(0, max).map((i) => ({
      id: i.id,
      category: i.category,
      flags: i.flags.length ? i.flags : undefined,
      gstin: i.gstin,
      supplier: i.supplier_name,
      invoice_no: i.invoice_no,
      at_risk: i.at_risk ? inr(i.at_risk) : undefined,
      claimable: i.claimable ? inr(i.claimable) : undefined,
      unclaimed: i.unclaimed ? inr(i.unclaimed) : undefined,
      reason: i.reason,
      cite: i.citations.join(' + '),
    })),
    flagged_items_not_shown: Math.max(0, flagged.length - max),
    top_items_by_amount: [...flagged].sort((a, b) => impact(b) - impact(a)).slice(0, 5).map((i) => `${i.id} ${inr(impact(i))} ${i.at_risk >= i.unclaimed ? 'at risk' : 'unclaimed'}`),
    matched_items: r.counts.MATCHED,
    possible_matches: r.possible_matches.map((p) => p.message),
    warnings: r.warnings.map((w) => `${w.code} ${w.citation}: ${w.message}`),
    supplier_follow_ups: r.follow_ups.map((f) => ({ gstin: f.gstin, supplier: f.supplier_name, at_risk: inr(f.at_risk), invoices: f.invoices.map((i) => `${i.invoice_no} (${i.citation}, ${inr(i.at_risk)})`) })),
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function citeLink(caseName: string, citation: string): string {
  const m = citation.match(/^([\w.]+):L(\d+)$/);
  if (!m) return esc(citation);
  return `<a class="cite" href="/cases/${encodeURIComponent(caseName)}/source/${m[1]}#L${m[2]}">${esc(citation)}</a>`;
}

function amountsCell(item: Item, side: 'books' | 'gstr2b'): string {
  const s = item[side];
  if (!s) return '<span class="muted">—</span>';
  if (!s.amounts) return '<span class="muted">unreadable</span>';
  const a = s.amounts;
  return `${inr(a.taxable)}<br><span class="muted">IGST ${inr(a.igst)} · CGST ${inr(a.cgst)} · SGST ${inr(a.sgst)}</span>`;
}

/** Very small Markdown subset for the agent's summary: headings, bold, bullet lists, paragraphs, pipe tables. */
export function renderMarkdown(md: string): string {
  const inline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const lines = md.replace(/\r/g, '').split('\n');
  const html: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^\s*\|/.test(line)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i]!)) {
        const cells = lines[i]!.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      html.push(`<table>${rows.map((r, k) => `<tr>${r.map((c) => (k === 0 ? `<th>${inline(c)}</th>` : `<td>${inline(c)}</td>`)).join('')}</tr>`).join('')}</table>`);
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      html.push(`<h${h[1]!.length + 2}>${inline(h[2]!)}</h${h[1]!.length + 2}>`);
    } else if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) items.push(`<li>${inline(lines[i]!.replace(/^\s*[-*]\s+/, ''))}</li>`), i++;
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    } else if (line.trim()) {
      html.push(`<p>${inline(line)}</p>`);
    }
    i++;
  }
  return html.join('\n');
}

export interface ReportExtras {
  summary?: string;
  savedAt?: string;
  sessionUrl?: string;
  actions?: Array<{ kind: string; at: string; detail: string; link?: string }>;
}

export function renderReportHtml(r: Reconciliation, extras: ReportExtras = {}): string {
  const t = r.totals;
  const card = (label: string, value: number, how: string, tone = '') => `<div class="card ${tone}"><div class="label">${esc(label)}</div><div class="value">${inr(value)}</div><div class="how">${esc(how)}</div></div>`;
  const sections = CATEGORY_ORDER.filter((c) => r.counts[c] > 0)
    .map((c: Category) => {
      const rows = r.items
        .filter((i) => i.category === c)
        .map(
          (i) => `<tr id="${i.id}"><td class="mono">${i.id}</td><td><div class="mono">${esc(i.gstin)}</div><div class="muted">${esc(i.supplier_name)}</div></td><td class="mono">${esc(i.invoice_no)}</td><td>${amountsCell(i, 'books')}</td><td>${amountsCell(i, 'gstr2b')}</td><td class="num">${i.claimable ? inr(i.claimable) : ''}</td><td class="num risk">${i.at_risk ? inr(i.at_risk) : ''}${i.unclaimed ? `<div class="muted">unclaimed ${inr(i.unclaimed)}</div>` : ''}</td><td>${esc(i.reason)}${i.flags.length ? ` <span class="tag">${i.flags.join(', ')}</span>` : ''}<div>${i.citations.map((x) => citeLink(r.case, x)).join(' · ')}</div></td></tr>`,
        )
        .join('');
      const open = c === 'MATCHED' ? '' : ' open';
      return `<details${open}><summary><b>${c}</b> · ${r.counts[c]} · <span class="muted">${esc(CATEGORY_HELP[c])}</span></summary><table><tr><th>ID</th><th>Supplier</th><th>Invoice</th><th>Purchase register</th><th>GSTR-2B</th><th>Claimable</th><th>At risk</th><th>Why · source</th></tr>${rows}</table></details>`;
    })
    .join('\n');
  const warnings = r.warnings.length
    ? `<h2>Warnings</h2><ul>${r.warnings.map((w) => `<li><b>${w.code}</b> ${citeLink(r.case, w.citation)}: ${esc(w.message)}</li>`).join('')}</ul>`
    : '';
  const possible = r.possible_matches.length
    ? `<h2>Possible matches (need a person to confirm)</h2><ul>${r.possible_matches.map((p) => `<li>${citeLink(r.case, p.books.citation)} "${esc(p.books.invoice_no)}" ↔ ${citeLink(r.case, p.gstr2b.citation)} "${esc(p.gstr2b.invoice_no)}", tax ${inr(p.books.tax)}</li>`).join('')}</ul>`
    : '';
  const actions = extras.actions?.length
    ? `<h2>Approved actions</h2><ul>${extras.actions.map((a) => `<li><b>${esc(a.kind)}</b> ${esc(a.at)}: ${esc(a.detail)}${a.link ? ` (<a href="${esc(a.link)}">view</a>)` : ''}</li>`).join('')}</ul>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ITC reconciliation · ${esc(r.case)}</title><style>${STYLE}</style></head><body>
<header><a href="/">ReconForge</a> / ${esc(r.case)}${extras.sessionUrl ? ` · <a href="${esc(extras.sessionUrl)}">TrueForge session</a>` : ''}</header>
<main>
<h1>GST ITC reconciliation: ${esc(r.case)}</h1>
<p class="muted">Inputs: ${r.inputs.map((i) => `<a href="/cases/${encodeURIComponent(r.case)}/source/${i.file}">${esc(i.file)}</a> (${i.data_rows} rows, sha256 ${i.sha256.slice(0, 12)})`).join(' · ')}${extras.savedAt ? ` · saved ${esc(extras.savedAt)}` : ''} · engine ${r.engine_version}</p>
<div class="cards">
${card('ITC in purchase register', t.books_itc_total, 'Σ IGST+CGST+SGST, all readable rows')}
${card('ITC in GSTR-2B', t.gstr2b_itc_total, 'Σ IGST+CGST+SGST, all readable rows')}
${card('Claimable ITC', t.claimable_itc, 'MATCHED: books tax · MISMATCH: lower of the two (0 if wrong tax head)', 'good')}
${card('ITC at risk', t.itc_at_risk, 'books total − claimable', 'risk')}
${card('Unclaimed in GSTR-2B', t.unclaimed_in_2b, 'MISSING_IN_BOOKS with ITC available', 'warn')}
</div>
${extras.summary ? `<h2>Agent summary</h2><div class="summary">${renderMarkdown(extras.summary)}</div>` : ''}
${actions}
${possible}
${warnings}
<h2>Invoices by category</h2>
${sections}
</main></body></html>`;
}

export const STYLE = `
:root{--bg:#f7f7f5;--fg:#1d1d1b;--muted:#6b6b66;--card:#fff;--line:#e3e2dc;--accent:#1f5fbf;--good:#1e7a46;--risk:#b3261e;--warn:#8a5a00}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--fg:#ecebe6;--muted:#a19f97;--card:#1e1e1c;--line:#34332f;--accent:#7fb0ff;--good:#6fcf97;--risk:#ff8a80;--warn:#ffcc66}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
header{padding:10px 20px;border-bottom:1px solid var(--line);background:var(--card)}a{color:var(--accent)}main{max-width:1280px;margin:0 auto;padding:16px 20px 60px}
h1{font-size:22px;margin:8px 0}h2{font-size:17px;margin:24px 0 8px}.muted{color:var(--muted)}.mono,code{font-family:ui-monospace,Consolas,monospace;font-size:12.5px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;margin:14px 0}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px}
.card .label{color:var(--muted);font-size:12px}.card .value{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums}.card .how{color:var(--muted);font-size:11.5px}
.card.good .value{color:var(--good)}.card.risk .value{color:var(--risk)}.card.warn .value{color:var(--warn)}
table{border-collapse:collapse;width:100%;background:var(--card);margin:6px 0 12px}th,td{border:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}th{font-size:12px;color:var(--muted);font-weight:600}
td.num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}td.risk{color:var(--risk)}details{margin:8px 0}summary{cursor:pointer;padding:6px 0}
.tag{display:inline-block;font-size:11px;border:1px solid var(--line);border-radius:4px;padding:0 4px;color:var(--warn)}.summary{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:4px 16px}
tr:target,tr.hl{outline:2px solid var(--accent);background:color-mix(in srgb,var(--accent) 12%,transparent)}a.cite{font-family:ui-monospace,Consolas,monospace;font-size:12px}
form{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:14px;display:grid;gap:10px;max-width:640px}input,button{font:inherit;padding:6px 8px}button{cursor:pointer}
.box{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px 16px;margin:10px 0}pre{white-space:pre-wrap;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px}
@media (max-width:900px){main{padding:12px}td,th{padding:4px}table{display:block;overflow-x:auto}}
`;
