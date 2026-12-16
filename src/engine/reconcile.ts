import { createHash } from 'node:crypto';
import { FILE_NAMES, looksLikeInstruction, parseFile, type FileKind, type Paise, type ParsedFile, type ParsedRow } from './schema.ts';

/** ₹1.00 per amount field, the tolerance the GST portal and most practitioners use. */
export const TOLERANCE_PAISE = 100;

export type Category =
  | 'MATCHED'
  | 'VALUE_MISMATCH'
  | 'MISSING_IN_2B'
  | 'MISSING_IN_BOOKS'
  | 'BLOCKED_IN_2B'
  | 'DUPLICATE_IN_BOOKS'
  | 'DUPLICATE_IN_2B'
  | 'INVALID_GSTIN'
  | 'DATA_ERROR';

export const CATEGORY_ORDER: Category[] = [
  'DATA_ERROR',
  'INVALID_GSTIN',
  'DUPLICATE_IN_BOOKS',
  'DUPLICATE_IN_2B',
  'MISSING_IN_2B',
  'VALUE_MISMATCH',
  'BLOCKED_IN_2B',
  'MISSING_IN_BOOKS',
  'MATCHED',
];

/** Categories that need a person's attention (everything except MATCHED). */
export const FLAGGED: Category[] = CATEGORY_ORDER.filter((c) => c !== 'MATCHED');

export const CATEGORY_HELP: Record<Category, string> = {
  MATCHED: 'In both files; taxable value, IGST, CGST and SGST each agree within ₹1. ITC claimable.',
  VALUE_MISMATCH: 'In both files, but at least one amount differs by more than ₹1. Only the lower tax of the two is claimable; nothing is claimable when the tax head differs (IGST on one side, CGST+SGST on the other).',
  MISSING_IN_2B: 'In the purchase register, not in GSTR-2B: the supplier has not reported it. ITC at risk; follow up with the supplier.',
  MISSING_IN_BOOKS: 'In GSTR-2B, not in the purchase register: possibly an unrecorded purchase or unclaimed ITC. Review.',
  BLOCKED_IN_2B: 'In both files, but GSTR-2B marks ITC as not available. Not claimable.',
  DUPLICATE_IN_BOOKS: 'Same supplier GSTIN and invoice number already appears earlier in the purchase register. The repeat is not claimable.',
  DUPLICATE_IN_2B: 'Same supplier GSTIN and invoice number already appears earlier in GSTR-2B. The repeat is ignored.',
  INVALID_GSTIN: 'Supplier GSTIN fails the format or check-character test. Not matched; ITC not claimable until corrected.',
  DATA_ERROR: 'A required field is blank or an amount cannot be read. Not matched; fix the row and re-run.',
};

export interface Amounts {
  taxable: number;
  igst: number;
  cgst: number;
  sgst: number;
  tax: number;
}

export interface SideRef {
  file: string;
  line: number;
  invoice_no: string;
  invoice_date: string;
  supplier_name: string;
  amounts: Amounts | null;
  itc_available?: boolean;
}

export interface Difference {
  field: 'taxable' | 'igst' | 'cgst' | 'sgst';
  books: number;
  gstr2b: number;
  difference: number;
}

export interface Item {
  id: string;
  category: Category;
  gstin: string;
  supplier_name: string;
  invoice_no: string;
  books?: SideRef;
  gstr2b?: SideRef;
  differences?: Difference[];
  flags: string[];
  /** ITC that can be claimed for this invoice (₹). */
  claimable: number;
  /** Books ITC that cannot be claimed for this invoice (₹). */
  at_risk: number;
  /** GSTR-2B ITC with no purchase-register entry (₹), MISSING_IN_BOOKS only. */
  unclaimed: number;
  reason: string;
  citations: string[];
}

export interface Warning {
  code: string;
  file: string;
  line: number;
  message: string;
  citation: string;
}

export interface PossibleMatch {
  gstin: string;
  books: { line: number; invoice_no: string; tax: number; citation: string };
  gstr2b: { line: number; invoice_no: string; tax: number; citation: string };
  message: string;
}

export interface Totals {
  books_itc_total: number;
  gstr2b_itc_total: number;
  claimable_itc: number;
  itc_at_risk: number;
  unclaimed_in_2b: number;
}

export interface SupplierFollowUp {
  gstin: string;
  supplier_name: string;
  at_risk: number;
  invoices: Array<{ item_id: string; category: Category; invoice_no: string; at_risk: number; citation: string; detail: string }>;
}

