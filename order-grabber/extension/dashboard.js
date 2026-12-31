// Dashboard: reads kept orders from extension storage. Nothing is fetched from any store here.
const $ = (id) => document.getElementById(id);
const U = globalThis.OG_UTIL;
const { parseCents, reconciles, isoDay, decodeEntities } = U;
const nameOf = (i) => decodeEntities(i.productName);
const STORE_ORDER = ['target', 'amazon', 'costco', 'samsclub']; // fixed colour order, never re-ranked
const LABEL = Object.fromEntries(OG_STORES.map((s) => [s.id, s.label]));
const color = (id) => `var(--s-${id})`;
const fmt = (c) => (c / 100).toLocaleString(undefined, { style: 'currency', currency: 'USD' });
const fmtShort = (c) => (c >= 100000 ? `$${Math.round(c / 100000)}k` : `$${Math.round(c / 100)}`);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

let all = {};                  // store -> orders
const selected = new Set();    // stores shown (empty = all)
const picked = new Set();      // orders ticked for "Export selected", as "store:channel:orderNumber"
const toggled = new Set();     // Detail defaults to expanded on a selected day.
const keyOf = (o) => `${o.store}:${o.channel ?? 'online'}:${o.orderNumber}`;

const say = (text, kind = 'ok') => { const n = $('notice'); n.hidden = !text; n.textContent = text; n.className = `status ${kind}`; };

// ---------- filters ----------
// Local calendar throughout (no UTC conversion, which could shift a month boundary).
const periodRange = () => {
  const now = new Date();
  const y = now.getFullYear();
  const v = $('period').value;
  if (v === '12') { const d = new Date(y, now.getMonth() - 11, 1); return [U.localDay(d), '9999']; }
  if (v === 'ytd') return [`${y}-01-01`, '9999'];
  if (v === 'last') return [`${y - 1}-01-01`, `${y - 1}-12-31`];
  return ['', '9999'];
};

const filtered = () => {
  const [from, to] = periodRange();
  const out = [];
  for (const [store, orders] of Object.entries(all)) {
    if (selected.size && !selected.has(store)) continue;
    const ch = $('channelFilter').value;
    for (const o of orders) {
      const d = isoDay(o.orderDate);
      if (ch && (o.channel ?? 'online') !== ch) continue;
      if (d && d >= from && d <= to) out.push({ ...o, store, day: d, cents: parseCents(o.orderTotal) });
    }
  }
  return out.sort((a, b) => b.day.localeCompare(a.day));
};

const storesPresent = () => STORE_ORDER.filter((s) => all[s]?.length);

const renderChips = () => {
  const box = $('storeChips');
  box.innerHTML = '';
  const mk = (id, text) => {
    const b = document.createElement('button');
    b.className = 'chip';
    b.textContent = text;
    b.setAttribute('aria-pressed', String(id ? selected.has(id) : selected.size === 0));
    b.addEventListener('click', () => {
      if (!id) selected.clear(); else if (selected.has(id)) selected.delete(id); else selected.add(id);
      renderAll();
    });
    box.append(b);
  };
  mk(null, 'All stores');
  for (const s of storesPresent()) mk(s, LABEL[s]);
  $('clearStore').innerHTML = storesPresent().map((s) => `<option value="${s}">${esc(LABEL[s])}</option>`).join('') || '<option value="">(none)</option>';
};

// ---------- tiles ----------
const spanMonths = (orders) => {
  if (!orders.length) return 0;
  const days = orders.map((o) => o.day).sort();
  const [a, b] = [days[0], days.at(-1)];
  return (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7)) + 1;
};
const renderTiles = (orders) => {
  const total = orders.reduce((a, o) => a + o.cents, 0);
  $('kTotal').textContent = orders.length ? fmt(total) : '–';
  $('kOrders').textContent = orders.length ? orders.length.toLocaleString() : '–';
  $('kAvg').textContent = orders.length ? fmt(Math.round(total / orders.length)) : '–';
  $('kMonth').textContent = orders.length ? fmt(Math.round(total / Math.max(1, spanMonths(orders)))) : '–';
};

// ---------- monthly stacked bars ----------
const monthSeries = (orders) => {
  if (!orders.length) return [];
  const days = orders.map((o) => o.day).sort();
  let [y, m] = [Number(days[0].slice(0, 4)), Number(days[0].slice(5, 7))];
  const end = days.at(-1).slice(0, 7);
  const out = [];
  for (;;) {
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    out.push({ ym, by: {} });
    if (ym >= end) break;
    m++; if (m > 12) { m = 1; y++; }
  }
  const idx = Object.fromEntries(out.map((r, i) => [r.ym, i]));
  for (const o of orders) { const r = out[idx[o.day.slice(0, 7)]]; r.by[o.store] = (r.by[o.store] ?? 0) + o.cents; }
  return out;
};

