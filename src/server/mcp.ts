import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { parseCsv } from '../engine/csv.ts';
import { checkGstin } from '../engine/gstin.ts';
import { CATEGORY_HELP } from '../engine/reconcile.ts';
import { FILE_NAMES, MAX_ROWS, parseFile } from '../engine/schema.ts';
import { config, publicUrl } from '../config.ts';
import { compactForModel, untracedFigures } from './report.ts';
import { currentReconciliation, pendingActions, plannedActions, postItcJournal, runReconciliation, saveReport, sendVendorFollowUp } from './store.ts';
import { listCases, readInputs, resolveCase, ROOT } from './workspace.ts';

const json = (value: unknown, isError = false): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }], isError });
const fail = (message: string): CallToolResult => ({ content: [{ type: 'text', text: `Refused: ${message}` }], isError: true });

const caseArg = z.string().min(1).max(80).describe('Case folder name, e.g. "sample-1-normal" or the name the user gave (inputs live in workspace/inputs/<case>/)');

export const SKILLS_DIR = path.join(ROOT, 'trueforge', 'skills');

export function listSkills(): Array<{ name: string; description: string; file: string }> {
  if (!existsSync(SKILLS_DIR)) return [];
  return readdirSync(SKILLS_DIR)
    .filter((d) => existsSync(path.join(SKILLS_DIR, d, 'SKILL.md')))
    .map((d) => {
      const file = path.join(SKILLS_DIR, d, 'SKILL.md');
      const text = readFileSync(file, 'utf8');
      const description = text.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? '';
      return { name: d, description, file };
    });
}

export const TOOL_NAMES = {
  read: ['list_cases', 'inspect_inputs', 'reconcile', 'get_source_rows', 'check_gstin', 'load_skill', 'save_report'],
  consequential: ['send_vendor_followup', 'post_itc_journal'],
};

