import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, UTIL, READERS, targetLine, targetOnline, targetStore, costcoReceipt } from './helpers.mjs';

// Dates from Target are instants (Z); the reader shows the machine's local day, so pin the zone here.
process.env.TZ = 'America/Chicago';

const { OG_UTIL: U, OG_PROVIDERS: P } = load(READERS);

test('cents: missing is null, not zero; rounding at the line', () => {
  assert.equal(U.centsOrNull(''), null);
  assert.equal(U.centsOrNull(undefined), null);
  assert.equal(U.centsOrNull('abc'), null);
  assert.equal(U.centsOrNull('$1,234.56'), 123456);
  assert.equal(U.centsOrNull(0.1 + 0.2), 30);
  assert.equal(U.lineCents('1.005', 1), 101);      // a sub-cent price rounds once, at the line
  assert.equal(U.lineCents(0.333, 3), 100);         // unit-then-multiply would give 99
  assert.equal(U.lineCents(null, 2), null);
  assert.equal(U.fromCents(-1234), '-$12.34');
});

test('dates: only real days', () => {
  assert.equal(U.isoDay('Feb 31, 2026'), '');
  assert.equal(U.isoDay('Sep 9, 2026'), '2026-09-09');
  assert.equal(U.fmtDate('2026-02-30'), '');
  assert.equal(U.fmtDate('2026-12-31T23:59:59Z'), 'Dec 31, 2026'); // store's day, no time-zone shift
});

test('reconcile reports balance and tender gaps separately, in cents', () => {
  const o = { orderTotal: '$10.00', tax: '$1.00', items: [{ price: '$9.00' }], paymentSplit: 'Ending in 1111: $9.50' };
  const r = U.reconcile(o);
  assert.equal(r.ok, false);
  assert.match(r.problems.join('|'), /payments add to \$9\.50 but the total is \$10\.00 \(off by \$0\.50\)/);
  assert.equal(U.reconcile({ ...o, items: [{ price: '$8.00' }], paymentSplit: '' }).problems[0], 'lines add to $9.00 but the total is $10.00 (off by $1.00)');
});

test('validateOrder keeps known fields only and rejects bad input', () => {
  const good = { store: 'target', orderNumber: '900000000001', orderDate: 'Nov 2, 2026', orderTotal: '$1.00', tax: '', items: [{ usItemId: '1', productName: 'x', productLink: 'https://evil.example/', quantity: 1, price: '$1.00' }], secret: 'drop me' };
  const v = U.validateOrder(good, 'target');
  assert.ok(v.order);
  assert.equal(v.order.secret, undefined);
  assert.equal(v.order.items[0].productLink, '');
  assert.match(U.validateOrder({ ...good, orderDate: 'Feb 30, 2026' }, 'target').error, /real date/);
  assert.match(U.validateOrder({ ...good, orderTotal: 'NaN' }, 'target').error, /not an amount/);
  assert.match(U.validateOrder({ ...good, items: 'x' }, 'target').error, /items/);
  assert.match(U.validateOrder({ ...good, store: 'costco' }, 'target').error, /wrong store/);
  assert.match(U.validateOrder({ ...good, orderNumber: '<script>' }, 'target').error, /order number/);
});

test('target online: balances, decodes names, maps card digits', () => {
  const o = P.target.normalize(targetOnline());
  assert.equal(o.channel, 'online');
  assert.equal(o.orderDate, 'Nov 2, 2026');
  assert.equal(o.items[1].price, '$11.00');
  assert.equal(o.items[0].productName, 'Thing 1 & more');
  assert.equal(o.paymentSplit, 'Ending in 1111: $22.08');
  assert.ok(U.reconciles(o));
});

test('target: free promo gift cards and cancelled lines are left out', () => {
  const d = targetOnline({
    lines: [targetLine(1, 10), targetLine(2, 5.5, 2), targetLine(10000001, 10, 1, { line_indicators: { free_gift: true } }),
      targetLine(5, 3, 1, { cancellation: { cancel_reason_code: 'X' } })],
  });
  const o = P.target.normalize(d);
  assert.deepEqual(o.items.map((i) => i.usItemId), ['1', '2']);
  assert.ok(U.reconciles(o));
});