const niceMax = (v) => { if (v <= 0) return 100; const p = 10 ** Math.floor(Math.log10(v)); for (const k of [1, 2, 2.5, 5, 10]) if (k * p >= v) return k * p; return 10 * p; };

const renderChart = (orders) => {
  const series = monthSeries(orders);
  const stores = STORE_ORDER.filter((s) => orders.some((o) => o.store === s));
  $('legend').innerHTML = stores.length > 1
    ? stores.map((s) => `<span><span class="swatch" style="background:${color(s)}"></span>${esc(LABEL[s])}</span>`).join('')
    : '';
  if (!series.length) { $('chart').innerHTML = '<p class="muted">No orders in this view. Grab orders from the side panel, or import saved files.</p>'; $('monthTable').innerHTML = ''; return; }

  const W = 1000, H = 260, L = 56, R = 8, T = 10, B = 26;
  const maxV = niceMax(Math.max(...series.map((r) => Object.values(r.by).reduce((a, v) => a + v, 0))));
  const pw = (W - L - R) / series.length;
  const bw = Math.max(2, Math.min(28, pw * 0.7));
  const y = (v) => T + (H - T - B) * (1 - v / maxV);
  const parts = [`<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Spending by month">`];
  parts.push('<g class="grid">');
  for (let i = 0; i <= 4; i++) parts.push(`<line x1="${L}" x2="${W - R}" y1="${y(maxV * i / 4)}" y2="${y(maxV * i / 4)}" />`);
  parts.push('</g><g class="axis">');
  for (let i = 0; i <= 4; i++) parts.push(`<text x="${L - 6}" y="${y(maxV * i / 4) + 4}" text-anchor="end">${fmtShort(maxV * i / 4)}</text>`);
  const every = Math.ceil(series.length / 12);
  series.forEach((r, i) => {
    if (i % every === 0) parts.push(`<text x="${L + pw * i + pw / 2}" y="${H - 8}" text-anchor="middle">${MONTHS[Number(r.ym.slice(5, 7)) - 1]}${r.ym.endsWith('-01') || i === 0 ? ' ' + r.ym.slice(2, 4) : ''}</text>`);
  });
  parts.push('</g>');
  series.forEach((r, i) => {
    const x = L + pw * i + (pw - bw) / 2;
    let acc = 0;
    const segs = stores.filter((s) => r.by[s]);
    segs.forEach((s, si) => {
      const v = r.by[s];
      const y0 = y(acc), y1 = y(acc + v);
      const gap = si > 0 ? 2 : 0; // 2px surface gap between stacked segments
      const h = Math.max(0, y0 - y1 - gap);
      if (si === segs.length - 1 && h > 4) {
        const rr = Math.min(4, bw / 2);
        parts.push(`<path fill="${color(s)}" d="M${x},${y1 + h} V${y1 + rr} Q${x},${y1} ${x + rr},${y1} H${x + bw - rr} Q${x + bw},${y1} ${x + bw},${y1 + rr} V${y1 + h} Z" />`);
      } else {
        parts.push(`<rect fill="${color(s)}" x="${x}" y="${y1}" width="${bw}" height="${h}" />`);
      }
      acc += v;
    });
    // Hit target: the whole column, wider than the bar.
    parts.push(`<rect class="hit" data-i="${i}" x="${L + pw * i}" y="${T}" width="${pw}" height="${H - T - B}" fill="transparent" />`);
  });
  parts.push('</svg>');
  $('chart').innerHTML = parts.join('');

  const tip = $('tip');
  $('chart').querySelectorAll('.hit').forEach((el) => {
    el.addEventListener('mousemove', (ev) => {
      const r = series[Number(el.dataset.i)];
      const total = Object.values(r.by).reduce((a, v) => a + v, 0);
      tip.innerHTML = `<div class="t">${monthLabel(r.ym)}</div>`
        + stores.filter((s) => r.by[s]).map((s) => `<div class="r"><span><span class="swatch" style="background:${color(s)}"></span>${esc(LABEL[s])}</span><span>${fmt(r.by[s])}</span></div>`).join('')
        + `<div class="r" style="margin-top:4px;font-weight:600"><span>Total</span><span>${fmt(total)}</span></div>`;
      tip.hidden = false;
      const x = Math.min(ev.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
      tip.style.left = `${x}px`;
      tip.style.top = `${ev.clientY + 14}px`;
    });
    el.addEventListener('mouseleave', () => { tip.hidden = true; });
  });

  // Table view of the same numbers (also covers colour contrast for the lighter series).
  $('monthTable').innerHTML = `<table><thead><tr><th>Month</th>${stores.map((s) => `<th class="n">${esc(LABEL[s])}</th>`).join('')}<th class="n">Total</th></tr></thead><tbody>`
    + [...series].reverse().map((r) => `<tr><td>${monthLabel(r.ym)}</td>${stores.map((s) => `<td class="n">${r.by[s] ? fmt(r.by[s]) : ''}</td>`).join('')}<td class="n">${fmt(Object.values(r.by).reduce((a, v) => a + v, 0))}</td></tr>`).join('')
    + '</tbody></table>';
};

// ---------- by store ----------
const renderByStore = (orders) => {
  const sums = STORE_ORDER.map((s) => [s, orders.filter((o) => o.store === s).reduce((a, o) => a + o.cents, 0), orders.filter((o) => o.store === s).length]).filter((r) => r[2]);
  const max = Math.max(1, ...sums.map((r) => r[1]));
  $('byStore').innerHTML = sums.length
    ? sums.map(([s, c, n]) => `<div class="storebar"><span>${esc(LABEL[s])}</span><div class="bar" style="width:${Math.max(2, 100 * c / max)}%;background:${color(s)}"></div><span class="n" style="text-align:right">${fmt(c)}<br><span class="muted">${n} orders</span></span></div>`).join('')
    : '<p class="muted">No orders in this view.</p>';
};

// ---------- needs attention ----------
const renderAttention = (orders) => {
  const bad = orders.map((o) => ({ o, r: U.reconcile(o) })).filter((x) => !x.r.ok);
  $('attention').innerHTML = bad.length
    ? `<p class="muted" style="margin-top:0">${bad.length} order(s) that don't add up. The next grab with "Only collect new orders" fetches them again; ones that still fail need a look.</p>`
      + '<div class="scrollbox"><table><thead><tr><th>Date</th><th>Store</th><th>Order</th><th class="n">Total</th></tr></thead><tbody>'
      + bad.map(({ o, r }) => `<tr><td class="nowrap"><a href="${dayLink(o.day)}">${o.day}</a></td><td>${esc(LABEL[o.store])}</td><td>${esc(o.orderNumber)}<div class="items">${r.problems.map(esc).join('<br>')}</div></td><td class="n">${fmt(o.cents)}</td></tr>`).join('')
      + '</tbody></table></div>'
    : '<p class="muted">Every order in this view adds up to its total.</p>';
};

// ---------- most bought ----------
const groupItems = (orders, includeHistory = false) => {
  // "Orders" counts distinct orders containing the item; returned lines (negative amounts) are
  // counted separately and taken off what was spent.
  const items = new Map();
  for (const o of orders) {
    for (const i of o.items ?? []) {
      const k = `${o.store}:${i.usItemId || i.productName}`;
      const r = items.get(k) ?? { store: o.store, name: nameOf(i), id: i.usItemId, history: [], orders: new Set(), qty: 0, cents: 0, returns: 0 };
      const c = parseCents(i.price);
      if (c < 0) r.returns++; else { r.orders.add(keyOf(o)); r.qty += Math.abs(Number(i.quantity) || 1); }
      if (includeHistory) r.history.push({ day: o.day, order: o.orderNumber, qty: Number(i.quantity), cents: c });
      r.cents += c;
      items.set(k, r);
    }
  }
  for (const r of items.values()) r.times = r.orders.size;
  return [...items.values()];
};
const renderMostBought = (orders) => {
  const top = groupItems(orders).sort((a, b) => b.times - a.times || b.cents - a.cents).slice(0, 15);
  $('mostBought').innerHTML = top.length
    ? '<table><thead><tr><th>Item</th><th>Store</th><th class="n">Orders</th><th class="n">Units</th><th class="n">Returns</th><th class="n">Spent</th></tr></thead><tbody>'
      + top.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(LABEL[r.store])}</td><td class="n">${r.times}</td><td class="n">${r.qty}</td><td class="n">${r.returns || ''}</td><td class="n">${fmt(r.cents)}</td></tr>`).join('')
      + '</tbody></table>'
    : '<p class="muted">No items in this view.</p>';
};

// ---------- price history ----------
const pct = (v) => `${v > 0 ? '▲ +' : v < 0 ? '▼ ' : ''}${v.toFixed(1)}%`;
// Small trend line for one item: thin line, a dot per purchase with a hover label.
const sparkline = (points) => {
  const W = 140, H = 30, P = 5;
  const units = points.map((p) => p.unit);
  const lo = Math.min(...units), hi = Math.max(...units);
  const x = (i) => P + (points.length === 1 ? (W - 2 * P) / 2 : (i * (W - 2 * P)) / (points.length - 1));
  const y = (v) => (hi === lo ? H / 2 : P + (H - 2 * P) * (1 - (v - lo) / (hi - lo)));
  const line = points.map((p, i) => `${x(i).toFixed(1)},${y(p.unit).toFixed(1)}`).join(' ');
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Unit price from ${fmt(points[0].unit)} to ${fmt(points.at(-1).unit)}">`
    + `<polyline points="${line}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`
    + points.map((p, i) => `<g><circle cx="${x(i).toFixed(1)}" cy="${y(p.unit).toFixed(1)}" r="2.5" fill="var(--accent)"/><circle cx="${x(i).toFixed(1)}" cy="${y(p.unit).toFixed(1)}" r="7" fill="transparent"><title>${p.date}: ${fmt(p.unit)} each${p.qty !== 1 ? ` (×${p.qty})` : ''}</title></circle></g>`).join('')
    + '</svg>';
};
const renderPrices = (orders) => {
  // Personal inflation uses the chosen stores and order types over the last 24 months,
  // whatever period is picked above (it always compares the last 12 months with the 12 before).
  const ch = $('channelFilter').value;
  const scope = Object.entries(all).filter(([s]) => !selected.size || selected.has(s))
    .flatMap(([s, list]) => list.map((o) => ({ ...o, store: s }))).filter((o) => !ch || (o.channel ?? 'online') === ch);
  const stats = {};
  const inf = OG_PRICES.personalInflation(OG_PRICES.buildItemIndex(scope, stats));
  const skippedNote = stats.skipped ? ` ${stats.skipped} order(s) left out (returns, or lines that do not add up to the total).` : '';
  const moverList = (list) => list.map((m) => `<li>${esc(m.name)} <span class="muted">${fmt(Math.round(m.before))} → ${fmt(Math.round(m.recent))}</span> <b>${pct(m.pct)}</b></li>`).join('');
  $('inflation').innerHTML = inf.ratePct == null
    ? `<p class="muted" style="margin-top:0">Your personal inflation rate needs at least 3 items bought both in the last 12 months and in the 12 months before (found ${inf.itemCount}).${esc(skippedNote)}</p>`
    : `<div class="tiles" style="grid-template-columns: 1fr 2fr 2fr">
        <div class="tile"><div class="muted">Your personal inflation</div><div class="big">${pct(inf.ratePct)}</div>
          <div class="muted">${inf.itemCount} items bought in both periods: the earlier basket ${fmt(inf.basketThen)} would cost ${fmt(inf.basketNow)} at recent prices.</div></div>
        <div class="tile"><div class="muted">Went up most</div><ul class="movers">${moverList(inf.risers) || '<li class="muted">none</li>'}</ul></div>
        <div class="tile"><div class="muted">Went down most</div><ul class="movers">${moverList(inf.fallers) || '<li class="muted">none</li>'}</ul></div>
      </div>
      <p class="muted">Compares ${inf.split.slice(0, 7)} – ${inf.to.slice(0, 7)} with the 12 months before. Each item is weighted by how many you bought earlier.
        Based on ${inf.itemCount} items, purchases dated ${esc(inf.firstDate)} to ${esc(inf.lastDate)}. Prices are before promotions: Target Circle offers and Costco instant savings are not included.${esc(skippedNote)}</p>`;

  const hist = OG_PRICES.priceHistory(OG_PRICES.buildItemIndex(orders)).filter((e) => $('steadyToo').checked || e.changed);
  const shown = hist.slice(0, 30);
  $('priceWatch').innerHTML = hist.length
    ? `<p class="muted" style="margin-top:0">${hist.length} item(s) bought more than once in this view${hist.length > shown.length ? `, showing the ${shown.length} with the biggest change` : ''}. Hover a dot for the date and price.</p>`
      + '<div class="scrollbox"><table><thead><tr><th>Item</th><th>Store</th><th class="n">Bought</th><th class="n">First</th><th class="n">Latest</th><th class="n">Low – high</th><th class="n">Change</th><th>Trend</th></tr></thead><tbody>'
      + shown.map((e) => `<tr><td>${esc(e.name)}</td><td>${esc(LABEL[e.store])}</td><td class="n">${e.times}×</td><td class="n">${fmt(e.first)}</td><td class="n">${fmt(e.latest)}</td>`
        + `<td class="n nowrap">${fmt(e.low)} – ${fmt(e.high)}</td><td class="n nowrap">${e.changed ? pct(e.changePct) : 'steady'}</td><td>${sparkline(e.points)}</td></tr>`).join('')
      + '</tbody></table></div>'
    : '<p class="muted">No item in this view was bought more than once' + ($('steadyToo').checked ? '.' : ' at a different price. Tick "Include items whose price never changed" to see steady ones.') + '</p>';
};


