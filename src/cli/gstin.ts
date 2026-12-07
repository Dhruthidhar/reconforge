/**
 * GSTIN helper for people writing test cases.
 *   npm run gstin -- 27AAPFU0939F1ZV        # check a GSTIN
 *   npm run gstin -- 27AAPFU0939F1Z          # 14 characters: prints the valid 15th (check) character
 */
import { checkGstin, gstinCheckChar } from '../engine/gstin.ts';

for (const arg of process.argv.slice(2)) {
  const g = arg.trim().toUpperCase();
  if (g.length === 14) {
    console.log(`${g} -> ${g}${gstinCheckChar(g)}  (check character ${gstinCheckChar(g)})`);
  } else {
    const r = checkGstin(g);
    console.log(r.valid ? `${g} is valid (${r.state})` : `${g} is INVALID: ${r.reason}`);
  }
}
