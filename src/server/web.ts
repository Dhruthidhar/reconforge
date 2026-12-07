import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import express, { type Express } from 'express';
import { parseCsv } from '../engine/csv.ts';
import { config } from '../config.ts';
import { renderReportHtml, STYLE } from './report.ts';
import { actions, runReconciliation } from './store.ts';
import { CASE_NAME, INPUTS, LEDGER, listCases, OUTBOX, outputDir, readInputs, resolveCase } from './workspace.ts';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><header><a href="/">ReconForge</a> · <a href="${esc(config.trueforgeUrl)}" target="_blank">TrueForge</a> · <a href="/outbox">Outbox</a> · <a href="/ledger">Ledger</a></header><main>${body}</main></body></html>`;

export const INSTRUCTION = (caseName: string) => `Reconcile GST ITC for case ${caseName}`;

export function mountWeb(app: Express): void {
  app.get('/', (_req, res) => {
    const rows = listCases()
      .filter((c) => c.source !== 'tests')
      .map((c) => {
        const hasReport = existsSync(path.join(outputDir(c.name), 'report.html'));
        return `<tr><td class="mono">${esc(c.name)}</td><td>${c.source === 'inputs' ? 'uploaded' : 'sample'}</td><td>${c.files.map((f) => `<a href="/cases/${encodeURIComponent(c.name)}/source/${f}">${esc(f)}</a>`).join(' · ')}</td><td><a href="/cases/${encodeURIComponent(c.name)}">${hasReport ? 'report' : 'preview'}</a></td><td><code>${esc(INSTRUCTION(c.name))}</code></td></tr>`;
      })
      .join('');
    res.type('html').send(
      page(
        'ReconForge',
        `<h1>ReconForge · GST ITC reconciliation desk</h1>