test('target: shipping net of shipping promotions, other fees kept, discounts subtracted', () => {
  const o = P.target.normalize(targetOnline({
    summary: { grand_total: 18.58, total_taxes: 1.08, total_adjustments: 4, total_product_price: 21, total_shipping_charges: 5.99, total_shipping_adjustments: 5.99, total_regional_fees: 0.5 },
    payments: [{ payment_type: 'VISA', card_number: '1111', amount: 18.58 }],
  }));
  assert.equal(o.deliveryCharges, '');
  assert.equal(o.otherFees, '$0.50');
  assert.equal(o.discounts, '$4.00');
  assert.ok(U.reconciles(o), U.reconcile(o).problems.join());
});

test('target: missing total is an error (not a cancelled order); $0 is cancelled', () => {
  assert.throws(() => P.target.normalize(targetOnline({ summary: { total_taxes: 1 } })), /no order total/);
  assert.equal(P.target.normalize(targetOnline({ summary: { grand_total: 0, total_taxes: 0 }, lines: [targetLine(1, 10, 1, { cancellation: { cancel_reason_code: 'X' } })] })), null);
  assert.throws(() => P.target.normalize(targetOnline({ lines: [targetLine(1, null)] })), /no price/);
});

test('target: product-total note only when the order does not balance', () => {
  const balanced = P.target.normalize(targetOnline({ summary: { grand_total: 22.08, total_taxes: 1.08, total_adjustments: 0, total_product_price: 99 } }));
  assert.equal(balanced.check, undefined);
  const off = P.target.normalize(targetOnline({ summary: { grand_total: 30, total_taxes: 1.08, total_adjustments: 0, total_product_price: 99 } }));
  assert.match(off.check, /product total is \$99\.00/);
});

test('target in store: string prices, card digits, cash label', () => {
  const o = P.target.normalizeStore(targetStore());
  assert.equal(o.channel, 'store');
  assert.equal(o.paymentSplit, 'Ending in 2222: $10.80');
  assert.ok(U.reconciles(o));
  const cash = P.target.normalizeStore(targetStore({ payments: [{ payment_type: 'CASH', amount: 10.8 }] }));
  assert.equal(cash.paymentSplit, 'Cash: $10.80');
});

test('costco: full receipts only, warehouse channel, refunds flagged', () => {
  const full = P.costco.normalize(costcoReceipt());
  assert.equal(full.channel, 'warehouse');
  assert.equal(full.orderNumber, '1-2-3-2026-10-30');
  assert.ok(U.reconciles(full));
  assert.equal(P.costco.status(costcoReceipt({ transactionDate: null })).kind, 'partial');
  assert.equal(P.costco.status(costcoReceipt({ itemArray: [{ itemNumber: 1, amount: null }] })).kind, 'partial');
  assert.equal(P.costco.status(costcoReceipt({ warehouseNumber: null })).kind, 'invalid');
  assert.equal(P.costco.normalize(costcoReceipt({ itemArray: [{ itemNumber: 1 }] })), null);
  assert.equal(P.costco.normalize(costcoReceipt({ total: -33, taxes: -3, itemArray: [{ itemNumber: 11, amount: -30, unit: -1 }], tenderArray: [] })).refund, true);
});

test('every normalized order passes the shared validator', () => {
  for (const o of [P.target.normalize(targetOnline()), P.target.normalizeStore(targetStore())]) assert.ok(U.validateOrder(o, 'target').order);
  assert.ok(U.validateOrder(P.costco.normalize(costcoReceipt()), 'costco').order);
});

test('util loads alone (dashboard and worker use it without readers)', () => {
  assert.ok(load(UTIL).OG_UTIL.reconcile);
});

test('target: gift-card payments are labelled as gift cards, not cards', () => {
  const o = P.target.normalize(targetOnline({ payments: [
    { payment_type: 'VISA', card_number: '1111', amount: 12.08 },
    { payment_type: 'GIFT_CARD', card_number: '************5555', amount: 10 },
  ] }));
  assert.equal(o.paymentSplit, 'Ending in 1111: $12.08; GiftCard *5555: $10.00');
  assert.ok(U.reconciles(o));
});

