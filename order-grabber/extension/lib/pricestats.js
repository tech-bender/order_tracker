// Price history from your own purchases (same idea as the Walmart Invoice Exporter's price watch):
// nothing is looked up online. For every item bought in two or more orders, the unit price paid
// each time. Unit price = line price / quantity, as printed on the receipt line, so order-wide
// promotions (e.g. Target Circle "30% off" on the whole order, Costco instant savings) and negative
// lines (returns) are NOT spread into it: these are prices BEFORE promotions.
// Orders flagged as returns/refunds, orders that fail validation and orders whose lines do not
// add up to their total are left out entirely (their line prices cannot be trusted).
globalThis.OG_PRICES = (() => {
  const U = globalThis.OG_UTIL;

  // orders -> [{ key, store, itemId, name, purchases: [{ date, unit (cents), qty, spend (cents), order }] }]
  // One purchase per item per order (several lines of one item in an order are combined).
  // Why an order's lines are not used for prices (null = usable).
  const skipReason = (o) => {
    if (o?.refund === true || U.parseCents(o?.orderTotal) < 0) return 'return';
    if (U.validateOrder(o, o?.store).error) return 'invalid';
    if (!U.reconcile(o).ok) return 'does not add up';
    return null;
  };
  // `stats` (optional object) receives { skipped } = number of orders left out.
  const buildItemIndex = (orders, stats) => {
    const byKey = new Map();
    if (stats) stats.skipped = 0;
    for (const o of orders) {
      if (skipReason(o)) { if (stats) stats.skipped++; continue; }
      const date = U.isoDay(o.orderDate);
      const inOrder = new Map();
      for (const i of o.items ?? []) {
        const qty = Number(i.quantity);
        const spend = U.parseCents(i.price);
        if (!(qty > 0) || !(spend > 0)) continue; // returns, savings lines, free items
        const id = String(i.usItemId ?? '').trim();
        const name = U.decodeEntities(i.productName).trim();
        const key = `${o.store}:${id || name.toLowerCase()}`;
        if (!id && !name) continue;
        const p = inOrder.get(key) ?? { key, store: o.store, itemId: id, name, qty: 0, spend: 0 };
        p.qty += qty; p.spend += spend;
        inOrder.set(key, p);
      }
      for (const p of inOrder.values()) {
        const e = byKey.get(p.key) ?? { key: p.key, store: p.store, itemId: p.itemId, name: p.name, purchases: [] };
        if (!e.name && p.name) e.name = p.name;
        e.purchases.push({ date, qty: p.qty, spend: p.spend, unit: Math.round(p.spend / p.qty), order: String(o.orderNumber) });
        byKey.set(p.key, e);
      }
    }
    for (const e of byKey.values()) e.purchases.sort((a, b) => a.date.localeCompare(b.date));
    return [...byKey.values()];
  };

  // Items bought in 2+ dated orders, with first/latest/low/high unit price and change since first.
  // Sorted: changed prices first, biggest percent move first.
  const priceHistory = (index) => index
    .map((e) => ({ ...e, points: e.purchases.filter((p) => p.date) }))
    .filter((e) => e.points.length >= 2)
    .map((e) => {
      const units = e.points.map((p) => p.unit);
      const first = units[0];
      const latest = units.at(-1);
      return {
        key: e.key, store: e.store, itemId: e.itemId, name: e.name, points: e.points,
        times: e.points.length, first, latest, low: Math.min(...units), high: Math.max(...units),
        changePct: first > 0 ? ((latest - first) / first) * 100 : 0,
        changed: Math.min(...units) !== Math.max(...units),
      };
    })
    .sort((a, b) => Number(b.changed) - Number(a.changed) || Math.abs(b.changePct) - Math.abs(a.changePct) || a.name.localeCompare(b.name));

  // Personal inflation (Laspeyres, as in the Walmart extension): items bought in BOTH the last
  // 12 months and the 12 before; the earlier quantities are repriced at the recent average unit
  // price. Needs at least 3 such items, else null (too little to say anything honest).
  // Clamp the day so Feb 29 minus 12 months is Feb 28, not Mar 1.
  const monthsBack = (now, n) => {
    const first = new Date(now.getFullYear(), now.getMonth() - n, 1);
    const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    return U.localDay(new Date(first.getFullYear(), first.getMonth(), Math.min(now.getDate(), last)));
  };
  const personalInflation = (index, now = new Date()) => {
    const today = U.localDay(now);
    const cut12 = monthsBack(now, 12);
    const cut24 = monthsBack(now, 24);
    const avg = (ps) => { const q = ps.reduce((a, p) => a + p.qty, 0); const s = ps.reduce((a, p) => a + p.spend, 0); return q > 0 ? { avg: s / q, qty: q } : null; };
    const both = [];
    let firstDate = null; let lastDate = null;
    for (const e of index) {
      const rp = e.purchases.filter((p) => p.date && p.date > cut12 && p.date <= today);
      const bp = e.purchases.filter((p) => p.date && p.date > cut24 && p.date <= cut12);
      const recent = avg(rp);
      const before = avg(bp);
      if (recent && before) {
        both.push({ name: e.name, store: e.store, before: before.avg, recent: recent.avg, qty: before.qty });
        for (const p of [...rp, ...bp]) {
          if (!firstDate || p.date < firstDate) firstDate = p.date;
          if (!lastDate || p.date > lastDate) lastDate = p.date;
        }
      }
    }
    if (both.length < 3) return { itemCount: both.length, ratePct: null };
    const then = both.reduce((a, x) => a + x.qty * x.before, 0);
    const nowCost = both.reduce((a, x) => a + x.qty * x.recent, 0);
    const movers = both.map((x) => ({ ...x, pct: ((x.recent - x.before) / x.before) * 100 }));
    return {
      itemCount: both.length,
      ratePct: ((nowCost - then) / then) * 100,
      basketThen: Math.round(then),
      basketNow: Math.round(nowCost),
      risers: movers.filter((m) => m.pct > 0).sort((a, b) => b.pct - a.pct).slice(0, 5),
      fallers: movers.filter((m) => m.pct < 0).sort((a, b) => a.pct - b.pct).slice(0, 5),
      from: cut24, split: cut12, to: today,
      firstDate, lastDate, promotionsIncluded: false, // prices are before promotions
    };
  };

  return { buildItemIndex, priceHistory, personalInflation, monthsBack };
})();