<p class="muted">1) Load a case below. 2) In <a href="${esc(config.trueforgeUrl)}" target="_blank">TrueForge</a>, start a chat with the <b>${esc(config.agentName)}</b> agent and type the instruction. 3) Approve or reject the agent's actions there. The report appears here.</p>
<h2>Load a new case</h2>
<form id="up"><label>Case name <input name="case" required pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,63}" placeholder="judge-normal"></label>
<label>Purchase register CSV <input type="file" name="purchase_register" accept=".csv,text/csv" required></label>
<label>GSTR-2B CSV <input type="file" name="gstr2b" accept=".csv,text/csv" required></label>
<button>Load case</button><div id="msg" class="muted"></div></form>
<h2>Cases</h2><table><tr><th>Case</th><th>Source</th><th>Files</th><th>Result</th><th>Instruction for TrueForge</th></tr>${rows}</table>
<script>
document.getElementById('up').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const read = (k) => f.get(k).text();
  const body = { case: f.get('case'), purchase_register: await read('purchase_register'), gstr2b: await read('gstr2b') };
  const r = await fetch('/api/cases', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  document.getElementById('msg').textContent = r.ok ? 'Loaded. Type in TrueForge: ' + j.instruction : 'Error: ' + j.error;
  if (r.ok) setTimeout(() => location.reload(), 1500);
});
</script>`,
      ),
    );
  });

  app.post('/api/cases', express.json({ limit: '5mb' }), (req, res) => {
    const { case: name, purchase_register, gstr2b } = req.body ?? {};
    if (typeof name !== 'string' || !CASE_NAME.test(name)) {
      res.status(400).json({ error: 'case name must be letters, digits, dot, dash or underscore' });
      return;
    }
    if (typeof purchase_register !== 'string' || typeof gstr2b !== 'string') {
      res.status(400).json({ error: 'both CSV files are required' });
      return;
    }
    const dir = path.join(INPUTS, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'purchase_register.csv'), purchase_register);
    writeFileSync(path.join(dir, 'gstr2b.csv'), gstr2b);
    res.json({ ok: true, case: name, instruction: INSTRUCTION(name) });
  });

  app.get('/cases/:case', (req, res) => {
    try {
      const ref = resolveCase(req.params.case);
      const saved = path.join(outputDir(ref.name), 'report.html');
      if (existsSync(saved)) {
        res.type('html').send(readFileSync(saved, 'utf8'));
        return;
      }
      const r = runReconciliation(ref.name);
      if (!r.ok) {
        res.type('html').send(page(ref.name, `<h1>${esc(ref.name)}</h1><p>Cannot reconcile:</p><ul>${r.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`));
        return;
      }
      res.type('html').send(renderReportHtml(r, { actions: actions(ref.name) }).replace('<h1>', '<p class="tag">Preview: the agent has not saved a report for this case yet.</p><h1>'));
    } catch (error) {
      res.status(404).type('html').send(page('Not found', `<p>${esc(String((error as Error).message))}</p>`));
    }
  });

  app.get('/cases/:case/source/:file', (req, res) => {
    try {
      const ref = resolveCase(req.params.case);
      const file = req.params.file;
      if (file !== 'purchase_register.csv' && file !== 'gstr2b.csv') throw new Error('unknown file');
      const text = readInputs(ref)[file === 'gstr2b.csv' ? 'gstr2b' : 'books'];
      if (text === undefined) throw new Error(`${file} is missing`);
      const records = parseCsv(text);
      const body = records
        .map((r, k) => `<tr id="L${r.line}"><td class="mono muted">L${r.line}</td>${r.cells.map((c) => (k === 0 ? `<th>${esc(c)}</th>` : `<td>${esc(c)}</td>`)).join('')}</tr>`)
        .join('');
      res.type('html').send(
        page(
          `${ref.name} · ${file}`,
          `<h1>${esc(ref.name)} / ${esc(file)}</h1><p class="muted">Line numbers are file lines (line 1 is the header), the same numbers the agent cites. <a href="/cases/${encodeURIComponent(ref.name)}">Back to the report</a></p><table>${body}</table><script>const h=location.hash&&document.querySelector(location.hash);if(h){h.classList.add('hl');h.scrollIntoView({block:'center'})}</script>`,
        ),
      );
    } catch (error) {
      res.status(404).type('html').send(page('Not found', `<p>${esc(String((error as Error).message))}</p>`));
    }
  });

  app.get('/outbox', (_req, res) => {
    const items = existsSync(OUTBOX)
      ? readdirSync(OUTBOX).flatMap((c) => readdirSync(path.join(OUTBOX, c)).map((f) => ({ c, f })))
      : [];
    res.type('html').send(
      page(
        'Outbox',
        `<h1>Mock outbox</h1><p class="muted">Vendor e-mails the agent sent after approval. Nothing is actually sent.</p><ul>${items.map(({ c, f }) => `<li><a href="/outbox/${encodeURIComponent(c)}/${encodeURIComponent(f)}">${esc(c)} / ${esc(f)}</a></li>`).join('') || '<li>empty</li>'}</ul>`,
      ),
    );
  });
  app.get('/outbox/:case/:file', (req, res) => {
    const file = path.join(OUTBOX, path.basename(req.params.case), path.basename(req.params.file));
    if (!existsSync(file)) {
      res.status(404).send('not found');
      return;
    }
    res.type('html').send(page('E-mail', `<pre>${esc(readFileSync(file, 'utf8'))}</pre>`));
  });
  app.get('/ledger', (_req, res) => {
    const file = path.join(LEDGER, 'journal.csv');
    const records = existsSync(file) ? parseCsv(readFileSync(file, 'utf8')) : [];
    const body = records.map((r, k) => `<tr>${r.cells.map((c) => (k === 0 ? `<th>${esc(c)}</th>` : `<td>${esc(c)}</td>`)).join('')}</tr>`).join('');
    res.type('html').send(page('Ledger', `<h1>Mock ledger · journal.csv</h1><p class="muted">Journal lines the agent posted after approval.</p>${body ? `<table>${body}</table>` : '<p>empty</p>'}`));
  });
}
