// Isolated-world content script. Acts only when the side panel asks.
// A grab runs here, in the store's page, and reports to the background worker:
//   og-job   - status (progress text, failures, finished/stopped/failed)
//   og-store - orders, in batches of BATCH, so leaving the page loses at most one batch
(() => {
  const store = globalThis.ogStoreForUrl(location.href);
  if (!store) return;
  const U = globalThis.OG_UTIL;
  const BATCH = 10;

  // Ask mainworld.js a question. The answer comes over window.postMessage, which page scripts can
  // also see and fake, so callers validate whatever comes back. Resolves null if no answer in time.
  const askMain = (type, extra = {}, ms = 800) => new Promise((resolve) => {
    const nonce = crypto.randomUUID();
    const onMsg = (ev) => {
      const d = ev.data;
      if (ev.source !== window || d?.source !== 'order-grabber-main' || d.nonce !== nonce) return;
      window.removeEventListener('message', onMsg);
      clearTimeout(timer);
      resolve(d);
    };
    const timer = setTimeout(() => { window.removeEventListener('message', onMsg); resolve(null); }, ms);
    window.addEventListener('message', onMsg);
    window.postMessage({ source: 'order-grabber-content', type, nonce, ...extra }, location.origin);
  });

  // ---------- one grab at a time, per page ----------
  let job = null; // { runId, gen, range, stop, batch[], onlyIds }
  class Stopped extends Error {}
  const checkStop = () => { if (job?.stop) throw new Stopped('stopped'); };
  // Sleep that wakes up early when Stop is pressed.
  const sleep = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (job?.stop) return;
      await new Promise((r) => setTimeout(r, Math.min(250, end - Date.now())));
    }
  };
  // Never throws: in a reloaded extension chrome.runtime.sendMessage can throw straight away.
  const report = (patch) => { try { Promise.resolve(chrome.runtime.sendMessage({ type: 'og-job', store: store.id, runId: job.runId, patch })).catch(() => {}); } catch { /* extension context gone */ } };
  // Like report(), but waits for the worker's answer: { ok, applied } or null if it could not be reached.
  const reportAck = async (patch) => {
    try { return await chrome.runtime.sendMessage({ type: 'og-job', store: store.id, runId: job.runId, patch }); } catch { return null; }
  };
  const progress = (text) => { const first = !job.running; job.running = true; report(first ? { text, state: 'running' } : { text }); };
  const fail = (id, channel, why) => report({ failed: [{ id, channel, why }] });
  // Retry id of a record: a separately charged tip is not fetchable, so it is retried through its parent order.
  const retryOf = (o, why) => (o.parentOrderNumber
    ? { id: String(o.parentOrderNumber), channel: o.channel ?? 'online', why: `${why} (tip record ${o.orderNumber})` }
    : { id: String(o.orderNumber ?? ''), channel: o.channel ?? '', why });
  // The panel cannot be reached once the extension was reloaded, so say it on the page itself.
  const banner = (text) => {
    try {
      const el = document.createElement('div');
      el.setAttribute('role', 'alert');
      el.textContent = text;
      el.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:10px;background:#b00020;color:#fff;font:14px sans-serif;text-align:center';
      document.body.appendChild(el);
    } catch { /* no page to write to */ }
  };

  // Send the pending batch and keep holding it until the worker says it saved it. Saving is
  // idempotent (same order again = "unchanged"), so a retry after a lost acknowledgement is safe.
  // If it still cannot be saved, EVERY order in the batch is listed as failed (with its channel) so
  // Retry can fetch it again, and the grab stops with a clear reason.
  const contextGone = (e) => !chrome.runtime?.id || /context invalidated|receiving end does not exist/i.test(String(e?.message ?? e));
  const flush = async () => {
    if (!job.batch.length && !job.cancelled.length && !job.reconciled.length) return;
    const orders = job.batch.slice();
    const cancelled = job.cancelled.slice();
    const reconciled = job.reconciled.slice();
    let lastErr = 'no reply from the extension';
    let gone = false;
    for (let attempt = 1; attempt <= 2 && !gone; attempt++) {
      let r;
      try {
        if (!chrome.runtime?.id) throw new Error('Extension context invalidated');
        r = await chrome.runtime.sendMessage({ type: 'og-store', store: store.id, runId: job.runId, gen: job.gen, range: job.range, orders, cancelled, reconciled });
      } catch (e) {
        lastErr = String(e?.message ?? e);
        gone = contextGone(e);
        continue;
      }
      if (r?.refused) { job.batch.splice(0, orders.length); job.cancelled.splice(0, cancelled.length); job.reconciled.splice(0, reconciled.length); job.stop = true; throw new Error(r.reason); }
      if (r?.lost) { job.batch.splice(0, orders.length); job.cancelled.splice(0, cancelled.length); job.reconciled.splice(0, reconciled.length); job.stop = true; throw new Error(r.error); } // another run owns the store now
      if (r?.ok) {
        job.batch.splice(0, orders.length); job.cancelled.splice(0, cancelled.length); job.reconciled.splice(0, reconciled.length);
        for (const x of r.rejectedItems ?? []) fail(String(x.id ?? '').slice(0, 80), String(x.channel ?? ''), String(x.why ?? 'not kept'));
        return;
      }
      lastErr = r?.error ?? 'no reply from the extension';
    }
    job.batch.splice(0, orders.length);
    job.cancelled.splice(0, cancelled.length); job.reconciled.splice(0, reconciled.length);
    for (const o of orders) { const x = retryOf(o, `not saved: ${lastErr}`); fail(x.id, x.channel, x.why); }
    for (const c of cancelled) fail(c.id, c.channel, `removal not saved: ${lastErr}`);
    job.stop = true;
    if (gone) banner('Order Grabber: Extension was reloaded — reload this page and grab again.');
    throw new Error(gone
      ? 'Extension was reloaded — reload this page and grab again (this page lost contact with Order Grabber).'
      : `could not keep orders: ${lastErr}. They are listed as failed; use Retry once it works.`);
  };
  // Records of one order (parent and tip) always travel in the same batch, with the instruction to
  // remove tip records that no longer exist, so the worker can apply them in one write.
  const keepAll = async (records, reconcile) => {
    // Final date check on the order's own date (lists can use a different date field).
    const fit = records.filter((o) => {
      const d = U.isoDay(o.orderDate);
      return !(d && ((job.range.from && d < job.range.from) || (job.range.to && d > job.range.to)));
    });
    if (!fit.length) return false;
    if (job.batch.length && job.batch.length + fit.length > BATCH) {
      // flush() lists only what was queued: these records must be listed too, so Retry can fetch them.
      try { await flush(); } catch (e) {
        for (const o of fit) { const x = retryOf(o, `not saved: ${e.message}`); fail(x.id, x.channel, x.why); }
        throw e;
      }
    }
    job.batch.push(...fit);
    if (reconcile && fit.includes(records[0])) job.reconciled.push(reconcile);
    if (job.batch.length >= BATCH) await flush();
    return true;
  };
  const keep = (o) => keepAll([o]);

  // Date range rules. Undated rows are always included (safer to fetch than to miss).
  const shift = (day, n) => { const x = new Date(`${day}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const inRange = (iso, padDays = 0) => {
    const d = String(iso ?? '').slice(0, 10);
    if (!U.isRealDay(d)) return true;
    return (!job.range.from || d >= shift(job.range.from, -padDays)) && (!job.range.to || d <= shift(job.range.to, padDays));
  };

  // ---------- Save sample ----------
  // The saved page keeps its structure but loses: script bodies (session data), every value="..."
  // attribute (form fields, hidden tokens), <meta content> values, data-* attribute values, and the
  // query/fragment of every URL in href, src, action and srcset.
  const R = () => { if (!globalThis.OG_REDACT) throw new Error('redaction is not loaded; sample not saved'); return globalThis.OG_REDACT; };
  const stripAny = (u) => {
    if (!/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(u)) return u.replace(/[?#].*$/s, ''); // relative: cut at ? or #
    return R().stripUrl(u);
  };
  const redactHtml = (html) => String(html)
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script\s*>)/gi, '$1$2')
    .replace(/(\svalue\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi, '$1"[removed]"')
    .replace(/(<meta\b[^>]*?\scontent\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi, '$1"[removed]"')
    .replace(/(\sdata-[\w:.-]+\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi, '$1"[removed]"')
    .replace(/(\s(?:href|src|action)\s*=\s*)("([^"]*)"|'([^']*)'|([^\s>]+))/gi, (m, pre, _q, dq, sq, bare) => `${pre}"${stripAny(dq ?? sq ?? bare)}"`)
    .replace(/(\sstyle\s*=\s*)("[^"]*"|'[^']*')/gi, (m, pre, q) => `${pre}${q[0]}${q.slice(1, -1).replace(/url\(\s*(["']?)([^)"']*)\1\s*\)/gi, (x, _qt, u) => `url(${/^data:/i.test(u) ? 'data:' : stripAny(u)})`)}${q[0]}`)
    .replace(/(\ssrcset\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, _q, dq, sq) => `${pre}"${(dq ?? sq).split(',').map((c) => { const [u, ...rest] = c.trim().split(/\s+/); return [stripAny(u), ...rest].join(' '); }).join(', ')}"`);
  const collectSample = async () => {
    const d = await askMain('dump');
    const api = Array.isArray(d?.entries) ? d.entries : null;
    const sample = {
      tool: 'order-grabber', version: globalThis.OG_VERSION, kind: 'sample', store: store.id,
      capturedAt: new Date().toISOString(), url: stripAny(location.href), title: document.title,
      apiCaptureActive: api !== null, api: api ?? [], html: redactHtml(document.documentElement.outerHTML),
    };
    return R().redactValue(sample); // one more pass over the whole object right before it is saved
  };

  // ---------- Target: replay the order requests with the page's public API key ----------
  let pace = 2000;
  const slower = () => { pace = Math.min(pace * 2, 10000); };
  const grabTarget = async (known) => {
    const k = await askMain('get-target-key');
    if (typeof k?.key !== 'string' || !/^[A-Za-z0-9]{20,64}$/.test(k.key)) {
      throw new Error('Target API key not seen yet. Open your Target orders page, let it load, then try again.');
    }
    const headers = { accept: 'application/json', 'x-api-key': k.key };
    const ATTEMPTS = 4;
    // Timeout per request; retries on 429 / 5xx / network errors; no wait after the last try;
    // Stop cancels waits and further tries. Errors name the status and path only (no body text).
    const getJson = async (url) => {
      const path = new URL(url).pathname.replace(/\d{6,}|\d{4}-\d{4}-\d{4}-\d{4}/g, '<id>');
      let lastErr;
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        checkStop();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 15000);
        let retry = true;
        try {
          const r = await fetch(url, { credentials: 'include', headers, signal: ctrl.signal });
          if (r.ok) return await r.json();
          lastErr = new Error(`Target ${path} returned HTTP ${r.status}`);
          retry = r.status === 429 || r.status >= 500;
        } catch (e) {
          lastErr = new Error(`Target ${path}: ${e.name === 'AbortError' ? 'no reply in 15 s' : 'network error'}`);
        } finally {
          clearTimeout(timer);
        }
        if (!retry || attempt === ATTEMPTS) break;
        progress(`Retrying (${attempt}/${ATTEMPTS - 1}): ${lastErr.message}`);
        const limited = lastErr.message.includes('HTTP 429');
        if (limited) slower();
        await sleep(limited ? 15000 * attempt : 2000 * attempt);
      }
      checkStop();
      throw lastErr;
    };

    const base = 'https://api.target.com/post_orders/v1';
    const agg = 'https://api.target.com/guest_order_aggregations/v1/order_history';

    // Walk a history list (newest first). Stops early only when every row on a page has a date
    // and all are before the start date minus the 3-day buffer (list dates can differ from detail
    // dates, and the final filter uses the same buffer). A page that keeps failing, or answers in a
    // shape we do not know, is reported and the scan is marked INCOMPLETE (the grab carries on with
    // what it has, and says so at the end). An unknown shape on page 1 fails the grab.
    const PAGE_SIZE = 10;
    const MAX_PAGES = 100;
    let shapeError = null; // a list answered with a clearly wrong shape (rows missing / not an array)
    // `orders` must be an array. total_pages is optional: when it is missing or unusable, a full
    // page means "keep going" (see listAll), never "that was everything".
    const pageCount = (list) => {
      const n = Number(list.total_pages);
      return list.total_pages != null && Number.isInteger(n) && n >= 0 ? Math.max(n, 1) : null;
    };
    const sig = (rows) => JSON.stringify(rows.map((o) => o?.order_number ?? o?.store_receipt_id ?? o));
    // A list never throws (except Stop): trouble is reported, the scan marked incomplete, and the rows
    // read so far are kept, so the in-store list failing cannot discard the online list's work.
    const listAll = async (url, dateOf, label) => {
      const out = [];
      let page = 1;
      let totalPages = null;
      const seenPages = new Set();
      const cutoff = job.range.from ? shift(job.range.from, -3) : '';
      for (;;) {
        checkStop();
        let rows;
        try {
          const list = await getJson(`${url}${url.includes('?') ? '&' : '?'}page_number=${page}&page_size=${PAGE_SIZE}`);
          if (!list || typeof list !== 'object' || !Array.isArray(list.orders)) {
            shapeError = `Target ${label}: the list answer has an unexpected shape (no orders list). Order Grabber may need an update.`;
            throw new Error('the list answer has an unexpected shape (no orders list)');
          }
          rows = list.orders;
          totalPages = pageCount(list);
        } catch (e) {
          if (e instanceof Stopped) throw e;
          fail(`${label} page ${page}`, '', `${e.message}; the list may be incomplete`);
          job.incomplete = true;
          break;
        }
        const s = sig(rows);
        if (rows.length && seenPages.has(s)) { fail(`${label} page ${page}`, '', 'the list repeated an earlier page; stopped paging, the list may be incomplete'); job.incomplete = true; break; }
        seenPages.add(s);
        out.push(...rows);
        progress(`Listing ${label}: page ${page}${totalPages ? ` of ${totalPages}` : ''}`);
        const dated = rows.map((o) => String(dateOf(o) ?? '').slice(0, 10)).filter(U.isRealDay);
        const older = cutoff && rows.length && dated.length === rows.length && dated.every((d) => d < cutoff);
        page++;
        await sleep(pace);
        if (older) break;
        if (totalPages != null) { if (page > totalPages) break; } else if (rows.length < PAGE_SIZE) { job.inferred = true; break; } // unknown count: a short or empty page is taken as the end
        if (totalPages == null && page > MAX_PAGES) { fail(label, '', `stopped after ${MAX_PAGES} pages; the list may be incomplete`); job.incomplete = true; break; }
      }
      return out.filter((o) => inRange(dateOf(o), 3)); // list dates can differ from detail dates by a day or two
    };

    // Work list: either a retry of specific failed orders, or the history lists.
    let work;
    if (job.onlyIds) {
      work = job.onlyIds.map((f) => ({ id: String(f.id), channel: f.channel === 'store' ? 'store' : 'online' }));
    } else {
      const online = await listAll(`${base}/orders/history?order_purchase_type=ONLINE`, (o) => o.order_date, 'online orders');
      const inStore = await listAll(`${agg}?order_purchase_type=STORE&pending_order=true&shipt_status=true`, (o) => o.placed_date, 'in-store receipts');
      work = [
        ...online.map((o) => ({ id: String(o.order_number ?? ''), channel: 'online' })),
        ...inStore.map((o) => ({ id: String(o.store_receipt_id ?? ''), channel: 'store' })),
      ];
      if (shapeError && !work.length) throw new Error(shapeError); // nothing usable at all
    }
    const seen = new Set();
    work = work.filter((w) => w.id && !seen.has(`${w.channel}:${w.id}`) && seen.add(`${w.channel}:${w.id}`));

    let n = 0;
    let fetched = 0;
    for (const w of work) {
      checkStop();
      n++;
      if (known.has(U.orderKey(w.channel, w.id))) continue;
      progress(`${w.channel === 'store' ? 'In-store receipt' : 'Order'} ${n} of ${work.length}`);
      try {
        const url = w.channel === 'store' ? `${base}/orders/${encodeURIComponent(w.id)}/store` : `${base}/${encodeURIComponent(w.id)}`;
        const d = await getJson(url);
        // Online detail can yield the order plus a separate tip record (its own order number).
        const T = globalThis.OG_PROVIDERS.target;
        const recs = w.channel === 'store' ? [T.normalizeStore(d)].filter(Boolean) : (T.normalizeAll(d) ?? []);
        const o = recs[0];
        if (o && o.orderNumber !== w.id) throw new Error(`asked for ${w.id} but Target answered with ${o.orderNumber}`); // first record only
        if (o) {
          const tips = w.channel === 'online' ? T.tipChildren(d) : null;
          await keepAll(recs, tips && { id: w.id, channel: w.channel, keep: tips });
          fetched++;
        } else {
          const kind = T.classify ? T.classify(d, w.id, w.channel) : (T.isCancelled(d, w.id, w.channel) ? 'cancelled' : 'unreadable');
          if (kind === 'cancelled') {
            // Every line cancelled: drop the kept copy of exactly this id + channel (the worker checks both, and the date).
            job.cancelled.push({ id: w.id, channel: w.channel });
            if (job.cancelled.length >= BATCH) await flush();
          } else if (kind === 'free') {
            job.free++; // $0 with nothing paid: not saved, nothing deleted, not a failure
          } else {
            throw new Error(`Target's answer for ${w.id} is not an order detail Order Grabber can read`);
          }
        }
      } catch (e) {
        if (e instanceof Stopped || job.stop) throw e; // includes "orders were cleared" from flush()
        fail(w.id, w.channel, e.message);
      }
      await sleep(pace);
    }
    return `${work.length} orders listed, ${fetched} fetched${job.free ? `; ${job.free} free order(s) with nothing paid, not saved` : ''}${job.inferred && !job.incomplete ? '; coverage inferred (no page count from Target)' : ''}${job.incomplete ? '; INCOMPLETE: part of the order list could not be read, press Grab again to scan again' : ''}`;
  };

  // ---------- Costco: receipts the page itself has loaded ----------
  const grabCostco = async (known) => {
    progress('Reading the receipts this page has loaded…');
    const d = await askMain('reader-data', {}, 1500);
    if (!Array.isArray(d?.entries)) throw new Error("Order Grabber can't see this page's data. Reload the Costco page, then try again.");
    const entries = d.entries.filter((e) => e && typeof e.url === 'string' && typeof e.body === 'string'
      && new URL(e.url).origin === 'https://ecom-api.costco.com' && new URL(e.url).pathname === '/ebusiness/order/v1/orders/graphql');
    const dropped = Number.isInteger(d.dropped) && d.dropped > 0 ? d.dropped : 0; // page scripts can fake it
    if (dropped) {
      job.incomplete = true;
      fail('', 'warehouse', `${dropped} earlier receipts response(s) were discarded before they could be read; reload the page and open fewer receipts at a time`);
    }
    if (!entries.length) {
      throw new Error('No Costco receipts loaded yet. On Costco: Orders & Purchases → Warehouse, pick the date range, open the receipts you want, then press Grab again.');
    }
    const days = [];
    let partial = 0; let gqlErrors = 0; let receipts = 0;
    const seen = new Set();
    for (const e of entries) {
      if (e.truncated) { job.incomplete = true; fail('', 'warehouse', 'a receipts response was too large and was cut off'); continue; }
      let j; try { j = JSON.parse(e.body); } catch { continue; }
      if (Array.isArray(j?.errors) && j.errors.length) gqlErrors++;
      const list = j?.data?.receiptsWithCounts?.receipts;
      if (!Array.isArray(list)) continue;
      for (const r of list) {
        receipts++;
        const st = globalThis.OG_PROVIDERS.costco.status(r);
        if (st.kind !== 'full') { if (st.kind === 'partial') partial++; continue; }
        const o = globalThis.OG_PROVIDERS.costco.normalize(r);
        if (!o || seen.has(o.orderNumber)) continue;
        seen.add(o.orderNumber);
        days.push(U.isoDay(o.orderDate));
        if (known.has(U.orderKey('warehouse', o.orderNumber)) || !inRange(U.isoDay(o.orderDate))) continue;
        await keep(o);
      }
    }
    if (!receipts && gqlErrors) throw new Error("Costco's page returned errors for its receipts request. Reload the page and try again.");
    days.sort();
    const span = days.length ? `${days[0]} to ${days.at(-1)}` : 'none';
    return `${seen.size} complete receipt(s) on this page (dates ${span}); ${partial} listed without details: open those receipts on Costco's page, then Grab again. Costco online orders are not read yet.${job.incomplete ? ' INCOMPLETE: some loaded receipts were not read; reload the page, open fewer receipts, then Grab again.' : ''}`;
  };

  // ---------- Amazon: the order pages themselves (no order JSON) ----------
  const grabAmazon = async (known) => {
    const A = globalThis.OG_PROVIDERS.amazon;
    const ATTEMPTS = 3;
    // Same retry rules as Target. A sign-in or robot-check page stops the whole grab with a clear
    // message (fetching more would only make Amazon stricter).
    const getDoc = async (url) => {
      const path = new URL(url).pathname;
      let lastErr;
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        checkStop();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 20000);
        let retry = true;
        try {
          const r = await fetch(url, { credentials: 'include', signal: ctrl.signal });
          if (/\/ap\/signin|\/ap\/mfa/.test(r.url)) { job.stop = true; throw new Error('Amazon wants you to sign in again. Sign in on this tab, open Your Orders, then grab again (orders saved so far are kept).'); }
          if (r.ok) {
            const html = await r.text();
            if (/validateCaptcha|\/errors\/validateCaptcha|Enter the characters you see below/i.test(html)) {
              job.stop = true;
              throw new Error("Amazon is showing a robot check. Solve it on this tab, wait a few minutes, then grab again with \"Only collect new orders\" ticked.");
            }
            return new DOMParser().parseFromString(html, 'text/html');
          }
          lastErr = new Error(`Amazon ${path} returned HTTP ${r.status}`);
          retry = r.status === 429 || r.status >= 500;
        } catch (e) {
          if (job.stop) throw e;
          lastErr = new Error(`Amazon ${path}: ${e.name === 'AbortError' ? 'no reply in 20 s' : 'network error'}`);
        } finally {
          clearTimeout(timer);
        }
        if (!retry || attempt === ATTEMPTS) break;
        progress(`Retrying (${attempt}/${ATTEMPTS - 1}): ${lastErr.message}`);
        if (lastErr.message.includes('HTTP 429')) slower();
        await sleep(5000 * attempt);
      }
      checkStop();
      throw lastErr;
    };

    let work;
    let digital = 0;
    if (job.onlyIds) {
      work = job.onlyIds.map((f) => String(f.id));
    } else {
      // Which years to walk: the date range if one is set, else every year Amazon offers.
      const thisYear = new Date().getFullYear();
      const first = await getDoc(A.listUrl(job.range.to ? Number(job.range.to.slice(0, 4)) : thisYear, 0));
      const offered = [...first.querySelectorAll('[value^="year-"], [data-value^="year-"]')]
        .map((o) => (o.getAttribute('value') || o.getAttribute('data-value') || '').match(/^year-(\d{4})$/)?.[1]).filter(Boolean).map(Number);
      const top = job.range.to ? Number(job.range.to.slice(0, 4)) : thisYear;
      const bottom = job.range.from ? Number(job.range.from.slice(0, 4)) : offered.length ? Math.min(top, ...offered) : top - 10;
      work = [];
      const seenPages = new Set();
      const incomplete = (what, why) => { fail(what, '', `${why}; the list may be incomplete`); job.incomplete = true; };
      years: for (let y = top; y >= bottom; y--) {
        for (let page = 0; ; page++) {
          checkStop();
          let doc;
          try {
            doc = y === top && page === 0 ? first : await getDoc(A.listUrl(y, page));
          } catch (e) {
            if (e instanceof Stopped || job.stop) throw e;
            incomplete(`${y} orders page ${page + 1}`, e.message);
            break;
          }
          const { orders, hasNext } = A.parseList(doc);
          progress(`Listing ${y} orders: page ${page + 1}`);
          const sig = orders.map((o) => o.id).join();
          if (orders.length && seenPages.has(sig)) { incomplete(`${y} orders page ${page + 1}`, 'the list repeated an earlier page; stopped paging'); break; }
          seenPages.add(sig);
          if (!orders.length && hasNext) incomplete(`${y} orders page ${page + 1}`, 'no orders could be read but more pages are offered');
          for (const o of orders) {
            if (o.id.startsWith('D')) { digital++; continue; }
            if (inRange(U.isoDay(o.date))) work.push(o.id);
          }
          const dated = orders.map((o) => U.isoDay(o.date)).filter(Boolean);
          if (job.range.from && orders.length && dated.length === orders.length && dated.every((d) => d < job.range.from)) break years;
          if (!hasNext || !orders.length) break;
          await sleep(pace);
        }
      }
    }
    work = [...new Set(work)];

    let n = 0;
    let fetched = 0;
    for (const id of work) {
      checkStop();
      n++;
      if (known.has(id)) continue;
      progress(`Order ${n} of ${work.length}`);
      try {
        const o = A.parseDetails(await getDoc(A.detailsUrl(id)), id);
        await keep(o);
        fetched++;
      } catch (e) {
        if (e instanceof Stopped || job.stop) throw e;
        fail(id, 'online', e.message);
      }
      await sleep(pace);
    }
    const notes = [`${work.length} orders listed, ${fetched} fetched`];
    if (digital) notes.push(`${digital} digital order(s) skipped (not read yet)`);
    if (job.incomplete) notes.push('INCOMPLETE: part of the order list could not be read, press Grab again to scan again');
    notes.push('card used is not read yet');
    return notes.join('; ');
  };

  const graders = { target: grabTarget, costco: grabCostco, amazon: grabAmazon };

  const runGrab = async (msg) => {
    const run = graders[store.id];
    report({ state: 'starting', text: 'Starting…', range: job.range, retry: !!job.onlyIds });
    try {
      const note = await run(new Set((msg.known ?? []).map(String)));
      await flush();
      report({ state: job.stop ? 'stopped' : 'done', text: job.stop ? 'Stopped. Orders fetched so far are kept.' : job.incomplete ? 'Done, but the scan was incomplete.' : 'Done.', note, incomplete: !!job.incomplete });
    } catch (e) {
      try { await flush(); } catch { /* keep the first error */ }
      if (e instanceof Stopped) report({ state: 'stopped', text: 'Stopped. Orders fetched so far are kept.' });
      else report({ state: 'failed', text: `Grab failed: ${e.message}` });
    } finally {
      job = null;
    }
  };

  chrome.runtime.onMessage.addListener((msg, _sender, send) => {
    if (msg?.type === 'og-ping') {
      send({ ok: true, store: store.id, running: job?.runId ?? null });
      return false;
    }
    if (msg?.type === 'og-sample') {
      collectSample().then(send, (e) => send({ error: String(e) }));
      return true;
    }
    if (msg?.type === 'og-grab') {
      if (!graders[store.id]) { send({ error: `${store.label} reader is not built yet` }); return false; }
      if (job) { send({ error: job.stop ? 'The previous grab in this tab is still stopping. Try again in a moment.' : 'A grab is already running in this tab.' }); return false; } // job is cleared once the runner has really stopped
      const from = U.isRealDay(msg.from) ? msg.from : '';
      const to = U.isRealDay(msg.to) ? msg.to : '';
      if (from && to && from > to) { send({ error: 'The start date is after the end date.' }); return false; }
      job = {
        runId: String(msg.runId), gen: Number(msg.gen) || 0, range: { from, to }, stop: false, running: false, incomplete: false, inferred: false, free: 0, batch: [], cancelled: [], reconciled: [],
        onlyIds: Array.isArray(msg.onlyIds) && msg.onlyIds.length ? msg.onlyIds.slice(0, 500) : null,
      };
      runGrab(msg); // runs on; status goes to the background worker
      send({ ok: true, runId: job.runId });
      return false;
    }
    if (msg?.type === 'og-resume') {
      // The panel found a job past its lease and asks: is this run still alive in this page?
      if (_sender?.id && _sender.id !== chrome.runtime?.id) { send({ ok: false, error: 'refused' }); return false; }
      if (job && !job.stop && job.runId === String(msg.runId)) {
        const mine = job;
        job.running = true;
        // The worker renews the lease only for the same run and tab; wait for its answer.
        reportAck({ state: 'running' }).then((r) => {
          if (r?.ok && r.applied === true) send({ ok: true, alive: true, runId: mine.runId, applied: true });
          else { mine.stop = true; send({ ok: true, alive: false }); } // lost the store (or cannot tell): stop this runner
        });
        return true;
      }
      send({ ok: true, alive: false });
      return false;
    }
    if (msg?.type === 'og-stop') {
      if (job && (!msg.runId || msg.runId === job.runId)) job.stop = true;
      send({ ok: true, stopping: !!job });
      return false;
    }
    return false;
  });
})();