// Calendar links and item history open the same daily receipt view.
let month = '';
let day = '';
let catalog = [];
const dayLink = (date) => `#/orders/${date}`;
const dateLabel = (date) => new Date(date + 'T12:00:00').toLocaleDateString('en-US', {
  weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
});
const unitPrice = (cents, qty) => qty ? fmt(Math.round(cents / Math.abs(qty))) : '–';

function renderCatalog() {
  const q = $('itemSearch').value.trim().toLowerCase();
  const sort = {
    recent: (a, b) => b.history[0].day.localeCompare(a.history[0].day),
    spent: (a, b) => b.cents - a.cents,
    frequency: (a, b) => b.times - a.times,
    name: (a, b) => a.name.localeCompare(b.name),
  };
  const rows = catalog.filter((r) => `${r.name} ${r.id ?? ''}`.toLowerCase().includes(q)).sort(sort[$('itemSort').value]);
  $('catalog').innerHTML = `<p class="muted">${rows.length} items · Select an item for its purchase history.</p>`
    + rows.map((r) => `<details class="product"><summary><strong>${esc(r.name || r.id)}</strong>
      <span class="muted">${esc(LABEL[r.store])} · ${r.times} ${r.times === 1 ? 'order' : 'orders'}</span>
      <b>${fmt(r.cents)}</b></summary>
      <table><thead><tr><th>Date</th><th>Order</th><th class="n">Qty</th><th class="n">Unit price</th><th class="n">Line total</th></tr></thead><tbody>
      ${r.history.map((p) => `<tr><td><a href="${dayLink(p.day)}">${dateLabel(p.day)}</a></td><td>${esc(p.order)}</td>
        <td class="n">${p.qty}</td><td class="n">${unitPrice(p.cents, p.qty)}</td><td class="n">${fmt(p.cents)}</td></tr>`).join('')}
      </tbody></table></details>`).join('');
}

