import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILE_NAMES, type FileKind } from '../engine/schema.ts';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const WORKSPACE = path.join(ROOT, 'workspace');
export const INPUTS = path.join(WORKSPACE, 'inputs');
export const OUTPUTS = path.join(WORKSPACE, 'outputs');
export const OUTBOX = path.join(WORKSPACE, 'outbox');
export const LEDGER = path.join(WORKSPACE, 'ledger');

for (const dir of [INPUTS, OUTPUTS, OUTBOX, LEDGER]) mkdirSync(dir, { recursive: true });

/** Case names are folder names: letters, digits, dot, dash and underscore only. */
export const CASE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface CaseRef {
  name: string;
  dir: string;
  source: 'inputs' | 'samples' | 'tests';
}

const SEARCH: Array<[CaseRef['source'], string]> = [
  ['inputs', INPUTS],
  ['samples', path.join(ROOT, 'samples')],
  ['tests', path.join(ROOT, 'tests', 'cases')],
];

export function resolveCase(name: string): CaseRef {
  const clean = name.trim().replace(/^(workspace\/)?inputs\//, '').replace(/^samples\//, '').replace(/\/+$/, '');
  if (!CASE_NAME.test(clean)) {
    throw new Error(`"${name}" is not a valid case name (use the folder name, e.g. sample-1-normal)`);
  }
  for (const [source, base] of SEARCH) {
    const dir = path.join(base, clean);
    if (existsSync(dir) && statSync(dir).isDirectory()) return { name: clean, dir, source };
  }
  throw new Error(`no case named "${clean}". Known cases: ${listCases().map((c) => c.name).join(', ') || 'none'}`);
}

export function listCases(): Array<CaseRef & { files: string[] }> {
  const out: Array<CaseRef & { files: string[] }> = [];
  for (const [source, base] of SEARCH) {
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort()) {
      const dir = path.join(base, name);
      if (!statSync(dir).isDirectory() || !CASE_NAME.test(name)) continue;
      out.push({ name, dir, source, files: readdirSync(dir).filter((f) => f.endsWith('.csv')) });
    }
  }
  return out;
}

export function readInputs(ref: CaseRef): Partial<Record<FileKind, string>> {
  const out: Partial<Record<FileKind, string>> = {};
  for (const kind of Object.keys(FILE_NAMES) as FileKind[]) {
    const file = path.join(ref.dir, FILE_NAMES[kind]);
    if (existsSync(file)) out[kind] = readFileSync(file, 'utf8');
  }
  return out;
}

export function outputDir(caseName: string): string {
  const dir = path.join(OUTPUTS, caseName);
  mkdirSync(dir, { recursive: true });
  return dir;
}