// ---------- C5: isCancelled ----------
const cancelled = { cancellation: { cancel_reason_code: 'CANCEL_SUBSTITUTION_FAILURE' } };
test('isCancelled: id, channel and every line must say cancelled', () => {
  const zero = { grand_total: 0, total_taxes: 0 };
  const allCancelled = targetOnline({ summary: zero, lines: [targetLine(1, 10, 1, cancelled), targetLine(2, 5, 1, cancelled)] });
  assert.equal(P.target.isCancelled(allCancelled, '900000000001', 'online'), true);
  assert.equal(P.target.isCancelled(allCancelled, '900000000002', 'online'), false);   // other id
  assert.equal(P.target.isCancelled(allCancelled, '900000000001', 'store'), false);    // wrong channel (no store_receipt_id)
  const storeSame = { ...targetStore({ id: '900000000001', summary: zero, lines: [targetLine(3, '4.00', 1, cancelled)] }) };
  assert.equal(P.target.isCancelled(storeSame, '900000000001', 'online'), false);      // a store receipt is not the online order
  assert.equal(P.target.isCancelled(storeSame, '900000000001', 'store'), true);
  // $0 with a real, uncancelled line (promotional membership): a receipt, not a cancellation
  const promo = targetOnline({ summary: zero, lines: [targetLine(7, 0), targetLine(1, 10, 1, cancelled)] });
  assert.equal(P.target.isCancelled(promo, '900000000001', 'online'), false);
  // a $0 total alone, or a nonzero total with all lines cancelled, is decided by the lines only
  assert.equal(P.target.isCancelled(targetOnline({ summary: zero, lines: [targetLine(7, 0)] }), '900000000001', 'online'), false);
  assert.equal(P.target.isCancelled(targetOnline({ summary: zero, lines: [] }), '900000000001', 'online'), false);
  assert.equal(P.target.isCancelled(null, '1', 'online'), false);
});

// ---------- F4: UTC dates ----------
test('target dates: a Z timestamp becomes the local calendar day', () => {
  const at = (tz, iso) => { process.env.TZ = tz; try { return P.target.normalize(targetOnline({ date: iso })).orderDate; } finally { process.env.TZ = 'America/Chicago'; } };
  assert.equal(at('America/Chicago', '2025-03-06T02:00:00.000Z'), 'Mar 5, 2025');
  assert.equal(at('America/New_York', '2025-03-06T02:00:00.000Z'), 'Mar 5, 2025');
  assert.equal(at('Asia/Tokyo', '2025-03-06T02:00:00.000Z'), 'Mar 6, 2025');
  assert.equal(at('UTC', '2025-03-06T02:00:00.000Z'), 'Mar 6, 2025');
  assert.equal(P.target.normalizeStore(targetStore({ date: '2025-03-06T02:00:00.000Z' })).orderDate, 'Mar 5, 2025');
  assert.equal(at('America/Chicago', '2025-03-06'), 'Mar 6, 2025');                    // a plain date is kept as written
  assert.equal(at('America/Chicago', '2026-02-30T12:00:00Z'), '');                     // not a real day
  assert.equal(U.fmtDate('2025-03-06T02:00:00.000Z'), 'Mar 6, 2025');                  // fmtDate itself is unchanged
});

// ---------- F5: synthetic tips ----------
const tipSummary = { grand_total: 27.25, total_taxes: 2.25, total_adjustments: 5, total_product_price: 30, total_shipping_charges: 0 };
const tipLines = [targetLine(101, 4, 2), targetLine(102, 15), targetLine(103, 7), targetLine(104, 2, 1, cancelled)];
const tipOrder = (payments, tip = { tip_order_number: '900000000000889', tip_amount: 4.50 }) =>
  ({ ...targetOnline({ id: '900000000000888', date: '2025-03-06T02:00:00.000Z', lines: tipLines, summary: tipSummary, payments }), tip_order: tip });