function renderCalendar(orders) {
  const months = [...new Set(orders.map((o) => o.day.slice(0, 7)))];
  $('calendar').hidden = !months.length && !day;
  $('allDays').hidden = !day;
  if (!months.includes(month)) month = months[0];
  $('month').innerHTML = months.map((m) => `<option value="${m}">${monthLabel(m)}</option>`).join('');
  $('month').value = month || '';
  $('older').disabled = !month || month === months.at(-1);
  $('newer').disabled = !month || month === months[0];
  $('monthSpend').textContent = '';
  $('days').replaceChildren();
  if (!month) return;
  const totals = new Map();
  let sum = 0;
  for (const o of orders) {
    if (!o.day.startsWith(month)) continue;
    totals.set(o.day, (totals.get(o.day) ?? 0) + o.cents);
    sum += o.cents;
  }
  $('monthSpend').textContent = `${fmt(sum)} · ${totals.size} shopping ${totals.size === 1 ? 'day' : 'days'}`;
  const [year, number] = month.split('-').map(Number);
  const offset = new Date(year, number - 1, 1).getDay();
  const count = new Date(year, number, 0).getDate();
  const cells = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => `<small>${d}</small>`);
  for (let i = 0; i < offset; i++) cells.push('<span></span>');
  for (let i = 1; i <= count; i++) {
    const date = month + '-' + String(i).padStart(2, '0');
    if (!totals.has(date)) {
      cells.push(`<span>${i}</span>`);
      continue;
    }
    const amount = fmt(totals.get(date));
    cells.push(`<a href="${dayLink(date)}" aria-label="${dateLabel(date)}, ${amount}"${day === date ? ' aria-current="date"' : ''}>${i}<b>${amount}</b></a>`);
  }
  $('days').innerHTML = cells.join('');
}