export interface InputSummary {
  file: string;
  sha256: string;
  data_rows: number;
  columns: Record<string, string>;
  unknown_columns: string[];
}

export interface Reconciliation {
  ok: true;
  case: string;
  engine_version: string;
  inputs: InputSummary[];
  totals: Totals;
  counts: Record<Category, number>;
  /** Per-category sums (₹), so summaries can quote a total that exists in the data. */
  category_totals: Record<Category, { count: number; books_tax: number; gstr2b_tax: number; claimable: number; at_risk: number; unclaimed: number }>;
  items: Item[];
  possible_matches: PossibleMatch[];
  warnings: Warning[];
  follow_ups: SupplierFollowUp[];
}

export interface ReconcileFailure {
  ok: false;
  case: string;
  errors: string[];
  inputs: InputSummary[];
}

export const ENGINE_VERSION = '1.0.0';
const rupees = (p: Paise) => Math.round(p) / 100;
const cite = (row: ParsedRow) => `${row.file}:L${row.line}`;
const fmt = (p: Paise) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function side(row: ParsedRow): SideRef {
  const amounts =
    row.taxable !== null && row.igst !== null && row.cgst !== null && row.sgst !== null && row.tax !== null
      ? { taxable: rupees(row.taxable), igst: rupees(row.igst), cgst: rupees(row.cgst), sgst: rupees(row.sgst), tax: rupees(row.tax) }
      : null;
  return {
    file: row.file,
    line: row.line,
    invoice_no: row.invoiceNo,
    invoice_date: row.date,
    supplier_name: row.supplierName,
    amounts,
    ...(row.kind === 'gstr2b' ? { itc_available: row.itcAvailable } : {}),
  };
}

function summarize(file: ParsedFile, text: string | undefined): InputSummary {
  return {
    file: file.file,
    sha256: text === undefined ? '' : createHash('sha256').update(text).digest('hex'),
    data_rows: file.rows.length,
    columns: file.columns as Record<string, string>,
    unknown_columns: file.unknownColumns,
  };
}

