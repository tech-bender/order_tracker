// Amazon reader tests. Amazon pages are HTML, so the parser needs a real DOMParser: these run in
// headless Chromium (skipped when it is not installed). Pages are synthetic copies of the markup
// seen in real saved samples (Dec 2026); no personal data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXT } from './helpers.mjs';

let chromium = null;
for (const c of ['chromium', 'chromium-browser', 'google-chrome']) {
  try { execFileSync('which', [c], { stdio: 'ignore' }); chromium = c; break; } catch { /* next */ }
}

// ---------- synthetic pages ----------
const row = (label, value, bold = false) => `<li><span class="a-list-item"><div class="a-row od-line-item-row">
  <div class="a-column a-span7 od-line-item-row-label"><span class="a-size-base${bold ? ' a-text-bold' : ''}"><span>${label}</span></span></div>
  <div class="a-column a-span5 od-line-item-row-content a-span-last"><span class="a-size-base a-color-base"> ${value} </span></div></div></span></li>`;
const item = ({ asin, name, unit, qty = '' }) => `<div data-component="purchasedItems">
  <div data-component="purchasedItemsLeftGrid"><div data-component="itemImage"></div></div>
  <div data-component="purchasedItemsRightGrid"><div class="a-fixed-left-grid-col a-col-right">
    <div data-component="itemTitle"><div class="a-row"><a class="a-link-normal" href="/dp/${asin}?ref_=ppx_hzod_title_dt_b_fed_asin_title_0_0">${name}</a></div></div>
    <div data-component="orderedMerchant"><span>Sold by: <a href="/gp/aag/main?seller=X">Seller</a></span></div>
    <div data-component="quantity"><span class="a-size-small">${qty}</span></div>
    <div data-component="unitPrice"><span class="a-price a-text-price"><span class="a-offscreen">${unit}</span><span aria-hidden="true">${unit}</span></span></div>
  </div></div></div>`;
const details = ({ id = '111-1111111-1111111', date = 'January 10, 2025', items, summary }) => `<html><body>
  <div data-component="orderDate"><span>${date} <i class="a-icon"></i></span></div>
  <div data-component="orderId"><span>${id}</span></div>
  <div data-component="shippingAddress"><span>Test Person, 1 Test St</span></div>
  <div data-component="chargeSummary"><ul>${summary.map((s) => row(...s)).join('')}</ul></div>
  <div data-component="orderCard"><div data-component="shipments">${items.map(item).join('')}</div></div></body></html>`;
const card = (id, date, total) => `<div class="order-card js-order-card" data-csa-c-slot-id="amzn1.yourorders.order-card.${id}">
  <ul class="order-header__header-list">
   <li class="order-header__header-list-item"><div class="a-row a-size-mini"><span class="a-color-secondary a-text-caps">Order placed</span></div><div class="a-row"><span class="a-size-base aok-break-word">${date}</span></div></li>
   <li class="order-header__header-list-item"><div class="a-row a-size-mini"><span class="a-color-secondary a-text-caps">Total</span></div><div class="a-row"><span class="a-size-base aok-break-word">${total}</span></div></li>
   <li class="order-header__header-list-item"><div class="yohtmlc-recipient"><span class="a-text-caps">Ship to</span><a class="aok-break-word">Test Person</a></div></li>
   <li class="order-header__header-list-item"><div class="yohtmlc-order-id"><span class="a-text-caps">Order #</span> <span class="a-color-secondary" dir="ltr">${id}</span></div></li>
  </ul></div>`;
const list = (cards, next) => `<html><body><select name="timeFilter"><option value="year-2026">2026</option><option value="year-2024">2024</option></select>
  ${cards.join('')}<ul class="a-pagination"><li class="a-normal"><a href="#">1</a></li>
  <li class="a-last${next ? '' : ' a-disabled'}">${next ? '<a href="/your-orders/orders?page=1">Next</a>' : 'Next'}</li></ul></body></html>`;

// Run each case's parser in Chromium; returns [{ ok, value } | { error }] in case order.
const run = (cases) => {
  const js = ['providers/util.js', 'providers/amazon.js'].map((f) => fs.readFileSync(path.join(EXT, f), 'utf8')).join('\n');
  const esc = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  const page = `<!doctype html><meta charset="utf-8"><pre id="out"></pre><script>${js}</script><script>
    const CASES = ${esc(cases)}; const A = OG_PROVIDERS.amazon; const P = new DOMParser();
    const out = CASES.map(([fn, html, arg]) => { try { const v = A[fn](P.parseFromString(html, 'text/html'), arg);
      return { ok: true, value: v, reconcile: fn === 'parseDetails' ? OG_UTIL.reconcile(v) : null, valid: fn === 'parseDetails' ? !OG_UTIL.validateOrder(v, 'amazon').error : null };
    } catch (e) { return { error: e.message }; } });
    document.getElementById('out').textContent = JSON.stringify(out);</script>`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-amz-'));
  const file = path.join(dir, 'page.html');
  fs.writeFileSync(file, page);
  const dom = execFileSync(chromium, ['--headless=new', '--disable-gpu', '--no-sandbox', '--virtual-time-budget=3000', '--dump-dom', `file://${file}`],
    { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });
  fs.rmSync(dir, { recursive: true, force: true });
  const m = dom.match(/<pre id="out">([\s\S]*?)<\/pre>/);
  const txt = m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  return JSON.parse(txt);
};

