// Redaction for diagnostic samples ("Save sample"). Pure functions, no browser APIs.
// Loaded in the isolated world (before content.js) and in the MAIN world (before mainworld.js).
// Global: OG_REDACT = { redactValue, redactString, redactBody, isSensitiveUrl, stripUrl, isSensitiveKey }.
// Used ONLY for sample saving; the data the readers use is never passed through here.
(() => {
  const MARK = '[redacted]';
  // Key names. LONG words match anywhere in the key; SHORT words only as a whole word
  // (keys are split on non-alphanumerics and camelCase), so author, side, inside, consider, accessPoint,
  // refreshRate and visitorCount survive (access_token / refresh_token still match `token`).
  const KEY_LONG = /token|secret|passw(or)?d|session|cookie|authorization|jwt|api[-_ ]?key|bearer|signature|credential/i;
  const KEY_SHORT = new Set(['auth', 'authn', 'authz', 'oauth', 'sid', 'otp', 'nonce', 'sig', 'pwd',
    'csrf', 'xsrf', 'verifier', 'challenge']);
  // Bare `code` is NOT a key word. These exact names (normalized to snake_case) are sensitive:
  const KEY_EXACT = new Set(['auth_code', 'authorization_code', 'oauth_code', 'code_verifier', 'code_challenge', 'verification_code', 'security_code', 'visitor_id', 'access_key']);
  // Name fields (exact, normalized): their string values are product/item names; the hyphen/underscore
  // joined-run rule is not applied to them (sample path only).
  const NAME_FIELD = /^(name|product_name|title|description|item_name|display_name|brand|item_description(_0\d)?|product_description)$/;
  const keyWords = (k) => String(k).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const normKey = (k) => keyWords(k).join('_');
  const isSensitiveKey = (k) => {
    const n = normKey(k);
    if (KEY_EXACT.has(n) || KEY_LONG.test(String(k))) return true;
    return keyWords(k).some((w) => KEY_SHORT.has(w));
  };
  const isNameField = (k) => k != null && NAME_FIELD.test(normKey(k));

  // Value shapes.
  const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
  const BEARER = /\bBearer\s+[^\s"',;]+/gi;
  // Plain run: 32+ chars of base64/hex alphabet without '-', '_' or '/'. Redacted when hex (with at least
  // one letter) or when it mixes letters with digits or both cases. Digit-only runs (order numbers,
  // item ids, amounts) and single-case letter-only runs are kept. URL paths split on '/' so each
  // segment is judged on its own.
  const RUN = /[A-Za-z0-9+=]{32,}/g;
  const tokenLike = (r) => {
    if (/^\d+$/.test(r)) return false;
    const letters = /[A-Za-z]/.test(r), digits = /\d/.test(r);
    if (/^[0-9a-fA-F]+$/.test(r)) return letters; // hex
    return letters && (digits || (/[a-z]/.test(r) && /[A-Z]/.test(r)));
  };
  // Joined run: 32+ chars including '-' and '_' (so a token split by them is still caught). Only runs that
  // contain '-' or '_' and mix lower case, upper case AND digits count (UUIDs and lower-case slugs survive).
  const JOINED = /[A-Za-z0-9+=_.-]{32,}/g;
  const joinedToken = (r) => /[-_.]/.test(r) && /[a-z]/.test(r) && /[A-Z]/.test(r) && /\d/.test(r);
  const isFullUrl = (t) => /^https?:\/\/\S+$/i.test(t);
  const isPathLike = (t) => /^\/[^\s]*$/.test(t);
  // relative URL with a query/fragment: no whitespace, a '/' in the part before '?' or '#'
  const isRelUrl = (t) => /^[^\s?#]*\/[^\s?#]*[?#]\S*$/.test(t);
  const redactString = (s, depth = 0, opts = {}) => {
    let t = String(s);
    const tr = t.trim();
    if (depth < 5 && /^[{[]/.test(tr)) { // stringified JSON blob: redact inside
      try { return JSON.stringify(redactValue(JSON.parse(tr), depth + 1)); } catch { /* not JSON */ }
    }
    let urlLike = false;
    if (isFullUrl(tr)) { t = stripUrl(tr); urlLike = true; } // query, fragment and userinfo removed
    else if (isRelUrl(tr)) { t = tr.split(/[?#]/)[0]; urlLike = true; } // relative URL: query and fragment removed
    else if (isPathLike(tr)) urlLike = true;
    t = t.replace(JWT, MARK).replace(BEARER, `Bearer ${MARK}`);
    if (!urlLike && !opts.name) t = t.replace(JOINED, (r) => (joinedToken(r) ? MARK : r));
    return t.replace(RUN, (r) => (tokenLike(r) ? MARK : r));
  };
  function redactValue(v, depth = 0, key = null) {
    if (depth > 60) return MARK;
    if (typeof v === 'string') return redactString(v, depth, { name: isNameField(key) });
    if (Array.isArray(v)) return v.map((x) => redactValue(x, depth + 1, key));
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = isSensitiveKey(k) ? MARK : redactValue(x, depth + 1, k);
      // {name|key: <sensitive>, value: ...} pairs (headers, cookies, form fields)
      for (const nk of ['name', 'key']) {
        if (typeof v[nk] === 'string' && isSensitiveKey(v[nk]) && 'value' in v) out.value = MARK;
      }
      return out;
    }
    return v;
  }
  // JSON text in, redacted JSON text out; null when it cannot be parsed (never keep unparsed text).
  const redactBody = (text) => {
    try { return JSON.stringify(redactValue(JSON.parse(text))); } catch { return null; }
  };

  const SENSITIVE_URL = /signin|sign-in|login|oauth|token/i;
  const SENSITIVE_HOSTS = new Set(['gsp.target.com']);
  const parse = (u) => new URL(u, 'https://invalid.example/');
  const isSensitiveUrl = (u) => {
    try {
      const x = parse(u);
      if (SENSITIVE_HOSTS.has(x.hostname.toLowerCase())) return true;
      if (/^auth[.-]/i.test(x.hostname) || SENSITIVE_URL.test(x.hostname + x.pathname)) return true;
      return x.pathname.split('/').some((seg) => /auth/i.test(seg)); // /auth, guest_auth, oauth2, ...
    } catch { return true; } // unparseable: do not keep
  };
  const stripUrl = (u) => {
    try {
      const x = parse(u);
      x.search = ''; x.hash = ''; x.username = ''; x.password = '';
      return x.href;
    } catch { return String(u).split(/[?#]/)[0]; }
  };

  const api = { redactValue, redactString, redactBody, isSensitiveUrl, stripUrl, isSensitiveKey };
  globalThis.OG_REDACT = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
