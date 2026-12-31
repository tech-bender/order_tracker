// Runs inside the store's own page (MAIN world) on order pages only.
// Anything here is visible to the page's own scripts, so nothing coming back over this bridge is
// trusted: the content script and the background worker validate it again.
// Two copies of JSON the page loads:
//   readerLog - ONLY the exact order endpoints a reader uses (Costco receipts). Used by Grab.
//   sampleLog - small rolling copy of other JSON, used only by "Save sample" (to build new readers).
// The "Save sample" copy skips sign-in/token endpoints, strips URL query strings and redacts
// token/secret/password/session/cookie/authorization values in JSON. The Grab data path is untouched.
// Request header NAMES are logged; header VALUES are never logged (they can hold login tokens).
// The one exception is Target's public x-api-key, kept in memory and handed over on request.
(() => {
  const SAMPLE_ENTRIES = 60;
  const SAMPLE_BODY = 1_000_000;
  const READER_ENTRIES = 40;
  const READER_BODY = 4_000_000;
  // Exact origin + path of each endpoint a reader consumes.
  const READER_ENDPOINTS = [
    { origin: 'https://ecom-api.costco.com', path: '/ebusiness/order/v1/orders/graphql' },
  ];
  const isReaderUrl = (u) => {
    try {
      const x = new URL(u, location.href);
      return READER_ENDPOINTS.some((e) => x.origin === e.origin && x.pathname === e.path);
    } catch { return false; }
  };
  const sampleLog = [];
  const readerLog = [];
  let readerDropped = 0; // reader responses pushed out of the log: the content script reports the scan incomplete

  // ---- Redaction for the diagnostic "Save sample" copy only (lib/redact.js, loaded before this file). ----
  // The data path (readerLog, used by Grab) is never altered; these run on the sample path
  // and on the dump output.
  const R = globalThis.OG_REDACT;
  const isSensitiveUrl = (u) => R.isSensitiveUrl(u);
  const stripQuery = (u) => R.stripUrl(u);
  const redact = (v) => R.redactValue(v);
  const redactBody = (text) => R.redactBody(text);
  const scrub = (e) => ({ ...e, url: stripQuery(e.url), finalUrl: undefined, body: redactBody(e.body) ?? '' });

  // `e.body` is already capped by the caller (null when the response was over the cap and never read).
  const keep = (e) => {
    const reader = isReaderUrl(e.url);
    // classify by the requested URL and by the final (post-redirect) URL
    // (a redirect to a sign-in URL is dropped even when the requested URL was a reader endpoint)
    if (e.finalUrl && isSensitiveUrl(e.finalUrl)) return;
    if (!reader && isSensitiveUrl(e.url)) return;
    const log = reader ? readerLog : sampleLog;
    const cap = reader ? READER_ENTRIES : SAMPLE_ENTRIES;
    const max = reader ? READER_BODY : SAMPLE_BODY;
    const body = typeof e.body === 'string' ? e.body : '';
    const tooBig = e.body == null || body.length > max;
    if (log.length >= cap) { log.shift(); if (reader) readerDropped++; }
    // Over the cap: keep a marker with no body (a cut-off JSON could not be redacted safely).
    const entry = { ...e, truncated: tooBig, body: tooBig ? '' : body };
    log.push(reader ? entry : scrub(entry));
  };
  // Read at most `max` characters before cloning/decoding fully; null when over the cap.
  const readCapped = async (res, max) => {
    const len = Number(res.headers.get('content-length'));
    if (Number.isFinite(len) && len > max) return null;
    const body = res.clone().body;
    if (!body || typeof body.getReader !== 'function') {
      const t = await res.clone().text();
      return t.length > max ? null : t;
    }
    const reader = body.getReader();
    const dec = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      if (text.length > max) { try { await reader.cancel(); } catch { /* ignore */ } return null; }
    }
    return text + dec.decode();
  };
  const isJson = (ct) => /json/i.test(ct ?? '');
  const abs = (u) => {
    try { return new URL(u, location.href).href; } catch { return String(u); }
  };
  // Target's public web API key. The only header VALUE kept, and only for target.com,
  // so the content script can make Target's order requests. Never written to the log.
  let targetKey = null;
  const headerValue = (h, name) => {
    try {
      if (!h) return null;
      if (typeof h.get === 'function') return h.get(name);
      if (Array.isArray(h)) return h.find((p) => p[0].toLowerCase() === name)?.[1] ?? null;
      const k = Object.keys(h).find((x) => x.toLowerCase() === name);
      return k ? h[k] : null;
    } catch {
      return null;
    }
  };
  // Only take the key from Target's order service: other Target services use other keys.
  const noteKey = (url, headers) => {
    const u = new URL(abs(url));
    if (u.origin !== 'https://api.target.com' || !u.pathname.startsWith('/post_orders/')) return;
    const v = headerValue(headers, 'x-api-key');
    if (typeof v === 'string' && /^[A-Za-z0-9]{20,64}$/.test(v)) targetKey = v;
  };
  const headerNames = (h) => {
    try {
      if (!h) return [];
      if (typeof h.keys === 'function') return [...h.keys()];
      if (Array.isArray(h)) return h.map((p) => p[0]);
      return Object.keys(h);
    } catch {
      return [];
    }
  };
  const record = (via, url, method, status, names, body, finalUrl) => keep({
    via, url: abs(url), finalUrl: finalUrl ? abs(finalUrl) : undefined, method: String(method ?? 'GET').toUpperCase(), status, headerNames: names, body,
  });

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { isSensitiveUrl, stripQuery, redact, redactBody, keep, scrub, readCapped, readerLog, sampleLog, readerDropped: () => readerDropped, SAMPLE_BODY, SAMPLE_ENTRIES };
  }
  if (typeof window === 'undefined') return; // loaded by tests in node: no page hooks

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      try {
        const req = args[0];
        noteKey(typeof req === 'string' ? req : req?.url ?? String(req), args[1]?.headers ?? req?.headers);
      } catch { /* never break the page */ }
      const p = origFetch.apply(this, args);
      p.then((res) => {
        if (!isJson(res.headers.get('content-type'))) return;
        const req = args[0];
        const url = typeof req === 'string' ? req : req?.url ?? String(req);
        const method = args[1]?.method ?? req?.method;
        const names = [...new Set([...headerNames(req?.headers), ...headerNames(args[1]?.headers)])];
        const max = isReaderUrl(url) ? READER_BODY : SAMPLE_BODY;
        if ((!isReaderUrl(url) && isSensitiveUrl(url)) || (res.url && isSensitiveUrl(res.url))) return; // never read sign-in/token responses
        return readCapped(res, max).then((body) => record('fetch', url, method, res.status, names, body, res.url));
      }).catch(() => {});
      return p;
    };
  }

  const XHR = window.XMLHttpRequest;
  if (XHR) {
    const meta = new WeakMap();
    const { open, send, setRequestHeader } = XHR.prototype;
    XHR.prototype.open = function (method, url, ...rest) {
      meta.set(this, { method, url, names: [] });
      return open.call(this, method, url, ...rest);
    };
    XHR.prototype.setRequestHeader = function (name, value) {
      meta.get(this)?.names.push(name);
      if (String(name).toLowerCase() === 'x-api-key') {
        const m = meta.get(this);
        if (m) noteKey(m.url, { 'x-api-key': value });
      }
      return setRequestHeader.call(this, name, value);
    };
    XHR.prototype.send = function (...args) {
      const m = meta.get(this);
      if (m) {
        this.addEventListener('load', () => {
          try {
            if (!isJson(this.getResponseHeader('content-type'))) return;
            const body = this.responseType === '' || this.responseType === 'text'
              ? this.responseText
              : this.responseType === 'json' ? JSON.stringify(this.response) : '';
            record('xhr', m.url, m.method, this.status, m.names, body ?? '', this.responseURL);
          } catch { /* never break the page */ }
        });
      }
      return send.apply(this, args);
    };
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (d?.source !== 'order-grabber-content') return;
    if (d.type === 'dump') {
      window.postMessage({ source: 'order-grabber-main', type: 'dump-result', nonce: d.nonce, entries: [...readerLog.map(scrub), ...sampleLog] }, location.origin);
    } else if (d.type === 'reader-data') {
      window.postMessage({ source: 'order-grabber-main', type: 'reader-result', nonce: d.nonce, entries: readerLog, dropped: readerDropped }, location.origin);
    } else if (d.type === 'get-target-key') {
      window.postMessage({ source: 'order-grabber-main', type: 'key-result', nonce: d.nonce, key: targetKey }, location.origin);
    }
  });
})();
