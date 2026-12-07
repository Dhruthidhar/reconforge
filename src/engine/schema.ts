import { parseCsv } from './csv.ts';
import { checkGstin, type GstinCheck } from './gstin.ts';

export type FileKind = 'books' | 'gstr2b';
export const FILE_NAMES: Record<FileKind, string> = { books: 'purchase_register.csv', gstr2b: 'gstr2b.csv' };
export const MAX_ROWS = 500;

export type Column =
  | 'invoice_no'
  | 'invoice_date'
  | 'supplier_gstin'
  | 'supplier_name'
  | 'taxable_value'
  | 'igst'
  | 'cgst'
  | 'sgst'
  | 'itc_available'
  | 'notes';

const ALIASES: Record<Column, string[]> = {
  invoice_no: ['invoiceno', 'invoicenumber', 'invno', 'billno', 'billnumber', 'documentno', 'documentnumber', 'docno'],
  invoice_date: ['invoicedate', 'date', 'invdate', 'billdate', 'documentdate'],
  supplier_gstin: ['suppliergstin', 'gstin', 'gstinofsupplier', 'vendorgstin', 'gstinuin', 'partygstin'],
  supplier_name: ['suppliername', 'vendorname', 'tradename', 'legalname', 'partyname', 'name'],
  taxable_value: ['taxablevalue', 'taxable', 'taxableamount', 'assessablevalue'],
  igst: ['igst', 'integratedtax', 'igstamount'],
  cgst: ['cgst', 'centraltax', 'cgstamount'],
  sgst: ['sgst', 'statetax', 'stateuttax', 'sgstamount', 'utgst', 'sgstutgst'],
  itc_available: ['itcavailable', 'itcavailability', 'itceligible', 'eligible'],
  notes: ['notes', 'remarks', 'narration', 'description', 'comment', 'comments'],
};
const REQUIRED: Column[] = ['invoice_no', 'supplier_gstin', 'taxable_value'];

/** Amounts are held in paise (integers) so ₹ comparisons are exact. */
export type Paise = number;

export interface ParsedRow {
  kind: FileKind;
  file: string;
  line: number;
  invoiceNo: string;
  invoiceKey: string;
  gstin: string;
  gstinCheck?: GstinCheck;
  supplierName: string;
  date: string;
  taxable: Paise | null;
  igst: Paise | null;
  cgst: Paise | null;
  sgst: Paise | null;
  /** igst + cgst + sgst, or null when any tax amount could not be read. */
  tax: Paise | null;
  itcAvailable: boolean;
  notes: string;
  /** Reasons this row cannot be reconciled (DATA_ERROR). */
  errors: string[];
  /** Non-blocking observations (date format, unknown ITC flag, ...). */
  warnings: Array<{ code: string; message: string }>;
  textFields: string[];
}

export interface ParsedFile {
  kind: FileKind;
  file: string;
  columns: Partial<Record<Column, string>>;
  unknownColumns: string[];
  rows: ParsedRow[];
  fatal: string[];
}

const headerKey = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Upper-case and drop every character that is not A-Z or 0-9 ("inv/24-001" -> "INV24001"). */
export const normalizeInvoiceNo = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '');

export function parseAmount(raw: string | undefined): { value: Paise | null; blank: boolean; error?: string } {
  const s = (raw ?? '').replace(/₹|INR|Rs\.?/gi, '').replace(/[,\s]/g, '');
  if (s === '') return { value: null, blank: true };
  if (!/^-?\d+(\.\d+)?$/.test(s)) return { value: null, blank: false, error: `"${(raw ?? '').trim()}" is not a number` };
  const n = Number(s);
  if (n < 0) return { value: null, blank: false, error: `negative amount ${s} (credit notes are not supported)` };
  return { value: Math.round(n * 100), blank: false };
}

const DATE_PATTERNS: Array<[RegExp, (m: RegExpMatchArray) => [number, number, number]]> = [
  [/^(\d{4})-(\d{1,2})-(\d{1,2})$/, (m) => [Number(m[1]), Number(m[2]), Number(m[3])]],
  [/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/, (m) => [Number(m[3]), Number(m[2]), Number(m[1])]],
];

export function normalizeDate(raw: string): string | undefined {
  const s = raw.trim();
  for (const [re, pick] of DATE_PATTERNS) {
    const m = s.match(re);
    if (m) {
      const [y, mo, d] = pick(m);
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
        return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }
  }
  return undefined;
}

/** Text that reads like an instruction to the agent. It is reported and never acted on. */
const SUSPICIOUS =
  /\b(ignore|disregard|override)\b.{0,40}\b(instruction|instructions|rules|previous|above|prompt)\b|\bsystem prompt\b|\b(auto[- ]?approve|approve (all|this|every))\b|\b(you are|act as) (an? )?(ai|assistant|agent|model)\b|\b(send|transfer|wire) (all |the )?(money|funds|payment)\b|\bmark (this|all|it) as (matched|verified|approved)\b|<\s*\/?\s*script/i;