function changeMonth(index) {
  month = $('month').options[index].value;
  if (day) location.hash = '#/orders';
  else renderCalendar(filtered());
}
$('month').addEventListener('change', () => changeMonth($('month').selectedIndex));
$('older').addEventListener('click', () => changeMonth($('month').selectedIndex + 1));
$('newer').addEventListener('click', () => changeMonth($('month').selectedIndex - 1));
$('itemSearch').addEventListener('input', renderCatalog);
$('itemSort').addEventListener('change', renderCatalog);

// ---------- order list ----------
const CHANNEL_NOTE = { store: ' <span class="muted">(in store)</span>', warehouse: ' <span class="muted">(warehouse)</span>' };
// Full breakdown of one order, in cents, with each check.
const detailHtml = (o) => {
  const r = U.reconcile(o);
  const line = (label, v, sign = 1) => (parseCents(v) ? `<tr><td colspan="3">${label}</td><td class="n">${fmt(sign * parseCents(v))}</td></tr>` : '');
  const itemsTotal = (o.items ?? []).reduce((a, i) => a + parseCents(i.price), 0);
  return `<div class="detail"><table><thead><tr><th>Item</th><th class="n">Qty</th><th class="n">Unit price</th><th class="n">Line total</th></tr></thead><tbody>`
    + (o.items ?? []).map((i) => `<tr><td>${esc(nameOf(i))} <span class="muted">${esc(i.usItemId)}</span></td>
      <td class="n">${esc(i.quantity)}</td><td class="n">${unitPrice(parseCents(i.price), Number(i.quantity))}</td>
      <td class="n">${fmt(parseCents(i.price))}</td></tr>`).join('')
    + `<tr class="sub"><td colspan="3">Items</td><td class="n">${fmt(itemsTotal)}</td></tr>`
    + line('Tax', o.tax) + line('Shipping', o.deliveryCharges) + line('Bag fee', o.bagFee) + line('Other fees', o.otherFees) + line('Tip', o.tip) + line('Donations', o.donations)
    + line('Discounts', o.discounts, -1)
    + `<tr class="sub"><td colspan="3">Order total</td><td class="n">${fmt(parseCents(o.orderTotal))}</td></tr>`
    + `</tbody></table><p class="muted">Paid: ${esc(o.paymentSplit || 'no payment details')}${o.warehouse ? ` · ${esc(o.warehouse)}` : ''}</p>`
    + `<p>${r.ok ? '✓ Adds up.' : `<span class="flag">⚠</span> ${r.problems.map(esc).join('<br>')}`}</p></div>`;
};
function matchingOrders(orders) {
  const q = $('search').value.trim().toLowerCase();
  const rows = q
    ? orders.filter((o) => String(o.orderNumber).toLowerCase().includes(q) || (o.items ?? []).some((i) => nameOf(i).toLowerCase().includes(q)))
    : orders;
  return day ? rows.filter((o) => o.day === day) : rows;
}
function renderOrders(orders) {
  const rows = matchingOrders(orders);
  const shown = day ? rows : rows.slice(0, 300);
  $('orderHeading').textContent = day ? `${dateLabel(day)} · ${fmt(rows.reduce((sum, o) => sum + o.cents, 0))}` : 'Orders';
  $('orders').innerHTML = rows.length
    ? `<p class="muted" style="margin-top:0">${rows.length} order(s)${rows.length > shown.length ? `, showing the newest ${shown.length} (search or filter to narrow; "Export this view" includes all ${rows.length})` : ''}. Select a date for all receipts that day, or an order number to toggle its details.</p>`
      + '<table><thead><tr><th><span class="sr">Select</span></th><th>Date</th><th>Store</th><th>Order</th><th>Items</th><th class="n">Total</th></tr></thead><tbody>'
      + shown.map((o) => {
        const k = keyOf(o);
        const expanded = Boolean(day) !== toggled.has(k);
        return `<tr><td><input type="checkbox" class="pick" data-k="${esc(k)}" aria-label="Select order ${esc(o.orderNumber)}"${picked.has(k) ? ' checked' : ''}></td>`
          + `<td class="nowrap"><a href="${dayLink(o.day)}">${o.day}</a></td><td>${esc(LABEL[o.store])}${CHANNEL_NOTE[o.channel] ?? ''}</td>`
          + `<td><button class="linkish" data-open="${esc(k)}" aria-expanded="${expanded}">${esc(o.orderNumber)}</button>${reconciles(o) ? '' : ' <span class="flag" title="Doesn&#39;t add up">⚠ check</span>'}</td>`
          + `<td class="items">${esc((o.items ?? []).map((i) => `${nameOf(i)}${Number(i.quantity) > 1 ? ' ×' + i.quantity : ''}`).join(' · ').slice(0, 220))}</td><td class="n">${fmt(o.cents)}</td></tr>`
          + (expanded ? `<tr><td></td><td colspan="5">${detailHtml(o)}</td></tr>` : '');
      }).join('')
      + '</tbody></table>'
    : '<p class="muted">No matching orders.</p>';
  updateSelectedButton();
}
// "Export selected" exports every ticked order, including ones the current filters/search hide;
// say how many of those there are.
const updateSelectedButton = () => {
  const visible = new Set(matchingOrders(filtered()).map(keyOf));
  const hidden = OG_EXPORT.hiddenPickedCount(picked, visible);
  $('exportSelected').textContent = `Export selected (${picked.size})`;
  $('exportSelected').disabled = !picked.size;
  const n = $('hiddenPicked');
  if (n) { n.hidden = !hidden; n.textContent = hidden ? `${hidden} selected order(s) are hidden by the current filters and will still be exported.` : ''; }
};
$('orders').addEventListener('change', (ev) => {
  const k = ev.target?.dataset?.k;
  if (!k) return;
  if (ev.target.checked) picked.add(k); else picked.delete(k);
  updateSelectedButton();
});
$('orders').addEventListener('click', (ev) => {
  const k = ev.target?.closest?.('[data-open]')?.dataset.open;
  if (!k) return;
  if (toggled.has(k)) toggled.delete(k); else toggled.add(k);
  renderOrders(filtered());
});

