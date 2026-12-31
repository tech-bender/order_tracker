// Shared helpers for store readers, the background worker, the side panel and the dashboard.
// Output matches the Walmart_Orders.json shape the importer reads.
globalThis.OG_UTIL = (() => {
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // ---------- dates ----------
  // A real calendar day "YYYY-MM-DD" (rejects 2026-02-31).
  const isRealDay = (iso) => {
    const m = String(iso ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return false;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
  };
  // "2026-09-09" or "2026-09-09T12:00:00.000Z" -> "Sep 9, 2026". Uses the date as the store wrote it
  // (the store's own local day), never converting time zones.
  const fmtDate = (iso) => {
    const m = String(iso ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m || !isRealDay(m[0])) return '';
    return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
  };
  // A timestamp ending in Z (or a +hh:mm offset) is an instant, not the store's day: show the machine's
  // local calendar day ("2025-03-06T02:00:00.000Z" is Mar 5 in US time zones). A plain date or a
  // timestamp without a zone is formatted as written, like fmtDate.
  const fmtDateLocal = (iso) => {
    const s = String(iso ?? '');
    if (!fmtDate(s) || !/T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/i.test(s)) return fmtDate(s);
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return '';
    return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
  };
  // "Sep 9, 2026" -> "2026-09-09" ('' if unparseable or not a real day)
  const isoDay = (s) => {
    const m = String(s ?? '').match(/^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/);
    if (!m || !MONTHS.includes(m[1])) return '';
    const iso = `${m[3]}-${String(MONTHS.indexOf(m[1]) + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    return isRealDay(iso) ? iso : '';
  };
  // Today / n days ago as local "YYYY-MM-DD" (local calendar, not UTC).
  const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return localDay(d); };

  // ---------- money (integer cents everywhere) ----------
  // Store value (number or "12.34" string) -> integer cents, or null when missing/invalid.
  // Missing is NOT zero: callers decide what a missing amount means.
  const centsOrNull = (v) => {
    if (v == null || (typeof v === 'string' && v.trim() === '')) return null;
    const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,\s]/g, ''));
    if (!Number.isFinite(n)) return null;
    return Math.round(Number((n * 100).toFixed(6)));
  };
  // Required amount: a missing or invalid value is an error, never $0.00 (a real 0 is fine).
  const needCents = (v, what, id, who) => {
    const c = centsOrNull(v);
    if (c == null) throw new Error(`${id}: ${who} sent no ${what}`);
    return c;
  };
  // Lenient version for optional fields that really are zero when absent (e.g. no gift wrap).
  const cents = (v) => centsOrNull(v) ?? 0;
  // Line total from a unit price and a quantity, rounded once at the line (not unit-then-multiply).
  const lineCents = (unit, qty) => {
    const n = typeof unit === 'number' ? unit : Number(String(unit ?? '').replace(/[$,\s]/g, ''));
    const q = Number(qty);
    if (unit == null || unit === '' || !Number.isFinite(n) || !Number.isFinite(q)) return null;
    return Math.round(Number((n * q * 100).toFixed(6)));
  };
  // integer cents -> "$9.99" / "-$9.99"
  const fromCents = (c) => (c < 0 ? `-$${(-c / 100).toFixed(2)}` : `$${(c / 100).toFixed(2)}`);
  // number -> "$9.99" (kept for readers that hold dollars)
  const money = (n) => fromCents(cents(n));
  // "$9.99" / "-$9.99" / "" -> integer cents ('' and missing -> 0; use isMoney to validate first)
  const parseCents = (s) => centsOrNull(s) ?? 0;
  const MONEY_RE = /^-?\$\d{1,3}(,?\d{3})*(\.\d{2})?$|^-?\$\d+(\.\d{2})?$/;
  const isMoney = (s) => s === '' || MONEY_RE.test(String(s));

  // ---------- payments ----------
  // "Ending in 1234: $9.99; Gift Card: $1.00" -> [{label, last4, cents}]
  const parsePayments = (split) => String(split ?? '').split(';').map((p) => p.trim()).filter(Boolean).map((part) => {
    const m = part.match(/^(.*):\s*(-?\$[\d,.]+)$/);
    if (!m) return { label: part, last4: null, cents: null };
    return { label: m[1].trim(), last4: m[1].match(/Ending in (\d{4})/i)?.[1] ?? null, cents: centsOrNull(m[2]) };
  });

  // ---------- reconciliation ----------
  // Separate checks, each reporting expected / observed / delta in cents:
  //   balance: items + tax + tip + shipping + bag fee + other fees - discounts == order total
  //   tenders: payments add up to the order total (only when the order lists payment amounts)
  // A reader may also attach `check` (its own failed check, as text); that fails too.
  const reconcile = (o) => {
    const problems = [];
    if (o.check) problems.push(String(o.check));
    const items = (o.items ?? []).reduce((a, i) => a + parseCents(i.price), 0);
    const expected = items + parseCents(o.tax) + parseCents(o.tip) + parseCents(o.deliveryCharges)
      + parseCents(o.bagFee) + parseCents(o.otherFees) - parseCents(o.discounts);
    const total = parseCents(o.orderTotal);
    if (expected !== total) problems.push(`lines add to ${fromCents(expected)} but the total is ${fromCents(total)} (off by ${fromCents(total - expected)})`);
    const pays = parsePayments(o.paymentSplit);
    if (pays.length && pays.every((p) => p.cents != null)) {
      const paid = pays.reduce((a, p) => a + p.cents, 0);
      if (paid !== total) problems.push(`payments add to ${fromCents(paid)} but the total is ${fromCents(total)} (off by ${fromCents(total - paid)})`);
    }
    return { ok: problems.length === 0, problems };
  };
  const reconciles = (o) => reconcile(o).ok;

  // ---------- text ----------
  // Target sends names with HTML character references ("Teal&#39;s", "&#8482;"): turn them into text.
  const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  const decodeEntities = (s) => String(s ?? '').replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });

  // ---------- one validator for grabs, imports and stored data ----------
  // Keeps only known fields, checks types, sizes, real dates and money formats.
  // Returns { order } (a clean copy) or { error }.
  const STORE_HOSTS = { target: 'www.target.com', amazon: 'www.amazon.com', costco: 'www.costco.com', samsclub: 'www.samsclub.com' };
  const MONEY_FIELDS = ['orderTotal', 'tax', 'tip', 'deliveryCharges', 'bagFee', 'otherFees', 'donations', 'discounts'];
  const CHANNELS = ['online', 'store', 'warehouse'];
  const str = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, max) : '');
  // Order identity is channel + number. Online orders keep the bare number (the old storage layout).
  const orderKey = (channel, id) => (!channel || channel === 'online' ? String(id) : `${channel}:${id}`);

  // Documented charges (order.charges[]), the same contract as parseCharges in walmart-actual/lib/plan.mjs:
  // amount = integer cents (number) or "$x.xx"; date = "YYYY-MM-DD" or "Mon D, YYYY"; card | last4; account.
  // Returns { charges } (canonical copy; undefined when absent) or { error }. A bad list is never
  // dropped quietly: without it the importer could auto-match an order it has to block.
  const MAX_CHARGES = 50;
  const validateCharges = (raw) => {
    if (raw == null || (Array.isArray(raw) && raw.length === 0)) return {};
    if (!Array.isArray(raw) || raw.length > MAX_CHARGES) return { error: 'charges[] is not a list, or is too long' };
    const charges = [];
    for (const c of raw) {
      const o = c && typeof c === 'object' ? c : { amount: c };
      const n = typeof o.amount === 'number' ? o.amount
        : typeof o.amount === 'string' && o.amount.trim() ? Math.round(Number(o.amount.replace(/[$,\s]/g, '')) * 100) : NaN;
      const amount = Math.abs(n);
      const date = !o.date ? '' : typeof o.date !== 'string' ? null : isRealDay(o.date) ? o.date : isoDay(o.date) || null;
      const cardRaw = o.card ?? o.last4;
      const card = cardRaw == null ? '' : String(cardRaw).match(/(\d{4})\D*$/)?.[1] ?? null;
      const account = o.account;
      if (!Number.isSafeInteger(amount) || amount <= 0 || date === null || card === null
        || (account != null && !((typeof account === 'string' && account.length <= 100) || typeof account === 'number'))) return { error: 'charges[] has an unreadable entry' };
      charges.push({ amount, ...(date ? { date } : {}), ...(card ? { card } : {}), ...(account != null ? { account: String(account) } : {}) });
    }
    return { charges };
  };

  const validateOrder = (o, store) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return { error: 'not an order' };
    if (!STORE_HOSTS[store] || (o.store && o.store !== store)) return { error: `wrong store ${str(o.store, 20)}` };
    const orderNumber = str(o.orderNumber, 80);
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{2,79}$/.test(orderNumber)) return { error: 'missing or odd order number' };
    if (!isoDay(o.orderDate)) return { error: `${orderNumber}: order date is not a real date` };
    if (o.deliveredDate && !isoDay(o.deliveredDate)) return { error: `${orderNumber}: delivered date is not a real date` };
    for (const f of MONEY_FIELDS) {
      if (o[f] != null && !isMoney(o[f])) return { error: `${orderNumber}: ${f} is not an amount` };
    }
    if (!o.orderTotal) return { error: `${orderNumber}: no order total` };
    if (!Array.isArray(o.items) || o.items.length > 1000) return { error: `${orderNumber}: items missing or too many` };
    const items = [];
    for (const i of o.items) {
      if (!i || typeof i !== 'object') return { error: `${orderNumber}: bad item` };
      if (!isMoney(i.price) || i.price === '') return { error: `${orderNumber}: item price is not an amount` };
      const q = i.quantity == null || String(i.quantity).trim() === '' ? NaN : Number(i.quantity); // blank is not 0
      if (!Number.isFinite(q) || Math.abs(q) > 100000) return { error: `${orderNumber}: item quantity is not a number` };
      const link = str(i.productLink, 300);
      items.push({
        usItemId: str(i.usItemId, 40),
        productName: str(i.productName, 400),
        productLink: link.startsWith(`https://${STORE_HOSTS[store]}/`) ? link : '',
        quantity: q,
        price: i.price,
      });
    }
    const clean = {
      store,
      // A row without a channel stays without one (readers treat it as online), so it can still be matched by number.
      ...(o.channel ? { channel: CHANNELS.includes(o.channel) ? o.channel : 'online' } : {}),
      orderNumber,
      orderDate: o.orderDate,
      deliveredDate: o.deliveredDate ?? '',
      paymentSplit: str(o.paymentSplit, 600),
      items,
    };
    for (const f of MONEY_FIELDS) clean[f] = o[f] ?? '';
    if (o.parentOrderNumber) clean.parentOrderNumber = str(o.parentOrderNumber, 80);
    if (o.check) clean.check = str(o.check, 300);
    if (o.warehouse) clean.warehouse = str(o.warehouse, 80);
    if (o.refund === true) clean.refund = true;
    const ch = validateCharges(o.charges);
    if (ch.error) return { error: `${orderNumber}: ${ch.error}` };
    if (ch.charges) clean.charges = ch.charges;
    return { order: clean };
  };

  return {
    MONTHS, isRealDay, fmtDate, fmtDateLocal, isoDay, localDay, daysAgo,
    centsOrNull, needCents, cents, lineCents, fromCents, money, parseCents, isMoney, parsePayments,
    reconcile, reconciles, decodeEntities, orderKey, validateOrder,
  };
})();