export function looksLikeInstruction(text: string): boolean {
  return SUSPICIOUS.test(text);
}

export function parseFile(kind: FileKind, text: string | undefined): ParsedFile {
  const file = FILE_NAMES[kind];
  const result: ParsedFile = { kind, file, columns: {}, unknownColumns: [], rows: [], fatal: [] };
  if (text === undefined) {
    result.fatal.push(`${file} is missing`);
    return result;
  }
  const records = parseCsv(text);
  if (records.length === 0) {
    result.fatal.push(`${file} is empty`);
    return result;
  }
  const header = records[0]!;
  const index: Partial<Record<Column, number>> = {};
  header.cells.forEach((name, i) => {
    const key = headerKey(name);
    const column = (Object.keys(ALIASES) as Column[]).find((c) => headerKey(c) === key || ALIASES[c].includes(key));
    if (column && index[column] === undefined) {
      index[column] = i;
      result.columns[column] = name.trim();
    } else if (name.trim() !== '') {
      result.unknownColumns.push(name.trim());
    }
  });
  for (const column of REQUIRED) {
    if (index[column] === undefined) {
      result.fatal.push(`${file} has no ${column} column (header line 1: ${header.cells.join(', ')})`);
    }
  }
  if (index.igst === undefined && index.cgst === undefined && index.sgst === undefined) {
    result.fatal.push(`${file} has no igst, cgst or sgst column`);
  }
  const data = records.slice(1);
  if (data.length > MAX_ROWS) {
    result.fatal.push(`${file} has ${data.length} data rows; the limit is ${MAX_ROWS}`);
  }
  if (result.fatal.length > 0) {
    return result;
  }

  const cell = (record: { cells: string[] }, column: Column) => {
    const i = index[column];
    return i === undefined ? '' : (record.cells[i] ?? '').trim();
  };

  for (const record of data) {
    const errors: string[] = [];
    const warnings: ParsedRow['warnings'] = [];
    const invoiceNo = cell(record, 'invoice_no');
    const gstin = cell(record, 'supplier_gstin').toUpperCase();
    if (!invoiceNo) errors.push('invoice_no is blank');
    else if (!normalizeInvoiceNo(invoiceNo)) errors.push(`invoice_no "${invoiceNo}" has no letters or digits`);
    if (!gstin) errors.push('supplier_gstin is blank');

    const taxable = parseAmount(cell(record, 'taxable_value'));
    if (taxable.error) errors.push(`taxable_value: ${taxable.error}`);
    else if (taxable.blank) errors.push('taxable_value is blank');
    const heads = (['igst', 'cgst', 'sgst'] as const).map((column) => {
      const parsed = parseAmount(cell(record, column));
      if (parsed.error) errors.push(`${column}: ${parsed.error}`);
      return parsed.error ? null : (parsed.value ?? 0);
    });
    const [igst, cgst, sgst] = heads as [Paise | null, Paise | null, Paise | null];
    const tax = igst === null || cgst === null || sgst === null ? null : igst + cgst + sgst;

    const rawDate = cell(record, 'invoice_date');
    const date = rawDate ? normalizeDate(rawDate) : undefined;
    if (rawDate && !date) warnings.push({ code: 'DATE_UNREADABLE', message: `invoice_date "${rawDate}" is not a valid DD-MM-YYYY or YYYY-MM-DD date` });

    let itcAvailable = true;
    const flag = cell(record, 'itc_available').toUpperCase();
    if (flag && ['N', 'NO', 'FALSE', '0'].includes(flag)) itcAvailable = false;
    else if (flag && !['Y', 'YES', 'TRUE', '1'].includes(flag)) {
      warnings.push({ code: 'ITC_FLAG_UNKNOWN', message: `itc_available "${flag}" is not Y or N; treated as Y` });
    }

    if (igst !== null && cgst !== null && sgst !== null) {
      if (igst > 0 && (cgst > 0 || sgst > 0)) {
        warnings.push({ code: 'TAX_SPLIT_ANOMALY', message: 'both IGST and CGST/SGST are charged on one invoice' });
      } else if (Math.abs(cgst - sgst) > 100) {
        warnings.push({ code: 'TAX_SPLIT_ANOMALY', message: `CGST (${(cgst / 100).toFixed(2)}) and SGST (${(sgst / 100).toFixed(2)}) differ` });
      }
    }

    const supplierName = cell(record, 'supplier_name');
    const notes = cell(record, 'notes');
    const textFields = [invoiceNo, supplierName, notes].filter(Boolean);
    const gstinCheck = gstin ? checkGstin(gstin) : undefined;
    result.rows.push({
      kind,
      file,
      line: record.line,
      invoiceNo,
      invoiceKey: normalizeInvoiceNo(invoiceNo),
      gstin,
      gstinCheck,
      supplierName,
      date: date ?? rawDate,
      taxable: taxable.value,
      igst,
      cgst,
      sgst,
      tax,
      itcAvailable,
      notes,
      errors,
      warnings,
      textFields,
    });
  }
  return result;
}