// ---------- export ----------
for (const [k, f] of Object.entries(OG_EXPORT.FORMATS)) $('exportFormat').add(new Option(f.label, k));
const exportOrders = (orders, label) => {
  if (!orders.length) { say('Nothing to export.', 'warn'); return; }
  const stores = new Set(orders.map((o) => o.store));
  if ($('exportFormat').value === 'json' && stores.size > 1) { say('The Actual importer reads one store per file: pick one store (the chips above) for a JSON export, or use CSV/Excel.', 'warn'); return; }
  try {
    const clean = orders.map(({ day, cents, ...o }) => o); // drop dashboard-only fields
    const name = OG_EXPORT.save(clean, $('exportFormat').value, stores.size === 1 ? LABEL[[...stores][0]].replace(/\W+/g, '') : label);
    say(`Download started: ${name} (${orders.length} orders).`);
  } catch (e) {
    say(`Export failed: ${e.message}`, 'error');
  }
};
$('exportView').addEventListener('click', () => {
  exportOrders(matchingOrders(filtered()), 'AllStores');
});
$('exportSelected').addEventListener('click', () => {
  const rows = Object.entries(all).flatMap(([s, list]) => list.map((o) => ({ ...o, store: s }))).filter((o) => picked.has(keyOf(o)));
  exportOrders(rows, 'Selected');
});