test('target tip charged separately: its own record, order unchanged', () => {
  const d = tipOrder([{ payment_type: 'VISA', card_number: '1111', amount: 27.25 }]);
  const [o, t, ...rest] = P.target.normalizeAll(d);
  assert.equal(rest.length, 0);
  assert.equal(o.orderTotal, '$27.25');
  assert.equal(o.tip, '');
  assert.ok(U.reconciles(o), U.reconcile(o).problems.join());
  assert.equal(t.orderNumber, '900000000000889');
  assert.equal(t.orderDate, 'Mar 5, 2025');
  assert.equal(t.tip, '$4.50');
  assert.equal(t.orderTotal, '$4.50');
  assert.equal(t.items.length, 0);
  assert.equal(t.paymentSplit, 'Ending in 1111: $4.50'); // parent paid by one card
  assert.ok(U.reconciles(t), U.reconcile(t).problems.join());
  assert.ok(U.validateOrder(t, 'target').order);   // the validator accepts a tip-only record
  assert.equal(P.target.normalize(d).tip, '');     // normalize() itself still returns only the order
});
test('target tip in the same charge: tip field, total includes it', () => {
  const d = tipOrder([{ payment_type: 'VISA', card_number: '1111', amount: 31.75 }]);
  const all = P.target.normalizeAll(d);
  assert.equal(all.length, 1);
  assert.equal(all[0].tip, '$4.50');
  assert.equal(all[0].orderTotal, '$31.75');
  assert.ok(U.reconciles(all[0]), U.reconcile(all[0]).problems.join());
});
test('target tip that matches no payment is flagged, not guessed; no tip changes nothing', () => {
  const o = P.target.normalizeAll(tipOrder([{ payment_type: 'VISA', card_number: '1111', amount: 39 }]));
  assert.equal(o.length, 1);
  assert.equal(o[0].tip, '');
  assert.match(o[0].check, /tip \$4\.50 does not match the payments/);
  assert.equal(U.reconciles(o[0]), false);
  assert.equal(P.target.normalizeAll(targetOnline()).length, 1);
  assert.equal(P.target.normalizeAll(tipOrder([{ payment_type: 'VISA', card_number: '1111', amount: 27.25 }], { tip_order_number: '900000000000889', tip_amount: 0 })).length, 1);
});

// ---------- F12: missing amounts are errors, not $0.00 ----------
test('target: a payment with no amount is an error; a real $0 payment is not', () => {
  assert.throws(() => P.target.normalize(targetOnline({ payments: [{ payment_type: 'VISA', card_number: '1111' }] })), /Target sent no payment amount/);
  assert.throws(() => P.target.normalizeStore(targetStore({ payments: [{ payment_type: 'CASH', amount: '' }] })), /no payment amount/);
  const o = P.target.normalize(targetOnline({ payments: [{ payment_type: 'VISA', card_number: '1111', amount: 22.08 }, { payment_type: 'GIFT_CARD', card_number: '5555', amount: 0 }] }));
  assert.match(o.paymentSplit, /GiftCard \*5555: \$0\.00/);
});
test('costco: missing tax or tender amount is not $0.00', () => {
  assert.equal(P.costco.status(costcoReceipt({ taxes: undefined })).kind, 'partial');
  assert.equal(P.costco.normalize(costcoReceipt({ taxes: null })), null);
  assert.equal(P.costco.status(costcoReceipt({ tenderArray: [{ tenderDescription: 'VISA', displayAccountNumber: '3333' }] })).kind, 'partial');
  assert.equal(P.costco.normalize(costcoReceipt({ tenderArray: [{ tenderDescription: 'VISA', amountTender: undefined }] })), null); // reported as partial, never saved with $0
  const zero = P.costco.normalize(costcoReceipt({ total: 30, taxes: 0, tenderArray: [{ tenderDescription: 'VISA', displayAccountNumber: '3333', amountTender: 30 }] }));
  assert.equal(zero.tax, '$0.00');   // a real zero stays zero
  assert.ok(U.reconciles(zero), U.reconcile(zero).problems.join());
});

test('$0 order: kept when it has a real line, null/[] when every line is cancelled', () => {
  const zero = { grand_total: 0, total_taxes: 0, total_product_price: 0 };
  const member = targetOnline({ summary: zero, lines: [targetLine(7, 0)], payments: [] });
  const o = P.target.normalize(member);
  assert.equal(o.orderTotal, '$0.00');
  assert.equal(o.items.length, 1);
  assert.ok(U.reconciles(o), U.reconcile(o).problems.join());
  assert.equal(P.target.normalizeAll(member).length, 1);
  assert.equal(P.target.normalizeStore(targetStore({ summary: zero, lines: [targetLine(7, '0.00')], payments: [] })).items.length, 1);
  const gone = targetOnline({ summary: zero, lines: [targetLine(1, 10, 1, cancelled)] });
  assert.equal(P.target.normalize(gone), null);
  assert.equal(P.target.normalizeAll(gone).length, 0);
  assert.equal(P.target.isCancelled(gone, '900000000001', 'online'), true);
  assert.equal(P.target.isCancelled(member, '900000000001', 'online'), false);
});

