/**
 * GSTIN validation: 15 characters = 2-digit state code + 10-char PAN
 * (5 letters, 4 digits, 1 letter) + entity number (1-9 or A-Z) + 'Z' +
 * a check character computed with the GSTN mod-36 algorithm.
 */
const CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export const STATE_CODES: Record<string, string> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand',
  '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim',
  '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya',
  '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh',
  '24': 'Gujarat', '25': 'Daman and Diu', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra',
  '28': 'Andhra Pradesh (old)', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu',
  '34': 'Puducherry', '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
  '97': 'Other Territory',
};

export function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const value = CHARSET.indexOf(first14[i]!);
    if (value < 0) return '?';
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHARSET[(36 - (sum % 36)) % 36]!;
}

export interface GstinCheck {
  gstin: string;
  valid: boolean;
  reason?: string;
  state?: string;
  pan?: string;
  expectedCheckChar?: string;
}

export function checkGstin(raw: string): GstinCheck {
  const gstin = raw.trim().toUpperCase();
  if (gstin.length !== 15) {
    return { gstin, valid: false, reason: `must be 15 characters, got ${gstin.length}` };
  }
  if (!PATTERN.test(gstin)) {
    return { gstin, valid: false, reason: 'does not match the GSTIN pattern (2-digit state, 5 letters, 4 digits, 1 letter, entity char, Z, check char)' };
  }
  const state = STATE_CODES[gstin.slice(0, 2)];
  if (!state) {
    return { gstin, valid: false, reason: `unknown state code ${gstin.slice(0, 2)}` };
  }
  const expected = gstinCheckChar(gstin.slice(0, 14));
  if (expected !== gstin[14]) {
    return { gstin, valid: false, reason: `check character is ${gstin[14]}, expected ${expected}`, state, expectedCheckChar: expected };
  }
  return { gstin, valid: true, state, pan: gstin.slice(2, 12) };
}

/** Builds a valid GSTIN from a state code, PAN and entity character (used by the synthetic data generator). */
export function makeGstin(stateCode: string, pan: string, entity = '1'): string {
  const first14 = `${stateCode}${pan}${entity}Z`;
  return first14 + gstinCheckChar(first14);
}