test('amazon reader (headless Chromium)', { skip: !chromium && 'chromium not installed' }, async (t) => {
  const plain = details({
    items: [{ asin: 'B0AAAAAAA1', name: 'Thing one', unit: '$20.00' }, { asin: 'B0AAAAAAA2', name: 'Thing two', unit: '$10.00' }],
    summary: [['Item(s) Subtotal: ', '$30.00'], ['Shipping &amp; Handling:', '$0.00'], ['Total before tax:', '$30.00'], ['Estimated tax to be collected:', '$3.00'], ['Grand Total:', '$33.00', true]],
  });
  const promo = details({
    id: '222-2222222-2222222', date: 'March 3, 2025',
    items: [{ asin: 'B0BBBBBBB1', name: 'Two-pack', unit: '$10.00', qty: '2' }],
    summary: [['Item(s) Subtotal:', '$20.00'], ['Shipping &amp; Handling:', '$5.99'], ['Free Shipping:', '-$5.99'], ['Your Coupon Savings:', '-$2.00'],
      ['Total before tax:', '$18.00'], ['Estimated tax to be collected:', '$1.80'], ['Gift Card Amount:', '-$5.00'], ['Grand Total:', '$14.80', true]],
  });
  const odd = details({
    id: '333-3333333-3333333',
    items: [{ asin: 'B0CCCCCCC1', name: 'Thing', unit: '$10.00' }],
    summary: [['Item(s) Subtotal:', '$10.00'], ['Mystery Fee:', '$1.00'], ['Grand Total:', '$11.00', true]],
  });
  const noTotal = details({ id: '444-4444444-4444444', items: [{ asin: 'B0DDDDDDD1', name: 'X', unit: '$1.00' }], summary: [['Item(s) Subtotal:', '$1.00']] });
  const noPrice = details({ id: '555-5555555-5555555', items: [{ asin: 'B0EEEEEEE1', name: 'X', unit: '' }], summary: [['Grand Total:', '$1.00']] });
  const listPage = list([card('111-1111111-1111111', 'January 10, 2025', '$33.00'), card('D01-1111111-1111111', 'January 9, 2025', '$5.00')], true);
  const lastPage = list([card('222-2222222-2222222', 'March 3, 2025', '$14.80')], false);

  const [a, b, c, d, e, f, g, h, i] = run([
    ['parseDetails', plain, '111-1111111-1111111'],
    ['parseDetails', promo, '222-2222222-2222222'],
    ['parseDetails', odd, '333-3333333-3333333'],
    ['parseDetails', noTotal, '444-4444444-4444444'],
    ['parseDetails', noPrice, '555-5555555-5555555'],
    ['parseDetails', plain, '999-9999999-9999999'],
    ['parseList', listPage],
    ['parseList', lastPage],
    ['parseDetails', '<html><body><p>Digital order</p></body></html>', 'D01-1111111-1111111'],
  ]);

  await t.test('a plain order: items, tax, total, adds up, valid, no address', () => {
    assert.ok(a.ok, a.error);
    const o = a.value;
    assert.equal(o.orderDate, 'Jan 10, 2025');
    assert.equal(o.orderTotal, '$33.00');
    assert.equal(o.tax, '$3.00');
    assert.deepEqual(o.items.map((x) => [x.usItemId, x.quantity, x.price]), [['B0AAAAAAA1', 1, '$20.00'], ['B0AAAAAAA2', 1, '$10.00']]);
    assert.equal(o.items[0].productLink, 'https://www.amazon.com/dp/B0AAAAAAA1');
    assert.ok(a.reconcile.ok, a.reconcile.problems.join());
    assert.ok(a.valid);
    assert.ok(!JSON.stringify(o).includes('Test Person'));
  });
  await t.test('quantity, free shipping, coupon and gift card: nets out and adds up', () => {
    assert.ok(b.ok, b.error);
    const o = b.value;
    assert.equal(o.items[0].price, '$20.00');
    assert.equal(o.deliveryCharges, '$0.00');
    assert.equal(o.discounts, '$7.00');
    assert.equal(o.orderTotal, '$14.80');
    assert.ok(b.reconcile.ok, b.reconcile.problems.join());
    assert.equal(o.check, undefined);
  });
  await t.test('an unknown Order Summary line is counted and flagged for review', () => {
    assert.ok(c.ok, c.error);
    assert.equal(c.value.otherFees, '$1.00');
    assert.match(c.value.check, /not recognised: mystery fee/);
  });
  await t.test('missing grand total or price, wrong order, unreadable page: failures with a reason', () => {
    assert.match(d.error, /no Grand Total/);
    assert.match(e.error, /has no price/);
    assert.match(f.error, /different order/);
    assert.match(i.error, /not an order details page/);
  });
  await t.test('list page: ids, dates, totals, next page; recipient never read', () => {
    assert.ok(g.ok, g.error);
    assert.deepEqual(g.value.orders, [{ id: '111-1111111-1111111', date: 'Jan 10, 2025', total: 3300 }, { id: 'D01-1111111-1111111', date: 'Jan 9, 2025', total: 500 }]);
    assert.equal(g.value.hasNext, true);
    assert.equal(h.value.hasNext, false);
  });
});
