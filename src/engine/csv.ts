/**
 * Minimal RFC 4180 CSV reader that remembers the file line each record starts
 * on, so every figure can be cited back to the line a person sees when they
 * open the file (line 1 = header row, as in Excel's row numbers).
 */
export interface CsvRecord {
  line: number;
  cells: string[];
}

export function parseCsv(text: string): CsvRecord[] {
  const src = text.replace(/^﻿/, '');
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  let sawAny = false;

  const endCell = () => {
    cells.push(cell);
    cell = '';
  };
  const endRecord = () => {
    endCell();
    if (!(cells.length === 1 && cells[0]!.trim() === '')) {
      records.push({ line: recordLine, cells });
    }
    cells = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    sawAny = true;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line++;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.trim() === '') {
      cell = '';
      inQuotes = true;
    } else if (ch === ',') {
      endCell();
    } else if (ch === '\r') {
      // handled with \n
    } else if (ch === '\n') {
      endRecord();
      line++;
      recordLine = line;
    } else {
      cell += ch;
    }
  }
  if (sawAny && (cell !== '' || cells.length > 0)) {
    endRecord();
  }
  return records;
}

export function toCsv(rows: Array<Array<string | number>>): string {
  return (
    rows
      .map((row) =>
        row
          .map((value) => {
            const s = String(value);
            return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
          })
          .join(','),
      )
      .join('\n') + '\n'
  );
}