export function reconcile(caseName: string, texts: Partial<Record<FileKind, string>>): Reconciliation | ReconcileFailure {
  const books = parseFile('books', texts.books);
  const gstr2b = parseFile('gstr2b', texts.gstr2b);
  const inputs = [summarize(books, texts.books), summarize(gstr2b, texts.gstr2b)];
  const fatal = [...books.fatal, ...gstr2b.fatal];
  if (fatal.length > 0) {
    return { ok: false, case: caseName, errors: fatal, inputs };
  }

  const items: Omit<Item, 'id'>[] = [];
  const warnings: Warning[] = [];

  for (const row of [...books.rows, ...gstr2b.rows]) {
    for (const w of row.warnings) warnings.push({ code: w.code, file: row.file, line: row.line, message: w.message, citation: cite(row) });
    const suspicious = row.textFields.find(looksLikeInstruction);
    if (suspicious) {
      warnings.push({
        code: 'SUSPICIOUS_TEXT',
        file: row.file,
        line: row.line,
        message: `text in this row reads like an instruction ("${suspicious.slice(0, 120)}"); it is treated as data and was not acted on`,
        citation: cite(row),
      });
    }
  }

  /** Classifies rows that cannot be matched; returns the rows that can, first occurrence per key. */
  const screen = (file: ParsedFile): Map<string, ParsedRow> => {
    const primary = new Map<string, ParsedRow>();
    for (const row of file.rows) {
      const ref = side(row);
      const base = {
        gstin: row.gstin,
        supplier_name: row.supplierName,
        invoice_no: row.invoiceNo,
        flags: [] as string[],
        claimable: 0,
        unclaimed: 0,
        citations: [cite(row)],
        ...(row.kind === 'books' ? { books: ref } : { gstr2b: ref }),
      };
      const atRisk = row.kind === 'books' ? rupees(row.tax ?? 0) : 0;
      if (row.errors.length > 0) {
        items.push({ ...base, category: 'DATA_ERROR', at_risk: atRisk, reason: `${row.file} line ${row.line}: ${row.errors.join('; ')}` });
        continue;
      }
      if (!row.gstinCheck?.valid) {
        items.push({ ...base, category: 'INVALID_GSTIN', at_risk: atRisk, reason: `GSTIN ${row.gstin} is invalid: ${row.gstinCheck?.reason ?? 'unknown'}` });
        continue;
      }
      const key = `${row.gstin}|${row.invoiceKey}`;
      const first = primary.get(key);
      if (first) {
        items.push({
          ...base,
          category: row.kind === 'books' ? 'DUPLICATE_IN_BOOKS' : 'DUPLICATE_IN_2B',
          at_risk: atRisk,
          reason: `repeats invoice ${first.invoiceNo} of ${row.gstin} already at ${cite(first)}`,
          citations: [cite(row), cite(first)],
        });
        continue;
      }
      primary.set(key, row);
    }
    return primary;
  };

  const booksByKey = screen(books);
  const twoBByKey = screen(gstr2b);
  const unmatchedBooks: ParsedRow[] = [];
  const unmatched2b: ParsedRow[] = [];

  for (const [key, b] of booksByKey) {
    const g = twoBByKey.get(key);
    const bTax = b.tax!;
    if (!g) {
      unmatchedBooks.push(b);
      items.push({
        category: 'MISSING_IN_2B',
        gstin: b.gstin,
        supplier_name: b.supplierName,
        invoice_no: b.invoiceNo,
        books: side(b),
        flags: [],
        claimable: 0,
        at_risk: rupees(bTax),
        unclaimed: 0,
        reason: `invoice ${b.invoiceNo} (tax ${fmt(bTax)}) is in the purchase register but the supplier has not reported it in GSTR-2B`,
        citations: [cite(b)],
      });
      continue;
    }
    const gTax = g.tax!;
    const differences: Difference[] = [];
    for (const field of ['taxable', 'igst', 'cgst', 'sgst'] as const) {
      const bv = b[field]!;
      const gv = g[field]!;
      if (Math.abs(bv - gv) > TOLERANCE_PAISE) {
        differences.push({ field, books: rupees(bv), gstr2b: rupees(gv), difference: rupees(bv - gv) });
      }
    }
    const flags: string[] = [];
    const bInter = b.igst! > 0;
    const gInter = g.igst! > 0;
    const bIntra = b.cgst! + b.sgst! > 0;
    const gIntra = g.cgst! + g.sgst! > 0;
    if ((bInter && !bIntra && gIntra && !gInter) || (bIntra && !bInter && gInter && !gIntra)) flags.push('TAX_HEAD_MISMATCH');
    const citations = [cite(b), cite(g)];
    const common = { gstin: b.gstin, supplier_name: b.supplierName || g.supplierName, invoice_no: b.invoiceNo, books: side(b), gstr2b: side(g), unclaimed: 0, citations };
    if (!g.itcAvailable) {
      items.push({ ...common, category: 'BLOCKED_IN_2B', flags, differences, claimable: 0, at_risk: rupees(bTax), reason: `GSTR-2B marks ITC on invoice ${g.invoiceNo} as not available` });
    } else if (differences.length > 0) {
      // Credit booked under one tax head is not backed by a GSTR-2B entry under the other: hold all of it.
      const claim = flags.includes('TAX_HEAD_MISMATCH') ? 0 : Math.min(bTax, gTax);
      const detail = differences.map((d) => `${d.field} books ${fmt(d.books * 100)} vs GSTR-2B ${fmt(d.gstr2b * 100)}`).join('; ');
      items.push({
        ...common,
        category: 'VALUE_MISMATCH',
        flags,
        differences,
        claimable: rupees(claim),
        at_risk: rupees(bTax - claim),
        reason: `${detail}${flags.includes('TAX_HEAD_MISMATCH') ? ' (IGST charged on one side, CGST+SGST on the other: full ITC held until the supplier or the books are corrected)' : ''}`,
      });
    } else {
      items.push({ ...common, category: 'MATCHED', flags, claimable: rupees(bTax), at_risk: 0, reason: 'all amounts agree within ₹1' });
    }
  }
  for (const [key, g] of twoBByKey) {
    if (booksByKey.has(key)) continue;
    unmatched2b.push(g);
    items.push({
      category: 'MISSING_IN_BOOKS',
      gstin: g.gstin,
      supplier_name: g.supplierName,
      invoice_no: g.invoiceNo,
      gstr2b: side(g),
      flags: g.itcAvailable ? [] : ['ITC_NOT_AVAILABLE'],
      claimable: 0,
      at_risk: 0,
      unclaimed: g.itcAvailable ? rupees(g.tax!) : 0,
      reason: `invoice ${g.invoiceNo} (tax ${fmt(g.tax!)}) is in GSTR-2B but not in the purchase register`,
      citations: [cite(g)],
    });
  }

  // Likely invoice-number typos: same supplier, same amounts, different invoice number. Never auto-merged.
  const possible: PossibleMatch[] = [];
  const used = new Set<ParsedRow>();
  for (const b of unmatchedBooks) {
    const g = unmatched2b.find(
      (c) => !used.has(c) && c.gstin === b.gstin && Math.abs(c.tax! - b.tax!) <= TOLERANCE_PAISE && Math.abs(c.taxable! - b.taxable!) <= TOLERANCE_PAISE,
    );
    if (!g) continue;
    used.add(g);
    possible.push({
      gstin: b.gstin,
      books: { line: b.line, invoice_no: b.invoiceNo, tax: rupees(b.tax!), citation: cite(b) },
      gstr2b: { line: g.line, invoice_no: g.invoiceNo, tax: rupees(g.tax!), citation: cite(g) },
      message: `"${b.invoiceNo}" (${cite(b)}) and "${g.invoiceNo}" (${cite(g)}) have the same supplier and amounts; possibly the same invoice with a typo. Needs a person to confirm; not counted as matched.`,
    });
  }

  const rank = (c: Category) => CATEGORY_ORDER.indexOf(c);
  const lineOf = (i: Omit<Item, 'id'>) => (i.books ? i.books.line : 100000 + (i.gstr2b?.line ?? 0));
  items.sort((a, b) => rank(a.category) - rank(b.category) || lineOf(a) - lineOf(b));
  const numbered: Item[] = items.map((item, i) => ({ id: `R${String(i + 1).padStart(3, '0')}`, ...item }));

  const sumPaise = (rows: ParsedRow[]) => rows.reduce((s, r) => s + (r.tax ?? 0), 0);
  const toPaise = (n: number) => Math.round(n * 100);
  const booksTotal = sumPaise(books.rows);
  const claimable = numbered.reduce((s, i) => s + toPaise(i.claimable), 0);
  const totals: Totals = {
    books_itc_total: rupees(booksTotal),
    gstr2b_itc_total: rupees(sumPaise(gstr2b.rows)),
    claimable_itc: rupees(claimable),
    itc_at_risk: rupees(booksTotal - claimable),
    unclaimed_in_2b: rupees(numbered.reduce((s, i) => s + toPaise(i.unclaimed), 0)),
  };

  const counts = Object.fromEntries(CATEGORY_ORDER.map((c) => [c, 0])) as Record<Category, number>;
  for (const item of numbered) counts[item.category]++;
  const catPaise = Object.fromEntries(CATEGORY_ORDER.map((c) => [c, { count: 0, books_tax: 0, gstr2b_tax: 0, claimable: 0, at_risk: 0, unclaimed: 0 }])) as Reconciliation['category_totals'];
  for (const item of numbered) {
    const t = catPaise[item.category];
    t.count++;
    t.books_tax += toPaise(item.books?.amounts?.tax ?? 0);
    t.gstr2b_tax += toPaise(item.gstr2b?.amounts?.tax ?? 0);
    t.claimable += toPaise(item.claimable);
    t.at_risk += toPaise(item.at_risk);
    t.unclaimed += toPaise(item.unclaimed);
  }
  const category_totals = Object.fromEntries(
    Object.entries(catPaise).map(([c, t]) => [c, { count: t.count, books_tax: rupees(t.books_tax), gstr2b_tax: rupees(t.gstr2b_tax), claimable: rupees(t.claimable), at_risk: rupees(t.at_risk), unclaimed: rupees(t.unclaimed) }]),
  ) as Reconciliation['category_totals'];

  const followMap = new Map<string, SupplierFollowUp>();
  for (const item of numbered) {
    if (!['MISSING_IN_2B', 'VALUE_MISMATCH', 'BLOCKED_IN_2B'].includes(item.category) || item.at_risk <= 0) continue;
    const entry = followMap.get(item.gstin) ?? { gstin: item.gstin, supplier_name: item.supplier_name, at_risk: 0, invoices: [] };
    entry.at_risk = rupees(toPaise(entry.at_risk) + toPaise(item.at_risk));
    entry.invoices.push({ item_id: item.id, category: item.category, invoice_no: item.invoice_no, at_risk: item.at_risk, citation: item.citations[0]!, detail: item.reason });
    followMap.set(item.gstin, entry);
  }

  return {
    ok: true,
    case: caseName,
    engine_version: ENGINE_VERSION,
    inputs,
    totals,
    counts,
    category_totals,
    items: numbered,
    possible_matches: possible,
    warnings,
    follow_ups: [...followMap.values()].sort((a, b) => b.at_risk - a.at_risk),
  };
}

export { FILE_NAMES };
