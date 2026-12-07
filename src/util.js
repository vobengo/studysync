// Normalise a phone number to international format. Ghana-friendly:
// 024 123 4567 -> +233241234567. Returns null if it doesn't look valid.
function normalizePhone(input) {
  if (input == null) return null;
  let p = String(input).replace(/[\s\-().]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  if (p.startsWith('+')) {
    return /^\+[1-9][0-9]{8,14}$/.test(p) ? p : null;
  }
  if (/^0[0-9]{9}$/.test(p)) return '+233' + p.slice(1);
  if (/^233[0-9]{9}$/.test(p)) return '+' + p;
  return null;
}

// Returns def when v is empty, a validated integer when in range, else null.
function intIn(v, min, max, def) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function isHttpUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

// Trim and cap length. Null/undefined become ''.
function str(v, max) {
  return String(v ?? '').trim().slice(0, max);
}

module.exports = { normalizePhone, intIn, isHttpUrl, str };