export function buildMcpServer(log: (msg: string) => void): McpServer {
  const server = new McpServer(
    { name: config.mcpServerName, version: '1.0.0' },
    {
      capabilities: { tools: {}, logging: {} },
      instructions:
        'GST input-tax-credit reconciliation tools. All figures come from the deterministic reconcile tool and carry file:line citations. send_vendor_followup and post_itc_journal change the outside world (mock outbox / ledger) and always wait for human approval.',
    },
  );

  const wrap =
    <A>(name: string, handler: (args: A) => CallToolResult | Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      const started = Date.now();
      try {
        const result = await handler(args);
        log(`${name} ${JSON.stringify(args).slice(0, 160)} -> ${result.isError ? 'error' : 'ok'} in ${Date.now() - started} ms`);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`${name} failed: ${message}`);
        return fail(message);
      }
    };

  server.registerTool(
    'list_cases',
    {
      title: 'List cases',
      description: 'Lists the reconciliation cases available (a case is a folder holding purchase_register.csv and gstr2b.csv), with their files.',
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    wrap('list_cases', () => json(listCases().map((c) => ({ case: c.name, location: c.source, files: c.files })))),
  );

  server.registerTool(
    'inspect_inputs',
    {
      title: 'Inspect inputs',
      description:
        'Checks a case before reconciling: which columns were recognised in each file, row counts, blocking problems (missing file or column, more than 500 rows) and the first data rows. Cheap; call it first.',
      inputSchema: { case: caseArg },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    wrap('inspect_inputs', ({ case: name }: { case: string }) => {
      const ref = resolveCase(name);
      const texts = readInputs(ref);
      const files = (['books', 'gstr2b'] as const).map((kind) => {
        const parsed = parseFile(kind, texts[kind]);
        return {
          file: FILE_NAMES[kind],
          present: texts[kind] !== undefined,
          data_rows: parsed.rows.length,
          recognised_columns: parsed.columns,
          ignored_columns: parsed.unknownColumns,
          blocking_problems: parsed.fatal,
          rows_with_errors: parsed.rows.filter((r) => r.errors.length).length,
          first_rows: texts[kind] ? parseCsv(texts[kind]!).slice(0, 4).map((r) => `L${r.line}: ${r.cells.join(' | ')}`) : [],
        };
      });
      const blocking = files.flatMap((f) => f.blocking_problems);
      return json({
        case: ref.name,
        ready_to_reconcile: blocking.length === 0,
        limit: `${MAX_ROWS} data rows per file`,
        files,
        next: blocking.length ? 'Stop and tell the user what is wrong with the files; do not guess.' : 'Call reconcile.',
      });
    }),
  );

  server.registerTool(
    'reconcile',
    {
      title: 'Reconcile ITC',
      description:
        'Runs the deterministic GSTR-2B vs purchase-register reconciliation for a case and returns the totals, per-category counts and sums, every flagged invoice with its reason and file:line citations, possible matches, warnings and per-supplier follow-ups. These are the only figures you may report.',
      inputSchema: { case: caseArg },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    wrap('reconcile', ({ case: name }: { case: string }) => {
      const result = runReconciliation(name);
      if (!result.ok) {
        return json({ case: result.case, ok: false, blocking_problems: result.errors, next: 'Stop. Tell the user exactly which file/column is wrong; do not guess values.' }, true);
      }
      const plan = plannedActions(result);
      return json({
        ok: true,
        ...compactForModel(result),
        categories_present: Object.fromEntries(Object.entries(CATEGORY_HELP).filter(([c]) => ((result.counts as Record<string, number>)[c] ?? 0) > 0)),
        action_checklist: plan.length
          ? {
              do_next: "Call all of these tools in one step (parallel tool calls). Each pauses for the user's approval in TrueForge. If the user denies one, do not retry it; list it in save_report's denied_actions.",
              actions: plan.map((a) => ({ tool: a.tool, args: a.args, why: a.why })),
            }
          : { do_next: 'No consequential action is needed (nothing is at risk). Go straight to save_report.', actions: [] },
        report_viewer: `${publicUrl()}/cases/${encodeURIComponent(result.case)}`,
      });
    }),
  );

  server.registerTool(
    'get_source_rows',
    {
      title: 'Get source rows',
      description: 'Returns raw lines of an input file (with its header) so a figure can be shown next to the row it came from. Line numbers are file lines; line 1 is the header.',
      inputSchema: {
        case: caseArg,
        file: z.enum(['purchase_register.csv', 'gstr2b.csv']),
        lines: z.array(z.number().int().min(1)).min(1).max(40).describe('File line numbers, e.g. [12, 40]'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    wrap('get_source_rows', ({ case: name, file, lines }: { case: string; file: string; lines: number[] }) => {
      const ref = resolveCase(name);
      const kind = file === 'gstr2b.csv' ? 'gstr2b' : 'books';
      const text = readInputs(ref)[kind];
      if (text === undefined) return fail(`${file} is missing in ${ref.name}`);
      const records = parseCsv(text);
      const header = records[0]?.cells ?? [];
      const wanted = new Set(lines);
      const rows = records.filter((r) => wanted.has(r.line)).map((r) => ({ line: r.line, cite: `${file}:L${r.line}`, values: Object.fromEntries(header.map((h, i) => [h, r.cells[i] ?? ''])) }));
      return json({ case: ref.name, file, rows, not_found: lines.filter((l) => !rows.some((r) => r.line === l)) });
    }),
  );

  server.registerTool(
    'check_gstin',
    {
      title: 'Check GSTIN',
      description: 'Validates a GSTIN offline: length, pattern, state code and the mod-36 check character. Does not contact the GST portal.',
      inputSchema: { gstin: z.string().min(1).max(20) },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    wrap('check_gstin', ({ gstin }: { gstin: string }) => json(checkGstin(gstin))),
  );

  server.registerTool(
    'send_vendor_followup',
    {
      title: 'Send vendor follow-up e-mail',
      description:
        "Sends one supplier an e-mail listing their invoices that are missing from or mismatched in GSTR-2B, with ITC on hold and citations (written to the mock outbox workspace/outbox; nothing leaves the machine). Consequential: waits for the user's approval. One per supplier per set of inputs.",
      inputSchema: {
        case: caseArg,
        gstin: z.string().min(15).max(15).describe('Supplier GSTIN from supplier_follow_ups'),
        note: z.string().max(1200).optional().describe('Optional extra paragraph (polite request, deadline). Do not restate amounts; the invoice list is added automatically.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    wrap('send_vendor_followup', ({ case: name, gstin, note }: { case: string; gstin: string; note?: string }) => json({ sent_to_mock_outbox: true, ...sendVendorFollowUp(name, gstin, note) })),
  );

  server.registerTool(
    'post_itc_journal',
    {
      title: 'Post ITC hold journal',
      description:
        'Posts a journal to the mock ledger (workspace/ledger/journal.csv) that moves every invoice\'s ITC at risk from "Input tax credit" to "ITC on hold", one line pair per invoice with its citation. Changes accounting records: waits for the user\'s approval. Posts once per set of inputs.',
      inputSchema: { case: caseArg },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    wrap('post_itc_journal', ({ case: name }: { case: string }) => json({ posted_to_mock_ledger: true, ...postItcJournal(name) })),
  );

  server.registerTool(
    'save_report',
    {
      title: 'Save report',
      description:
        'Saves the final reconciliation report (JSON + HTML viewer with clickable citations) with your summary. The summary is checked: every ₹ amount in it must be a figure returned by reconcile (a total, a category sum, a supplier total or an invoice amount). If any is not, nothing is saved and the untraceable amounts are listed so you can fix the text.',
      inputSchema: {
        case: caseArg,
        summary_markdown: z.string().min(20).max(20000).describe('Your summary for the user in Markdown: headline totals, what needs attention, actions taken. Cite items as R### and file:line.'),
        denied_actions: z.array(z.string().max(200)).max(10).optional().describe('Checklist actions the user denied, e.g. ["send_vendor_followup 27AQDCS1368Y1ZE", "post_itc_journal"]'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap('save_report', ({ case: name, summary_markdown, denied_actions }: { case: string; summary_markdown: string; denied_actions?: string[] }) => {
      const r = currentReconciliation(name);
      const pending = pendingActions(r, denied_actions ?? []);
      if (pending.length) {
        return json(
          {
            saved: false,
            pending_actions: pending.map((a) => ({ tool: a.tool, args: a.args, why: a.why })),
            fix: 'These checklist actions were neither carried out nor denied. Call each tool now (the user approves or denies it in TrueForge). Only if the user denied one, list it in denied_actions. Then call save_report again.',
          },
          true,
        );
      }
      const untraced = untracedFigures(summary_markdown, r);
      if (untraced.length) {
        return json(
          {
            saved: false,
            untraceable_amounts: untraced,
            fix: 'Every ₹ amount must be copied exactly, commas included, from the reconcile result (totals_inr, category_totals_inr, supplier_follow_ups or a flagged item). Remove or replace these amounts and call save_report again.',
          },
          true,
        );
      }
      const saved = saveReport(r.case, summary_markdown, undefined, denied_actions ?? []);
      return json({ saved: true, report_json: saved.json, report_viewer: `${publicUrl()}${saved.html}` });
    }),
  );

  server.registerTool(
    'load_skill',
    {
      title: 'Load skill',
      description: `Loads a SKILL.md playbook by name (used when TrueForge cannot run skills natively). Available: ${listSkills().map((s) => `${s.name} (${s.description})`).join('; ') || 'none'}`,
      inputSchema: { name: z.string().min(1).max(80) },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    wrap('load_skill', ({ name }: { name: string }) => {
      const skill = listSkills().find((s) => s.name === name.trim());
      if (!skill) return fail(`unknown skill "${name}". Available: ${listSkills().map((s) => s.name).join(', ')}`);
      return { content: [{ type: 'text', text: readFileSync(skill.file, 'utf8') }] };
    }),
  );

  return server;
}
