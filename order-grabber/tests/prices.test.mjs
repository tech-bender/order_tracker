import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers.mjs';

const { OG_PRICES: P } = load(['providers/util.js', 'lib/pricestats.js']);
// A valid, reconciling order (total = sum of lines) unless `extra` overrides it.
const o = (n, date, items, extra = {}) => {
  const cents = items.reduce((a, i) => a + Math.round(parseFloat(String(i.price).replace(/[$,]/g, '')) * 100), 0);
  const total = `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toFixed(2)}`;
  return { store: 'target', orderNumber: `ORD${n}00`, orderDate: date, items, orderTotal: total, ...extra };
};
const it = (id, price, quantity = 1) => ({ usItemId: id, productName: `Item ${id}`, price, quantity });

test('unit price per order; several lines of one item in an order combine; returns and savings ignored', () => {
  const idx = P.buildItemIndex([
    o('1', 'Jan 5, 2025', [it('A', '$4.00', 2), it('A', '$2.00', 1), it('B', '-$3.00', 1)]),
    o('2', 'Mar 5, 2025', [it('A', '$2.50', 1), it('C', '$0.00', 1)]),
  ]);
  const a = idx.find((e) => e.itemId === 'A');
  assert.equal(JSON.stringify(a.purchases.map((p) => [p.date, p.unit, p.qty])), JSON.stringify([['2025-01-05', 200, 3], ['2025-03-05', 250, 1]]));
  assert.equal(idx.some((e) => e.itemId === 'B' || e.itemId === 'C'), false);
});

test('price history: only items bought twice or more; changed ones first, biggest move first', () => {
  const h = P.priceHistory(P.buildItemIndex([
    o('1', 'Jan 5, 2025', [it('A', '$2.00'), it('B', '$10.00'), it('S', '$1.00'), it('X', '$9.00')]),
    o('2', 'Feb 5, 2025', [it('A', '$3.00'), it('B', '$10.50'), it('S', '$1.00')]),
  ]));
  assert.equal(JSON.stringify(h.map((e) => [e.itemId, e.changed, Math.round(e.changePct)])), JSON.stringify([['A', true, 50], ['B', true, 5], ['S', false, 0]]));
  assert.equal(h[0].low, 200); assert.equal(h[0].high, 300);
});

test('personal inflation: last 12 months vs the 12 before, weighted by earlier quantities; needs 3 items', () => {
  const now = new Date(2026, 11, 13);
  const before = 'Jun 1, 2025'; const recent = 'Jun 1, 2026';
  const orders = [
    o('1', before, [it('A', '$2.00', 2), it('B', '$10.00', 1), it('C', '$5.00', 1)]),
    o('2', recent, [it('A', '$3.00', 1), it('B', '$10.00', 1), it('C', '$4.00', 1)]),
  ];
  const r = P.personalInflation(P.buildItemIndex(orders), now);
  // A is $2.00 for 2 = $1.00 each earlier, $3.00 each recently.
  // earlier basket: 2*1 + 10 + 5 = 17; at recent prices: 2*3 + 10 + 4 = 20 => +17.65%
  assert.equal(r.itemCount, 3);
  assert.equal(r.ratePct.toFixed(2), '17.65');
  assert.equal(r.risers[0].name, 'Item A');
  assert.equal(r.fallers[0].name, 'Item C');
  assert.equal(P.personalInflation(P.buildItemIndex(orders.map((x) => ({ ...x, items: x.items.slice(0, 2) }))), now).ratePct, null);
});

test('orders flagged as returns, invalid, or not adding up are left out of price history', () => {
  const stats = {};
  const idx = P.buildItemIndex([
    o('1', 'Jan 5, 2025', [it('A', '$2.00')]),
    o('2', 'Feb 5, 2025', [it('A', '$9.00')], { refund: true }),
    o('3', 'Mar 5, 2025', [it('A', '$8.00')], { orderTotal: '$7.00' }),   // lines do not add up
    o('4', 'Apr 5, 2025', [it('A', '$7.00')], { orderDate: 'not a date' }), // fails validation
    o('5', 'May 5, 2025', [it('A', '$3.00')]),
  ], stats);
  assert.equal(stats.skipped, 3);
  const a = idx.find((e) => e.itemId === 'A');
  assert.equal(JSON.stringify(a.purchases.map((p) => p.unit)), JSON.stringify([200, 300]));
});

test('month subtraction is clamped: Feb 29 minus 12 months is Feb 28, not Mar 1', () => {
  assert.equal(P.monthsBack(new Date(2028, 1, 29), 12), '2027-02-28');
  assert.equal(P.monthsBack(new Date(2028, 1, 29), 24), '2026-02-28');
  assert.equal(P.monthsBack(new Date(2026, 2, 31), 1), '2026-02-28');
  assert.equal(P.monthsBack(new Date(2026, 11, 13), 12), '2025-12-13');
});

test('personal inflation reports date coverage, item count, and that promotions are excluded', () => {
  const now = new Date(2026, 11, 13);
  const r = P.personalInflation(P.buildItemIndex([
    o('1', 'Jun 1, 2025', [it('A', '$2.00'), it('B', '$10.00'), it('C', '$5.00')]),
    o('2', 'Aug 9, 2026', [it('A', '$3.00'), it('B', '$10.00'), it('C', '$4.00')]),
  ]), now);
  assert.equal(r.itemCount, 3);
  assert.equal(r.firstDate, '2025-06-01');
  assert.equal(r.lastDate, '2026-08-09');
  assert.equal(r.promotionsIncluded, false);
});