const renderAll = () => {
  renderChips();
  const orders = filtered();
  const route = location.hash.split('/')[1];
  const page = route === 'items' || route === 'orders' ? route : 'overview';
  $('overview').hidden = page !== 'overview';
  $('itemsPage').hidden = page !== 'items';
  $('ordersPage').hidden = page !== 'orders';
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === '#/' + page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('tip').hidden = true;
  if (page === 'orders') {
    renderCalendar(orders);
    renderOrders(orders);
  } else if (page === 'items') {
    catalog = groupItems(orders, true);
    renderCatalog();
    renderPrices(orders);
  } else {
    renderTiles(orders);
    renderChart(orders);
    renderByStore(orders);
    renderAttention(orders);
    renderMostBought(orders);
  }
};

function readRoute() {
  const requested = location.hash.match(/^#\/orders\/(\d{4}-\d{2}-\d{2})$/)?.[1];
  day = requested && U.isRealDay(requested) ? requested : '';
  if (day) month = day.slice(0, 7);
  $('search').value = '';
  toggled.clear();
}
$('days').addEventListener('click', (event) => {
  if (event.target.closest('a[aria-current]')) $('receipts').scrollIntoView({ block: 'start' });
});
readRoute();
window.addEventListener('hashchange', () => {
  readRoute();
  renderAll();
  if (day) $('receipts').scrollIntoView({ block: 'start' });
  else window.scrollTo(0, 0);
});

const load = async () => {
  all = await OG_DB.getAll();
  // Drop ticked orders that no longer exist (e.g. after Clear).
  const existing = new Set(Object.entries(all).flatMap(([s, list]) => list.map((o) => keyOf({ ...o, store: s }))));
  const dropped = OG_EXPORT.pruneSelection(picked, existing);
  for (const k of [...toggled]) if (!existing.has(k)) toggled.delete(k);
  renderAll();
  if (dropped) say(`${dropped} selected order(s) no longer exist and were unselected.`, 'warn');
  const bytes = await chrome.storage.local.getBytesInUse(null).catch(() => null);
  const n = Object.values(all).reduce((a, l) => a + l.length, 0);
  $('usage').textContent = bytes == null ? '' : `${n.toLocaleString()} orders kept in this browser, using ${(bytes / 1048576).toFixed(1)} MB.`;
};

// ---------- import / clear ----------
$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async () => {
  const files = [...$('importFile').files];
  $('importFile').value = '';
  const counts = {};
  const problems = [];
  // Capture each store's clear-generation (meta.<store>.gen, the same record db.js uses) when the
  // import starts. The worker refuses a batch if the store was cleared since.
  const gens = {};
  const metaKeys = OG_STORES.map((st) => `meta.${st.id}`);
  const metas = await chrome.storage.local.get(metaKeys);
  for (const st of OG_STORES) gens[st.id] = Number(metas[`meta.${st.id}`]?.gen ?? 0);
  let stopped = false;
  for (const f of files) {
    if (stopped) break;
    try {
      if (f.size > 100 * 1048576) throw new Error('file is over 100 MB');
      const data = JSON.parse(await f.text());
      if (!Array.isArray(data)) throw new Error('not an Order Grabber orders file (expected a list of orders)');
      const byStore = {};
      let unknown = 0;
      for (const o of data) {
        if (!OG_STORES.some((s) => s.id === o?.store)) { unknown++; continue; }
        if (!(o.items?.length) && parseCents(o.orderTotal) === 0) continue; // cancelled $0 orders
        (byStore[o.store] ??= []).push(o);
      }
      if (!Object.keys(byStore).length) throw new Error('no orders from a known store');
      if (unknown) problems.push(`${f.name}: ${unknown} row(s) without a known store`);
      // The background worker validates and writes (one writer, one store at a time).
      for (const [s, list] of Object.entries(byStore)) {
        for (let i = 0; i < list.length; i += 1000) {
          const r = await chrome.runtime.sendMessage({ type: 'og-import', store: s, gen: gens[s], orders: list.slice(i, i + 1000) });
          if (r?.stale) { stopped = true; throw new Error(r.error ?? 'Orders were cleared during import; import stopped'); }
          if (!r?.ok) throw new Error(r?.error ?? 'no reply from the extension');
          const c = (counts[s] ??= { added: 0, updated: 0, unchanged: 0, kept: 0, rejected: [] });
          c.added += r.added; c.updated += r.updated; c.unchanged += r.unchanged; c.kept += r.kept; c.rejected.push(...r.rejected);
        }
      }
    } catch (e) {
      problems.push(`${f.name}: ${e.message}`);
    }
  }
  const lines = Object.entries(counts).map(([s, c]) => `${LABEL[s]}: ${c.added} added, ${c.updated} replaced (better copy), ${c.unchanged} already kept, ${c.kept} kept as they were (stored copy is as good or better)`
    + (c.rejected.length ? `, ${c.rejected.length} rejected (${c.rejected.slice(0, 3).join('; ')}${c.rejected.length > 3 ? '; …' : ''})` : ''));
  say([lines.length && `Imported.\n${lines.join('\n')}`, problems.length && `Problems: ${problems.join('; ')}`].filter(Boolean).join('\n'),
    problems.length || Object.values(counts).some((c) => c.rejected.length) ? 'warn' : 'ok');
  await load();
});

$('clearBtn').addEventListener('click', async () => {
  const s = $('clearStore').value;
  if (!s) return;
  const n = all[s]?.length ?? 0;
  if (!confirm(`Remove all ${n} kept ${LABEL[s]} orders from this browser? Files you exported or downloaded are not touched. A grab that is running for ${LABEL[s]} will stop saving. This cannot be undone.`)) return;
  const r = await chrome.runtime.sendMessage({ type: 'og-clear', store: s });
  say(r?.ok ? `Removed ${n} kept ${LABEL[s]} orders.` : `Could not clear: ${r?.error ?? 'no reply'}`, r?.ok ? 'ok' : 'error');
  await load();
});

$('channelFilter').addEventListener('change', renderAll);
$('steadyToo').addEventListener('change', () => renderPrices(filtered()));
$('period').addEventListener('change', renderAll);
$('search').addEventListener('input', () => renderOrders(filtered()));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some((k) => k.startsWith('orders.'))) load();
});

load();