// ---------- round 2 ----------
test('R1: separate tip record names its parent and the parent card when there is exactly one card', () => {
  const one = P.target.normalizeAll(tipOrder([{ payment_type: 'VISA', card_number: '************1111', amount: 27.25 }]));
  assert.equal(one[1].parentOrderNumber, '900000000000888');
  assert.equal(one[1].orderNumber, '900000000000889');
  assert.equal(one[1].paymentSplit, 'Ending in 1111: $4.50');
  assert.ok(U.reconciles(one[1]), U.reconcile(one[1]).problems.join());
  const v = U.validateOrder(one[1], 'target').order;
  assert.equal(v.parentOrderNumber, '900000000000888');
  assert.equal(v.paymentSplit, 'Ending in 1111: $4.50');
  // two payments, or a gift card: card unknown
  const two = P.target.normalizeAll(tipOrder([{ payment_type: 'VISA', card_number: '1111', amount: 17.25 }, { payment_type: 'VISA', card_number: '4444', amount: 10 }]));
  assert.equal(two[1].paymentSplit, '');
  assert.equal(two[1].parentOrderNumber, '900000000000888');
  const gift = P.target.normalizeAll(tipOrder([{ payment_type: 'GIFT_CARD', card_number: '5555', amount: 27.25 }]));
  assert.equal(gift[1].paymentSplit, '');
  assert.equal(P.target.normalize(targetOnline()).parentOrderNumber, undefined);
});
test('R10a: classify tells cancelled, free, order and unreadable apart', () => {
  const zero = { grand_total: 0, total_taxes: 0, total_product_price: 0 };
  const free = targetOnline({ summary: zero, lines: [targetLine(10000001, 10, 1, { line_indicators: { free_gift: true } })], payments: [] });
  assert.equal(P.target.classify(free, '900000000001', 'online'), 'free');
  assert.equal(P.target.normalizeAll(free).length, 0);
  assert.equal(P.target.classify(targetOnline({ summary: zero, lines: [targetLine(1, 10, 1, cancelled)] }), '900000000001', 'online'), 'cancelled');
  assert.equal(P.target.classify(targetOnline({ summary: zero, lines: [targetLine(7, 0)], payments: [] }), '900000000001', 'online'), 'order');
  assert.equal(P.target.classify(targetOnline(), '900000000001', 'online'), 'order');
  assert.equal(P.target.classify(free, '900000000009', 'online'), 'unreadable');
  assert.equal(P.target.classify(free, '900000000001', 'store'), 'unreadable');
  assert.equal(P.target.classify({}, '1', 'online'), 'unreadable');
});
test('R10b: a tip on an order with no payments is flagged, not dropped', () => {
  const o = P.target.normalizeAll(tipOrder([]));
  assert.equal(o.length, 1);
  assert.equal(o[0].tip, '');
  assert.match(o[0].check, /tip \$4\.50 does not match the payments/);
  assert.equal(U.reconciles(o[0]), false);
});
test('R10c: a blank quantity is rejected, not read as 0', () => {
  const base = { store: 'target', orderNumber: '900000000001', orderDate: 'Nov 2, 2026', orderTotal: '$1.00', items: [{ usItemId: '1', productName: 'x', price: '$1.00' }] };
  for (const q of [undefined, null, '', '  ']) {
    assert.match(U.validateOrder({ ...base, items: [{ ...base.items[0], quantity: q }] }, 'target').error, /quantity/);
  }
  assert.ok(U.validateOrder({ ...base, items: [{ ...base.items[0], quantity: 0 }] }, 'target').order);   // a real 0 is kept
  assert.ok(U.validateOrder({ ...base, items: [{ ...base.items[0], quantity: '2' }] }, 'target').order);
  assert.throws(() => P.target.normalize(targetOnline({ lines: [targetLine(1, 10, null)] })), /no quantity/);
  assert.equal(P.costco.normalize(costcoReceipt({ itemArray: [{ itemNumber: 11, amount: 33 }] })).items[0].quantity, 1); // Costco sets 1 itself
});
