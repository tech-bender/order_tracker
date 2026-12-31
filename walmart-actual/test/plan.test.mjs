// Matching rules and staged apply, with made-up orders and transactions (no budget access).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePlanner, ownership, ownershipFromLog, parseCharges, chargePieceDates, orderDates } from '../lib/plan.mjs';
import { renderDryRun, toCsv } from '../lib/render.mjs';
import WALMART from '../stores/walmart.mjs';
import TARGET from '../stores/target.mjs';
import { planSplitExisting, planCreate, send, checkUnsplit, verifySplit, pendingOutcome } from '../lib/splits.mjs';

const STORE = { id: 'target', label: 'Target', payeeName: 'Target', itemKey: 'usItemId', fees: [['Shipping', 'deliveryCharges']], credits: [],
  tenders: [{ re: /gift ?card/i, kind: 'credit', note: 'Target gift card', category: 'discounts', review: true }] };
const CAT = { tax: 'Sales Taxes', tip: 'Tip', fees: 'Delivery Fees', discounts: 'discounts' };
const planner = makePlanner({ store: STORE, cat: CAT, cardAccounts: { 1111: 'Card A', 2222: 'Card B' } });
const accounts = [{ id: 'A', name: 'Card A' }, { id: 'B', name: 'Card B' }, { id: 'C', name: 'Checking' }];
const catByName = Object.fromEntries(['Sales Taxes', 'Tip', 'Delivery Fees', 'discounts', 'Food'].map((n) => [n, { id: `cat-${n}` }]));
const itemMap = { 1: { note: 'Snack', category: 'Food' } };
const order = (n, { total = '$10.80', pay = `Ending in 1111: ${total}`, date = 'Nov 2, 2026', items } = {}) => ({
  store: 'target', orderNumber: n, orderDate: date, orderTotal: total, tax: '$0.80',
  paymentSplit: pay, items: items ?? [{ usItemId: '1', productName: 'Snack', quantity: 1, price: `$${(Number(total.slice(1)) - 0.8).toFixed(2)}` }],
});
let tid = 0;
const txn = (amount, date = '2026-11-03', account = 'A', extra = {}) => ({ id: `t${++tid}`, account, date, amount, payee: 'p', ...extra });
const plan = (orders, existing, log = []) => planner.planOrders({ orders, itemMap, existing, accounts, catByName, log, storePayee: { id: 'p' } });
const byNum = (r, n) => r.plans.find((p) => p.order.orderNumber === n);

test('a unique charge in the card\'s account is matched', () => {
  const r = plan([order('1')], [txn(-1080)]);
  assert.equal(byNum(r, '1').status, 'split-existing');
});

test('the card\'s mapped account is required: same amount in another account is ignored', () => {
  const r = plan([order('1')], [txn(-1080, '2026-11-03', 'B')]);
  assert.equal(byNum(r, '1').matches.length, 0);
});

test('two equally likely charges => blocked, not a guess', () => {
  const r = plan([order('1')], [txn(-1080, '2026-11-03'), txn(-1080, '2026-11-01')]);
  assert.equal(byNum(r, '1').status, 'blocked');
  assert.match(byNum(r, '1').problems.join(), /equally likely/);
});

test('two orders competing for one charge => both blocked', () => {
  const r = plan([order('1'), order('2', { date: 'Nov 3, 2026' })], [txn(-1080, '2026-11-03')]);
  assert.equal(byNum(r, '1').status, 'blocked');
  assert.equal(byNum(r, '2').status, 'blocked');
  assert.match(byNum(r, '1').problems.join(), /also matches order\(s\) 2/);
});

test('no card digits: exactly one exact-cent charge in the narrow window, else blocked', () => {
  const r1 = plan([order('S1', { pay: '' })], [txn(-1080, '2026-11-04', 'C')]);
  assert.equal(byNum(r1, 'S1').status, 'split-existing');
  const r2 = plan([order('S1', { pay: '' })], [txn(-1080, '2026-11-02', 'C'), txn(-1080, '2026-11-04', 'A')]);
  assert.match(byNum(r2, 'S1').problems.join(), /no card digits and 2 charges/);
  const r3 = plan([order('S1', { pay: '' })], [txn(-1080, '2026-11-08', 'C')]); // 6 days later: outside 0..3
  assert.equal(byNum(r3, 'S1').matches.length, 0);
});

test('no card digits: never matched to a combination of charges', () => {
  const r = plan([order('S1', { pay: '' })], [txn(-500, '2026-11-02', 'C'), txn(-580, '2026-11-02', 'C')]);
  assert.equal(byNum(r, 'S1').matches.length, 0);
});

test('combinations: one account only, exactly one combination, not shared with another order', () => {
  const r1 = plan([order('1')], [txn(-500), txn(-580)]);
  assert.equal(byNum(r1, '1').matches.length, 2);
  const r2 = plan([order('1', { pay: 'Visa: $10.80' })], [txn(-500, '2026-11-03', 'A'), txn(-580, '2026-11-03', 'B')]); // card w/o digits => no combos
  assert.equal(byNum(r2, '1').matches.length, 0);
  const r3 = plan([order('1'), order('2')], [txn(-500), txn(-580)]);
  assert.match(byNum(r3, '1').problems.join(), /also fit another order/);
});

test('a charge this script split for another order is never offered again', () => {
  const t = txn(-1080, '2026-11-03', 'A', { is_parent: true });
  const log = [{ run: 'r', store: 'target', order: 'OTHER', action: 'split', parentId: t.id, stage: 'done' }];
  const r = plan([order('1')], [t], log);
  assert.equal(byNum(r, '1').matches.length, 0);
  const mine = plan([order('1')], [t], [{ ...log[0], order: '1' }]);
  assert.equal(byNum(mine, '1').status, 'already-split');
  assert.equal(byNum(mine, '1').note, undefined);
  const hand = plan([order('1')], [t]);
  assert.equal(byNum(hand, '1').note, 'split earlier, not by this script');
});

test('ownership ignores undone and unfinished changes', () => {
  const own = ownership([
    { parentId: 'a', order: '1', stage: 'pending' },
    { parentId: 'b', order: '2', stage: 'done', store: 'costco' },
    { parentId: 'c', order: '3' }, { parentId: 'c', order: '3', undone: 'x' },
    { parentId: 'd', order: '4' },
  ]);
  assert.deepEqual([...own.keys()], ['b', 'd']);
  assert.equal(own.get('d').store, 'walmart'); // entries from before stores existed
});

test('resume: parts already split for this order are skipped', () => {
  const a = txn(-500, '2026-11-03', 'A', { is_parent: true });
  const b = txn(-580);
  const r = plan([order('1')], [a, b], [{ run: 'r', store: 'target', order: '1', action: 'split', parentId: a.id, stage: 'done' }]);
  const p = byNum(r, '1');
  assert.equal(p.status, 'split-existing');
  assert.deepEqual(p.parts.map((x) => [x.txn.amount, x.done]).sort(), [[-500, true], [-580, false]].sort());
});

test('cash, unknown payments, refunds, flagged and bad orders are blocked with reasons', () => {
  const r = plan([
    order('cash', { pay: 'Cash: $10.80' }),
    order('odd', { pay: 'Bitcoin: $10.80' }),
    { ...order('ref'), refund: true },
    { ...order('flag'), check: 'items add to $1.00 but …' },
    { ...order('bad'), orderDate: 'Feb 30, 2026' },
  ], []);
  assert.match(byNum(r, 'cash').problems.join(), /in cash/);
  assert.match(byNum(r, 'odd').problems.join(), /unrecognized payment/);
  assert.match(byNum(r, 'ref').problems.join(), /refund/);
  assert.match(byNum(r, 'flag').problems.join(), /export flags/);
  assert.match(byNum(r, 'bad').problems.join(), /not a real date/);
});

test('a gift card is a reviewed credit line; a missing payee only blocks creating', () => {
  const o = order('1', { total: '$10.80', pay: 'Ending in 1111: $5.80; GiftCard: $5.00' });
  const p = byNum(plan([o], [txn(-580)]), '1');
  assert.ok(p.splits.some((s) => s.kind === 'credit' && s.note === 'Target gift card' && s.amount === 500));
  assert.match(p.review.join(), /gift card/);
  const noPayee = planner.planOrders({ orders: [order('2')], itemMap, existing: [txn(-1080)], accounts, catByName, storePayee: null });
  assert.equal(noPayee.plans[0].status, 'split-existing');
  const create = planner.planOrders({ orders: [order('3')], itemMap, existing: [], accounts, catByName, storePayee: null });
  assert.match(create.plans[0].problems.join(), /payee "Target" is not in Actual/);
});

// ---------- staged apply, against a fake budget ----------
function fakeApi(rows) {
  return {
    rows,
    async getAccounts() { return [{ id: 'A' }]; },
    async getTransactions(account, from, to) { return rows.filter((r) => r.account === account && r.date >= from && r.date <= to); },
    internal: {
      async send(_name, { updated = [], added = [] }) {
        for (const u of updated) Object.assign(rows.find((r) => r.id === u.id), u);
        for (const a of added) {
          if (a.parent_id) { const p = rows.find((r) => r.id === a.parent_id); (p.subtransactions ??= []).push({ id: a.id, amount: a.amount, category: a.category }); }
          else rows.push({ ...a, subtransactions: [] });
        }
      },
    },
  };
}
const splits = [{ amount: -80, categoryId: 'tax', note: null }, { amount: -1000, categoryId: 'food', note: 'Snack' }];

test('split: checked before, written, verified line by line; pending outcome reads "done"', async () => {
  const t = { id: 'x1', account: 'A', date: '2026-11-03', amount: -1080, payee: 'p' };
  const api = fakeApi([{ ...t }]);
  await checkUnsplit(api, t);
  const { entry, payload } = planSplitExisting(t, 'p', splits);
  assert.equal(await pendingOutcome(api, entry), 'not-applied');
  await send(api, payload);
  await verifySplit(api, entry, -1080, splits);
  assert.equal(await pendingOutcome(api, entry), 'done');
  await assert.rejects(checkUnsplit(api, t), /split by someone else/);
});

test('verify catches a wrong line, and the pre-check catches a changed charge', async () => {
  const t = { id: 'x2', account: 'A', date: '2026-11-03', amount: -1080, payee: 'p' };
  const api = fakeApi([{ ...t }]);
  const { entry, payload } = planSplitExisting(t, 'p', splits);
  payload.added[1].category = 'wrong';
  await send(api, payload);
  await assert.rejects(verifySplit(api, entry, -1080, splits), /split 2 is -1000\/wrong/);
  const api2 = fakeApi([{ ...t, amount: -999 }]);
  await assert.rejects(checkUnsplit(api2, t), /changed amount/);
  await assert.rejects(checkUnsplit(fakeApi([]), t), /is gone/);
});

test('create: pending outcome is "not-applied" until written', async () => {
  const api = fakeApi([]);
  const { entry, payload } = planCreate({ accountId: 'A', date: '2026-11-03', amount: -1080 }, 'p', splits);
  assert.equal(await pendingOutcome(api, entry), 'not-applied');
  await send(api, payload);
  await verifySplit(api, entry, -1080, splits);
  assert.equal(await pendingOutcome(api, entry), 'done');
});

test('Order Grabber gift-card label "GiftCard *NNNN" is a credit, not a card', () => {
  const p = byNum(plan([order('g', { pay: 'Ending in 1111: $5.80; GiftCard *5555: $5.00' })], [txn(-580)]), 'g');
  assert.equal(p.pay.cards.length, 1);
  assert.equal(p.pay.creditTotal, 500);
  assert.equal(p.status, 'split-existing');
});

// ---------- P6: unmapped cards, validate-before-match, ownership, windows, warnings ----------
const STRICT = { ...STORE, strictMatching: true };
const strictPlanner = makePlanner({ store: STRICT, cat: CAT, cardAccounts: { 1111: 'Card A', 2222: 'Card B' } });
const splan = (orders, existing, log = []) => strictPlanner.planOrders({ orders, itemMap, existing, accounts, catByName, log, storePayee: { id: 'p' } });

test('C1/F1: a card with no mapped account blocks the order (any store), even if a same-amount charge exists', () => {
  for (const pl of [plan, splan]) {
    const r = pl([order('1', { pay: 'Ending in 9999: $10.80' })], [txn(-1080, '2026-11-03', 'A'), txn(-1080, '2026-11-03', 'C')]);
    const p = byNum(r, '1');
    assert.equal(p.status, 'blocked');
    assert.equal(p.matches.length, 0);
    assert.deepEqual(p.problems.filter((m) => /no account mapped/.test(m)), ['no account mapped for card 9999']);
  }
  // one mapped + one unmapped card: still blocked, names only the unmapped one
  const two = plan([order('2', { pay: 'Ending in 1111: $5.00; Ending in 7777: $5.80' })], [txn(-500), txn(-580)]);
  assert.equal(byNum(two, '2').status, 'blocked');
  assert.equal(byNum(two, '2').matches.length, 0);
  assert.match(byNum(two, '2').problems.join(), /no account mapped for card 7777/);
  assert.doesNotMatch(byNum(two, '2').problems.join(), /card 1111/);
});

test('C2: strict stores verify the order before any charge search', () => {
  const ok = splan([order('1')], [txn(-1080)]);
  assert.equal(byNum(ok, '1').status, 'split-existing');
  // missing total
  const noTotal = splan([{ ...order('2'), orderTotal: '' }], [txn(-1080)]);
  assert.equal(byNum(noTotal, '2').status, 'blocked');
  assert.equal(byNum(noTotal, '2').matches.length, 0);
  assert.match(byNum(noTotal, '2').problems.join(), /total is missing or zero/);
  // lenient store (Walmart behaviour) still matches on the split sum
  assert.equal(byNum(plan([{ ...order('2'), orderTotal: '' }], [txn(-1080)]), '2').matches.length, 1);
  // line splits differ from the total (tax missing from the lines): a charge at the splits amount is NOT matched
  const bad = { ...order('3'), tax: '$0.00' };
  const r = splan([bad], [txn(-1000)]);
  assert.equal(byNum(r, '3').matches.length, 0);
  assert.match(byNum(r, '3').problems.join(), /line splits total 10\.00 but the order total less credits is 10\.80/);
  assert.equal(plan([bad], [txn(-1000)]).plans[0].matches.length, 1); // lenient store unchanged
  // tenders do not account for the total
  const tender = splan([order('4', { pay: 'Ending in 1111: $9.00' })], [txn(-900), txn(-1080)]);
  assert.equal(byNum(tender, '4').matches.length, 0);
  assert.match(byNum(tender, '4').problems.join(), /payments add up to 9\.00 but the order total is 10\.80/);
  // gift card + card: only the verified net card charge is searched
  const gift = splan([order('5', { pay: 'Ending in 1111: $5.80; GiftCard: $5.00' })], [txn(-1080), txn(-580)]);
  assert.equal(byNum(gift, '5').matches.length, 1);
  assert.equal(byNum(gift, '5').matches[0].amount, -580);
});

test('C2: strict stores try combinations only when the order shows more than one charge (charges[])', () => {
  const ex = () => [txn(-500), txn(-580)];
  assert.equal(byNum(splan([order('1')], ex()), '1').matches.length, 0);
  assert.equal(byNum(splan([{ ...order('1'), charges: [{ amount: 500 }] }], ex()), '1').matches.length, 0);
  assert.equal(byNum(splan([{ ...order('1'), charges: [{ amount: 500 }, { amount: 580 }] }], ex()), '1').matches.length, 2);
  // Walmart-style (non-strict) keeps combinations without evidence
  assert.equal(byNum(plan([order('1')], ex()), '1').matches.length, 2);
});

test('F3: ownershipFromLog - the latest entry per parentId wins', () => {
  const own = ownershipFromLog([
    { parentId: 'a', order: '1', stage: 'done', store: 'target' },
    { parentId: 'a', order: '1', stage: 'done', store: 'target', undone: 't1' },
    { parentId: 'b', order: '2', stage: 'done' },
    { parentId: 'b', order: '2', stage: 'done', undone: 't1' },
    { parentId: 'b', order: '2', stage: 'pending' },
    { parentId: 'b', order: '2', stage: 'done' },                 // redone after undo => owned
    { parentId: 'c', order: '3', stage: 'done' },
    { parentId: 'c', order: '3', stage: 'pending' },              // latest unfinished => not owned
    { parentId: 'd', order: '4' },                                // legacy entry, no stage
    { parentId: 'e', order: '5', stage: 'done', undone: 't1' },
    { parentId: 'e', order: '9', stage: 'done', store: 'costco' }, // owned again by another order
  ]);
  assert.deepEqual([...own.keys()].sort(), ['b', 'd', 'e']);
  assert.deepEqual(own.get('b'), { store: 'walmart', order: '2' });
  assert.deepEqual(own.get('e'), { store: 'costco', order: '9' });
  assert.equal(ownership, ownershipFromLog);
});

test('F3: a charge undone for another order is offered again; redone it is not', () => {
  const t = txn(-1080, '2026-11-03', 'A', { is_parent: true });
  const done = { run: 'r', store: 'target', order: 'OTHER', action: 'split', parentId: t.id, stage: 'done' };
  const undone = plan([order('1')], [{ ...t, is_parent: false }], [done, { ...done, undone: 'x' }]);
  assert.equal(byNum(undone, '1').status, 'split-existing');
  const redone = plan([order('1')], [t], [done, { ...done, undone: 'x' }, { ...done, run: 'r2' }]);
  assert.equal(byNum(redone, '1').matches.length, 0);
});

test('F4: Target no-card window starts one day before the order date; strict matching is on', () => {
  assert.deepEqual(TARGET.noCardWindow, { before: 1, after: 3 });
  assert.equal(TARGET.strictMatching, true);
  const tp = makePlanner({ store: { ...STORE, noCardWindow: undefined }, cat: CAT, cardAccounts: {}, noCardWindow: TARGET.noCardWindow });
  const run = (date) => tp.planOrders({ orders: [order('S1', { pay: '' })], itemMap, existing: [txn(-1080, date, 'C')], accounts, catByName, storePayee: { id: 'p' } }).plans[0];
  assert.equal(run('2026-11-01').matches.length, 1); // 1 day before Nov 2
  assert.equal(run('2026-10-31').matches.length, 0); // 2 days before
});

test('F6: unclaimed same-payee charges in the window are a warning only; the match is unchanged', () => {
  const base = plan([order('1')], [txn(-1080)]);
  const more = plan([order('1')], [txn(-1080), txn(-300, '2026-11-04'), txn(-400, '2026-11-20')]);
  assert.deepEqual(byNum(base, '1').warnings, []);
  assert.equal(byNum(more, '1').warnings.length, 1);
  assert.match(byNum(more, '1').warnings[0], /^1 other unclaimed Target charge\(s\)/);
  assert.equal(byNum(more, '1').status, 'split-existing');          // not a problem
  assert.deepEqual(byNum(more, '1').problems, byNum(base, '1').problems);
  assert.equal(byNum(more, '1').matches[0].amount, -1080); // same pick as without the extra charges
  // a charge claimed by another order is not "unclaimed"
  const claimed = plan([order('1'), order('2', { total: '$3.80', pay: 'Ending in 1111: $3.80', date: 'Nov 3, 2026' })], [txn(-1080), txn(-380, '2026-11-04')]);
  assert.deepEqual(byNum(claimed, '1').warnings, []);
});

// ---------- Round 2 ----------
const tipRec = (n, pay, parent = '1') => ({ store: 'target', orderNumber: n, orderDate: 'Nov 2, 2026', orderTotal: '$4.50', tip: '$4.50', items: [], paymentSplit: pay, parentOrderNumber: parent });

test('R1: a tip record with no card is never auto-matched and holds nothing', () => {
  for (const pl of [plan, splan]) {
    const r = pl([tipRec('T1', '')], [txn(-450, '2026-11-03', 'C'), txn(-450, '2026-11-03', 'B')]);
    const p = byNum(r, 'T1');
    assert.equal(p.status, 'blocked');
    assert.equal(p.matches.length, 0);
    assert.ok(p.problems.includes('tip charged separately; card unknown — split by hand'));
    assert.ok(!p.problems.some((m) => /best match/.test(m)));
  }
});

test('R1: a tip whose parent card is unmapped is blocked; an unrelated charge in another account is not taken', () => {
  const r = splan([tipRec('T1', 'Ending in 9999: $4.50')], [txn(-450, '2026-11-03', 'B')]);
  const p = byNum(r, 'T1');
  assert.equal(p.status, 'blocked');
  assert.equal(p.matches.length, 0);
  assert.ok(p.problems.includes('no account mapped for card 9999'));
});

test('R1: a tip on the mapped card matches that account only', () => {
  const r = splan([tipRec('T1', 'Ending in 1111: $4.50')], [txn(-450, '2026-11-03', 'B'), txn(-450, '2026-11-03', 'A')]);
  assert.equal(byNum(r, 'T1').status, 'split-existing');
  assert.equal(byNum(r, 'T1').matches[0].account, 'A');
});

test('R4a: charges[] combinations are one-to-one with documented amounts and dates', () => {
  const o = (charges) => ({ ...order('1'), charges });
  assert.equal(byNum(splan([o([{ amount: 400 }, { amount: 680 }])], [txn(-300), txn(-780)]), '1').matches.length, 0);
  assert.equal(byNum(splan([o([{ amount: 400 }, { amount: 680 }])], [txn(-400), txn(-680)]), '1').matches.length, 2);
  assert.equal(byNum(splan([o([{ amount: 400, date: '2026-11-20' }, { amount: 680 }])], [txn(-400), txn(-680)]), '1').matches.length, 0);
  assert.equal(byNum(splan([o([{ amount: 400, date: '2026-11-03' }, { amount: '$6.80' }])], [txn(-400), txn(-680)]), '1').matches.length, 2);
  const bad = byNum(splan([o([{ amount: 400 }, { amount: 600 }])], [txn(-400), txn(-600)]), '1');
  assert.equal(bad.matches.length, 0);
  assert.match(bad.problems.join(), /documented charges add up to 10\.00 but the net charge is 10\.80/);
});

test('R4b/T1: a blocked order\'s best charge stays visible as a conflict: a no-digit receipt is blocked too', () => {
  const held = txn(-1080, '2026-11-03', 'C');
  const r = splan([order('U1', { pay: 'Ending in 9999: $10.80' }), order('S1', { pay: '' })], [held]);
  const u = byNum(r, 'U1');
  assert.equal(u.status, 'blocked');
  assert.equal(u.matches.length, 0);
  assert.match(u.problems.join('\n'), /charge 2026-11-03 -10\.80 is its best match, but it is not matched while this order is blocked/);
  assert.equal(byNum(r, 'S1').matches.length, 0);
  assert.equal(byNum(r, 'S1').status, 'blocked');
  assert.match(byNum(r, 'S1').problems.join('\n'), /charge 2026-11-03 -10\.80 is also the best match for blocked order U1; can't tell which/);
  assert.equal(byNum(splan([order('S1', { pay: '' })], [held]), 'S1').matches.length, 1); // control
  assert.equal(byNum(plan([order('U1', { pay: 'Ending in 9999: $10.80' }), order('S1', { pay: '' })], [held]), 'S1').matches.length, 0);
});

test('R4b: an order whose amount cannot be verified names no charge and says so', () => {
  const r = splan([{ ...order('U1'), orderTotal: '' }, order('S1', { pay: '' })], [txn(-1080, '2026-11-03', 'C')]);
  assert.match(byNum(r, 'U1').problems.join('\n'), /no best-match charge could be named: the amount could not be verified/);
  assert.equal(byNum(r, 'S1').matches.length, 1);
});

test('R4c: two mapped cards is "paid with more than one card", not "no account mapped"', () => {
  const p = byNum(plan([order('1', { pay: 'Ending in 1111: $5.00; Ending in 2222: $5.80' })], []), '1');
  assert.ok(p.problems.includes('paid with more than one card (1111, 2222)'));
  assert.doesNotMatch(p.problems.join(), /no account mapped/);
});

test('ownershipFromLog: a latest "abandoned" entry means not owned', () => {
  assert.equal(ownershipFromLog([{ parentId: 'a', order: '1', stage: 'done' }, { parentId: 'a', order: '1', stage: 'pending' }, { parentId: 'a', stage: 'abandoned' }]).has('a'), false);
  assert.equal(ownershipFromLog([
    { parentId: 'a', order: '1', stage: 'done' }, { parentId: 'a', order: '1', stage: 'done', undone: 't' },
    { parentId: 'a', order: '1', stage: 'done' }, { parentId: 'a', stage: 'abandoned' },
  ]).has('a'), false);
});

// ---------- Walmart regression: real renderer vs the pre-fix planner + writer ----------
// The goldens below were produced by the PRE-FIX planner and the PRE-FIX writer (copied from the
// original orders2actual.mjs as baselineRender). The new planner + lib/render.mjs must match them
// except for the exact, intended edits listed in each test.
// GOLDEN2-FIXTURE-BEGIN
// Synthetic Walmart plan. `extended` adds an unmapped-card order and a formula-like item note.
export function walmartPlan(makePlanner, WALMART, extended = false) {
  const cat = { tax: 'Sales Taxes', tip: 'Tip', fees: 'Delivery Fees', discounts: 'discounts' };
  const planner = makePlanner({ store: WALMART, cat, cardAccounts: { 4242: 'Example Card' }, window: { before: 1, after: 7 }, noCardWindow: { before: 0, after: 3 }, maxPieces: 3 });
  const accounts = [{ id: 'U', name: 'Example Card' }, { id: 'K', name: 'Checking' }];
  const catByName = Object.fromEntries(['Sales Taxes', 'Tip', 'Delivery Fees', 'discounts', 'Groceries', 'Household'].map((n) => [n, { id: `cat-${n}` }]));
  const itemMap = { 10: { note: 'Milk', category: 'Groceries' }, 20: { note: 'Soap', category: 'Household' }, 30: { note: 'Eggs', category: 'Groceries' }, 40: { note: '=HYPERLINK("http://x")', category: 'Household' } };
  const item = (id, price, qty = 1) => ({ usItemId: String(id), productName: `Item ${id}`, quantity: qty, price });
  const orders = [
    { orderNumber: 'W1', orderDate: 'Nov 2, 2026', orderTotal: '$13.20', tax: '$0.20', deliveryCharges: '$3.00', paymentSplit: 'Ending in 4242: $13.20', items: [item(10, '$4.00'), item(20, '$6.00')] },
    { orderNumber: 'W2', orderDate: 'Nov 5, 2026', orderTotal: '$20.00', tax: '$1.00', paymentSplit: 'Ending in 4242: $20.00', items: [item(10, '$19.00', 2)] },
    { orderNumber: 'W3', orderDate: 'Nov 9, 2026', orderTotal: '$30.00', tax: '$2.00', paymentSplit: 'Ending in 4242: $30.00', items: [item(30, '$28.00')] },
    { orderNumber: 'W4', orderDate: 'Nov 12, 2026', orderTotal: '$8.00', tax: '$0.50', paymentSplit: 'Ending in 4242: $3.00; Walmart Cash: $5.00', items: [item(10, '$7.50')] },
    { orderNumber: 'W5', orderDate: 'Nov 15, 2026', orderTotal: '$9.00', tax: '$0.00', paymentSplit: 'Ending in 4242: $9.00', items: [item(20, '$9.00')] },
    { orderNumber: 'W6', orderDate: 'Nov 18, 2026', orderTotal: '$12.00', tax: '$0.00', paymentSplit: 'Ending in 4242: $12.00', items: [item(20, '$12.00')] },
    { orderNumber: 'W7', orderDate: 'Nov 20, 2026', orderTotal: '$6.00', tax: '$0.00', paymentSplit: 'Cash: $6.00', items: [item(30, '$6.00')] },
    { orderNumber: 'W8', orderDate: 'Nov 22, 2026', orderTotal: '$14.00', tax: '$0.00', paymentSplit: 'Ending in 4242: $14.00', items: [item(99, '$14.00')] },
  ];
  let n = 0;
  const T = (amount, date, extra = {}) => ({ id: `t${++n}`, account: 'U', date, amount, payee: 'wm', ...extra });
  const existing = [
    T(-1320, '2026-11-03'),                       // W1: single exact charge
    T(-1000, '2026-11-05'), T(-1000, '2026-11-06'), // W2 needs 2000: combination of the two
    T(-3000, '2026-11-10', { is_parent: true }),  // W3: already split by this script
    T(-300, '2026-11-12'),                        // W4: net card charge
    T(-900, '2026-11-16'), T(-900, '2026-11-17'), // W5: closest date wins
    T(-777, '2026-11-25'),                        // leftover
  ];
  if (extended) {
    orders.push(
      { orderNumber: 'X1', orderDate: 'Dec 2, 2026', orderTotal: '$15.00', tax: '$0.00', paymentSplit: 'Ending in 9999: $15.00', items: [item(20, '$15.00')] },
      { orderNumber: 'X2', orderDate: 'Dec 5, 2026', orderTotal: '$5.00', tax: '$0.00', paymentSplit: 'Ending in 4242: $5.00', items: [item(40, '$5.00')] },
    );
    existing.push(T(-1500, '2026-12-03', { account: 'K' }), T(-500, '2026-12-06'));
  }
  const log = [{ run: 'r', store: 'walmart', order: 'W3', action: 'split', parentId: existing[3].id, stage: 'done' }];
  const txnLabel = (t) => `${t.date} ${accounts.find((a) => a.id === t.account)?.name ?? '?'} ${(t.amount / 100).toFixed(2)}`;
  const { plans, leftovers } = planner.planOrders({ orders, itemMap, existing, accounts, catByName, log, storePayee: { id: 'wm' }, label: txnLabel });
  return { plans, leftovers, ctx: { storeLabel: 'Walmart', create: false, txnLabel, accountName: (id) => accounts.find((a) => a.id === id)?.name, payeeName: (id) => (id === 'wm' ? 'Walmart.Com' : undefined) } };
}

// The pre-fix writer from orders2actual.mjs (console lines + CSV), copied as it was.
export function baselineRender({ plans, leftovers, ctx }) {
  const { txnLabel, accountName } = ctx;
  const cents = (c) => (c / 100).toFixed(2);
  const LABEL = { 'already-split': 'ALREADY SPLIT - leave alone', 'split-existing': 'SPLIT existing transaction', create: 'NOT IN ACTUAL - create new split transaction (needs --create)', blocked: 'BLOCKED - needs a decision' };
  const out = [];
  const csv = [['order_number', 'order_date', 'status', 'txn_date', 'account', 'category', 'notes', 'amount']];
  const printLines = (p, splits, date, account) => {
    for (const s of splits) {
      out.push(`       ${cents(s.amount).padStart(8)}  ${String(s.category).padEnd(16)} ${s.note ?? ''}`);
      csv.push([p.order.orderNumber, p.orderDate, p.status, date ?? '', account ?? '', s.category, s.note ?? '', cents(s.amount)]);
    }
  };
  for (const p of plans) {
    const o = p.order;
    out.push(`\n#${o.orderNumber}  ordered ${p.orderDate}  total ${o.orderTotal}  ${o.paymentSplit || '(no payment info)'}`);
    out.push(`  => ${LABEL[p.status]}${p.matches.length ? `  [matches ${p.matches.map(txnLabel).join(' + ')}]` : ''}${p.note ? `  (${p.note})` : ''}`);
    for (const pr of new Set(p.problems)) out.push(`     ! ${pr}`);
    for (const r of p.review) out.push(`     ? review: ${r}`);
    if (p.status === 'already-split' || p.invalid) continue;
    if (p.parts?.length > 1) {
      for (const part of p.parts) {
        out.push(`     charge ${txnLabel(part.txn)}${part.done ? ' (already split by an earlier run)' : ''}:`);
        printLines(p, part.splits, part.txn.date, accountName(part.txn.account));
      }
    } else {
      const t = p.parts?.[0]?.txn;
      printLines(p, p.splits, t?.date ?? p.date, t ? accountName(t.account) : p.account?.name);
    }
    out.push(`       ${cents(p.sum).padStart(8)}  = splits total`);
  }
  if (leftovers.length) {
    out.push(`\n${ctx.storeLabel} transactions in Actual in this date range with no matching order:`);
    for (const t of leftovers) out.push(`  ${txnLabel(t)} ${ctx.payeeName(t.payee) ?? '(split)'}`);
  }
  const counts = plans.reduce((a, p) => ({ ...a, [p.status]: (a[p.status] ?? 0) + 1 }), {});
  out.push(`\nSummary: ${JSON.stringify(counts)}`);
  return out.join('\n') + '\n--- CSV ---\n' + csv.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n') + '\n';
}
// GOLDEN2-FIXTURE-END

const GOLDEN_BASE8 = "\n#W1  ordered 2026-11-02  total $13.20  Ending in 4242: $13.20\n  => SPLIT existing transaction  [matches 2026-11-03 Example Card -13.20]\n          -0.20  Sales Taxes      \n          -3.00  Delivery Fees    Delivery fee\n          -4.00  Groceries        Milk\n          -6.00  Household        Soap\n         -13.20  = splits total\n\n#W2  ordered 2026-11-05  total $20.00  Ending in 4242: $20.00\n  => SPLIT existing transaction  [matches 2026-11-05 Example Card -10.00 + 2026-11-06 Example Card -10.00]\n     charge 2026-11-05 Example Card -10.00:\n          -1.00  Sales Taxes      \n          -9.00  Groceries        Milk x2 (part)\n     charge 2026-11-06 Example Card -10.00:\n         -10.00  Groceries        Milk x2 (part)\n         -20.00  = splits total\n\n#W3  ordered 2026-11-09  total $30.00  Ending in 4242: $30.00\n  => ALREADY SPLIT - leave alone  [matches 2026-11-10 Example Card -30.00]\n\n#W4  ordered 2026-11-12  total $8.00  Ending in 4242: $3.00; Walmart Cash: $5.00\n  => SPLIT existing transaction  [matches 2026-11-12 Example Card -3.00]\n          -0.50  Sales Taxes      \n          -7.50  Groceries        Milk\n           5.00  discounts        Walmart Cash\n          -3.00  = splits total\n\n#W5  ordered 2026-11-15  total $9.00  Ending in 4242: $9.00\n  => SPLIT existing transaction  [matches 2026-11-16 Example Card -9.00]\n          -9.00  Household        Soap\n          -9.00  = splits total\n\n#W6  ordered 2026-11-18  total $12.00  Ending in 4242: $12.00\n  => NOT IN ACTUAL - create new split transaction (needs --create)\n         -12.00  Household        Soap\n         -12.00  = splits total\n\n#W7  ordered 2026-11-20  total $6.00  Cash: $6.00\n  => BLOCKED - needs a decision\n     ! paid 6.00 in cash: there is no card charge to split\n     ! no card info in export\n          -6.00  Groceries        Eggs\n          -6.00  = splits total\n\n#W8  ordered 2026-11-22  total $14.00  Ending in 4242: $14.00\n  => BLOCKED - needs a decision\n     ! unmapped item 99: Item 99\n     ! items+tax+tip+fees = 0.00 but Walmart charged -14.00 (gap -14.00)\n           0.00  = splits total\n\nWalmart transactions in Actual in this date range with no matching order:\n  2026-11-17 Example Card -9.00 Walmart.Com\n  2026-11-25 Example Card -7.77 Walmart.Com\n\nSummary: {\"split-existing\":4,\"already-split\":1,\"create\":1,\"blocked\":2}\n--- CSV ---\n\"order_number\",\"order_date\",\"status\",\"txn_date\",\"account\",\"category\",\"notes\",\"amount\"\n\"W1\",\"2026-11-02\",\"split-existing\",\"2026-11-03\",\"Example Card\",\"Sales Taxes\",\"\",\"-0.20\"\n\"W1\",\"2026-11-02\",\"split-existing\",\"2026-11-03\",\"Example Card\",\"Delivery Fees\",\"Delivery fee\",\"-3.00\"\n\"W1\",\"2026-11-02\",\"split-existing\",\"2026-11-03\",\"Example Card\",\"Groceries\",\"Milk\",\"-4.00\"\n\"W1\",\"2026-11-02\",\"split-existing\",\"2026-11-03\",\"Example Card\",\"Household\",\"Soap\",\"-6.00\"\n\"W2\",\"2026-11-05\",\"split-existing\",\"2026-11-05\",\"Example Card\",\"Sales Taxes\",\"\",\"-1.00\"\n\"W2\",\"2026-11-05\",\"split-existing\",\"2026-11-05\",\"Example Card\",\"Groceries\",\"Milk x2 (part)\",\"-9.00\"\n\"W2\",\"2026-11-05\",\"split-existing\",\"2026-11-06\",\"Example Card\",\"Groceries\",\"Milk x2 (part)\",\"-10.00\"\n\"W4\",\"2026-11-12\",\"split-existing\",\"2026-11-12\",\"Example Card\",\"Sales Taxes\",\"\",\"-0.50\"\n\"W4\",\"2026-11-12\",\"split-existing\",\"2026-11-12\",\"Example Card\",\"Groceries\",\"Milk\",\"-7.50\"\n\"W4\",\"2026-11-12\",\"split-existing\",\"2026-11-12\",\"Example Card\",\"discounts\",\"Walmart Cash\",\"5.00\"\n\"W5\",\"2026-11-15\",\"split-existing\",\"2026-11-16\",\"Example Card\",\"Household\",\"Soap\",\"-9.00\"\n\"W6\",\"2026-11-18\",\"create\",\"2026-11-18\",\"Example Card\",\"Household\",\"Soap\",\"-12.00\"\n\"W7\",\"2026-11-20\",\"blocked\",\"2026-11-20\",\"\",\"Groceries\",\"Eggs\",\"-6.00\"\n";
const GOLDEN_EXT = "\n#W1  ordered 2026-11-02  total $13.20  Ending in 4242: $13.20\n  => SPLIT existing transaction  [matches 2026-11-03 Example Card -13.20]\n          -0.20  Sales Taxes      \n          -3.00  Delivery Fees    Delivery fee\n          -4.00  Groceries        Milk\n          -6.00  Household        Soap\n         -13.20  = splits total\n\n#W2  ordered 2026-11-05  total $20.00  Ending in 4242: $20.00\n  => SPLIT existing transaction  [matches 2026-11-05 Example Card -10.00 + 2026-11-06 Example Card -10.00]\n     charge 2026-11-05 Example Card -10.00:\n          -1.00  Sales Taxes      \n          -9.00  Groceries        Milk x2 (part)\n     charge 2026-11-06 Example Card -10.00:\n         -10.00  Groceries        Milk x2 (part)\n         -20.00  = splits total\n\n#W3  ordered 2026-11-09  total $30.00  Ending in 4242: $30.00\n  => ALREADY SPLIT - leave alone  [matches 2026-11-10 Example Card -30.00]\n\n#W4  ordered 2026-11-12  total $8.00  Ending in 4242: $3.00; Walmart Cash: $5.00\n  => SPLIT existing transaction  [matches 2026-11-12 Example Card -3.00]\n          -0.50  Sales Taxes      \n          -7.50  Groceries        Milk\n           5.00  discounts        Walmart Cash\n          -3.00  = splits total\n\n#W5  ordered 2026-11-15  total $9.00  Ending in 4242: $9.00\n  => SPLIT existing transaction  [matches 2026-11-16 Example Card -9.00]\n          -9.00  Household        Soap\n          -9.00  = splits total\n\n#W6  ordered 2026-11-18  total $12.00  Ending in 4242: $12.00\n  => NOT IN ACTUAL - create new split transaction (needs --create)\n         -12.00  Household        Soap\n         -12.00  = splits total\n\n#W7  ordered 2026-11-20  total $6.00  Cash: $6.00\n  => BLOCKED - needs a decision\n     ! paid 6.00 in cash: there is no card charge to split\n     ! no card info in export\n          -6.00  Groceries        Eggs\n          -6.00  = splits total\n\n#W8  ordered 2026-11-22  total $14.00  Ending in 4242: $14.00\n  => BLOCKED - needs a decision\n     ! unmapped item 99: Item 99\n     ! items+tax+tip+fees = 0.00 but Walmart charged -14.00 (gap -14.00)\n           0.00  = splits total\n\n#X1  ordered 2026-12-02  total $15.00  Ending in 9999: $15.00\n  => SPLIT existing transaction  [matches 2026-12-03 Checking -15.00]\n         -15.00  Household        Soap\n         -15.00  = splits total\n\n#X2  ordered 2026-12-05  total $5.00  Ending in 4242: $5.00\n  => SPLIT existing transaction  [matches 2026-12-06 Example Card -5.00]\n          -5.00  Household        =HYPERLINK(\"http://x\")\n          -5.00  = splits total\n\nWalmart transactions in Actual in this date range with no matching order:\n  2026-11-17 Example Card -9.00 Walmart.Com\n  2026-11-25 Example Card -7.77 Walmart.Com\n\nSummary: {\"split-existing\":6,\"already-split\":1,\"create\":1,\"blocked\":2}\n--- CSV ---\n\"order_number\",\"order_date\",\"status\",\"txn_date\",\"account\",\"category\",\"notes\",\"amount\"\n\"W1\",\"2026-11-02\",\"split-existing\",\"2026-11-03\",\"Example Card\",\"Sales Taxes\",\"\",\"-0.20\"\n\"W1\",\"2026-11-02\",\"split-existing\",\"2026-11-03\",\"Example Card\",\"Delivery Fees\",\"Delivery fee\",\"-3.00\"\n\"W1\",\"2026-11-02\",\"split-existing\",\"2026-11-03\",\"Example Card\",\"Groceries\",\"Milk\",\"-4.00\"\n\"W1\",\"2026-11-02\",\"split-existing\",\"2026-11-03\",\"Example Card\",\"Household\",\"Soap\",\"-6.00\"\n\"W2\",\"2026-11-05\",\"split-existing\",\"2026-11-05\",\"Example Card\",\"Sales Taxes\",\"\",\"-1.00\"\n\"W2\",\"2026-11-05\",\"split-existing\",\"2026-11-05\",\"Example Card\",\"Groceries\",\"Milk x2 (part)\",\"-9.00\"\n\"W2\",\"2026-11-05\",\"split-existing\",\"2026-11-06\",\"Example Card\",\"Groceries\",\"Milk x2 (part)\",\"-10.00\"\n\"W4\",\"2026-11-12\",\"split-existing\",\"2026-11-12\",\"Example Card\",\"Sales Taxes\",\"\",\"-0.50\"\n\"W4\",\"2026-11-12\",\"split-existing\",\"2026-11-12\",\"Example Card\",\"Groceries\",\"Milk\",\"-7.50\"\n\"W4\",\"2026-11-12\",\"split-existing\",\"2026-11-12\",\"Example Card\",\"discounts\",\"Walmart Cash\",\"5.00\"\n\"W5\",\"2026-11-15\",\"split-existing\",\"2026-11-16\",\"Example Card\",\"Household\",\"Soap\",\"-9.00\"\n\"W6\",\"2026-11-18\",\"create\",\"2026-11-18\",\"Example Card\",\"Household\",\"Soap\",\"-12.00\"\n\"W7\",\"2026-11-20\",\"blocked\",\"2026-11-20\",\"\",\"Groceries\",\"Eggs\",\"-6.00\"\n\"X1\",\"2026-12-02\",\"split-existing\",\"2026-12-03\",\"Checking\",\"Household\",\"Soap\",\"-15.00\"\n\"X2\",\"2026-12-05\",\"split-existing\",\"2026-12-06\",\"Example Card\",\"Household\",\"=HYPERLINK(\"\"http://x\"\")\",\"-5.00\"\n";
const realRender = (ext) => {
  const r = walmartPlan(makePlanner, WALMART, ext);
  const d = renderDryRun(r.plans, r.leftovers, r.ctx);
  return d.lines.join('\n') + '\n--- CSV ---\n' + toCsv(d.rows);
};
const WARN = "     ~ warning: 1 other unclaimed Walmart charge(s) in this order's date window; check the match is the right one";
const patch = (text, edits) => edits.reduce((t, [from, to]) => {
  assert.equal(t.split(from).length - 1, 1, `anchor must occur exactly once: ${from}`);
  return t.replace(from, to);
}, text);
const WARN_EDITS = [
  ['  => SPLIT existing transaction  [matches 2026-11-12 Example Card -3.00]\n', `  => SPLIT existing transaction  [matches 2026-11-12 Example Card -3.00]\n${WARN}\n`],
  ['  => SPLIT existing transaction  [matches 2026-11-16 Example Card -9.00]\n', `  => SPLIT existing transaction  [matches 2026-11-16 Example Card -9.00]\n${WARN}\n`],
];

test('Walmart 8-order fixture: identical to pre-fix output except the two new "~ warning:" lines', () => {
  assert.equal(realRender(false), patch(GOLDEN_BASE8, WARN_EDITS));
  assert.equal(realRender(false).replace(new RegExp(WARN.replace(/[()]/g, '\\$&') + '\\n', 'g'), ''), GOLDEN_BASE8); // nothing else differs
});

test('Walmart extended fixture: only the intended changes (unmapped card block + hold, formula guard, warnings)', () => {
  const expected = patch(GOLDEN_EXT, [
    ...WARN_EDITS,
    // X1: card 9999 has no mapped account: blocked, its same-amount charge held back instead of matched
    ['  => SPLIT existing transaction  [matches 2026-12-03 Checking -15.00]\n',
      '  => BLOCKED - needs a decision\n     ! no account mapped for card 9999\n     ! charge 2026-12-03 Checking -15.00 is its best match, but it is not matched while this order is blocked\n'],
    ['  2026-11-25 Example Card -7.77 Walmart.Com\n', '  2026-11-25 Example Card -7.77 Walmart.Com\n  2026-12-03 Checking -15.00 Walmart.Com\n'],
    ['Summary: {"split-existing":6,"already-split":1,"create":1,"blocked":2}', 'Summary: {"split-existing":5,"already-split":1,"create":1,"blocked":3}'],
    ['"X1","2026-12-02","split-existing","2026-12-03","Checking","Household","Soap","-15.00"', '"X1","2026-12-02","blocked","2026-12-02","","Household","Soap","-15.00"'],
    // X2: item note that a spreadsheet would read as a formula gets a leading apostrophe (CSV only)
    ['"=HYPERLINK(""http://x"")","-5.00"', '"\'=HYPERLINK(""http://x"")","-5.00"'],
  ]);
  assert.equal(realRender(true), expected);
});

// ---------- T1: a conflicted charge never causes a create or a stolen match ----------
for (const [name, STORE_PROFILE] of [['Walmart', WALMART], ['Target', TARGET]]) {
  const t1cat = { tax: 'Sales Taxes', tip: 'Tip', fees: 'Delivery Fees', discounts: 'discounts' };
  const t1planner = makePlanner({ store: STORE_PROFILE, cat: t1cat, cardAccounts: { 4242: 'Example Card' }, window: STORE_PROFILE.window ?? { before: 1, after: 7 }, noCardWindow: STORE_PROFILE.noCardWindow ?? { before: 0, after: 3 }, maxPieces: 3 });
  const t1accts = [{ id: 'U', name: 'Example Card' }, { id: 'K', name: 'Checking' }];
  const t1cats = Object.fromEntries(['Sales Taxes', 'Tip', 'Delivery Fees', 'discounts', 'Household'].map((n) => [n, { id: `c-${n}` }]));
  const t1items = { 20: { note: 'Soap', category: 'Household' } };
  let k = 0;
  const C = (amount, date, account = 'U') => ({ id: `c${++k}`, account, date, amount, payee: 'p' });
  const O = (n, date, card, dollars) => ({ orderNumber: n, orderDate: date, orderTotal: `$${dollars}.00`, tax: '$0.00', paymentSplit: card ? `Ending in ${card}: $${dollars}.00` : '', items: [{ usItemId: '20', productName: 'Soap', quantity: 1, price: `$${dollars}.00` }] });
  const run = (orders, existing) => t1planner.planOrders({ orders, itemMap: t1items, existing, accounts: t1accts, catByName: t1cats, storePayee: { id: 'p' } });
  const nothingWritten = (r) => r.plans.every((p) => !['create', 'split-existing'].includes(p.status) && !p.matches.length && !p.parts);

  test(`T1 (${name}): $20 mapped order A and $20 unmapped order B, one charge: both blocked, nothing created or split`, () => {
    const r = run([O('A', 'Dec 2, 2026', '4242', 20), O('B', 'Dec 3, 2026', '1234', 20)], [C(-2000, '2026-12-03')]);
    assert.ok(nothingWritten(r), JSON.stringify(r.plans.map((p) => [p.order.orderNumber, p.status])));
    assert.match(byNum(r, 'A').problems.join('\n'), /is also the best match for blocked order B; can't tell which/);
    assert.match(byNum(r, 'B').problems.join(), /no account mapped for card 1234/);
  });

  test(`T1 (${name}): cross-account variant: B's real charge in Checking, A's on Example Card, B's closest is A's: neither created nor stolen`, () => {
    const r = run([O('A', 'Dec 2, 2026', '4242', 20), O('B', 'Dec 3, 2026', '1234', 20)], [C(-2000, '2026-12-03', 'U'), C(-2000, '2026-12-04', 'K')]);
    assert.ok(nothingWritten(r), JSON.stringify(r.plans.map((p) => [p.order.orderNumber, p.status])));
  });

  test(`T1 (${name}): two same-day $10 orders, one mapped one unmapped, one charge: neither created, neither splits it`, () => {
    const r = run([O('A', 'Dec 2, 2026', '4242', 10), O('B', 'Dec 2, 2026', '1234', 10)], [C(-1000, '2026-12-02')]);
    assert.ok(nothingWritten(r), JSON.stringify(r.plans.map((p) => [p.order.orderNumber, p.status])));
  });

  test(`T1 (${name}): create guard: a blocked order of the same amount (or unverifiable) nearby stops a create; far away or different amount does not`, () => {
    const same = run([O('A', 'Dec 2, 2026', '4242', 20), O('B', 'Dec 3, 2026', '1234', 20)], []);
    assert.equal(byNum(same, 'A').status, 'blocked');
    assert.match(byNum(same, 'A').problems.join('\n'), /blocked order B \(2026-12-03\) could be the same charge \(same amount\); not creating a possible duplicate/);
    const unknown = run([O('A', 'Dec 2, 2026', '4242', 20), { ...O('B', 'Dec 3, 2026', '', 20), paymentSplit: 'Bitcoin: $20.00' }], []);
    assert.equal(byNum(unknown, 'A').status, 'blocked');
    assert.match(byNum(unknown, 'A').problems.join('\n'), /its amount cannot be verified; not creating a possible duplicate/);
    assert.equal(byNum(run([O('A', 'Dec 2, 2026', '4242', 20), O('B', 'Dec 3, 2026', '1234', 21)], []), 'A').status, 'create');
    assert.equal(byNum(run([O('A', 'Dec 2, 2026', '4242', 20), O('B', 'Dec 20, 2026', '1234', 20)], []), 'A').status, 'create');
  });

  test(`T1 (${name}): create guard: a same-amount charge in another account (not matched) blocks the create`, () => {
    const r = run([O('A', 'Dec 2, 2026', '4242', 20)], [C(-2000, '2026-12-03', 'K')]);
    assert.equal(byNum(r, 'A').status, 'blocked');
    assert.match(byNum(r, 'A').problems.join('\n'), /has this order's amount but was not matched to it; not creating a possible duplicate/);
  });
}

// ---------- T2: documented multi-charge orders go only through the documented path ----------
const dplan = (orders, existing) => splan(orders, existing);
const docOrder = (charges, n = '1') => ({ ...order(n), charges }); // total 10.80 on card 1111 (account A)

test('T2: a documented $4 + $6.80 order is not matched by an unrelated single $10.80 charge', () => {
  const r = dplan([docOrder([{ amount: 400 }, { amount: 680 }])], [txn(-1080), txn(-400), txn(-680)]);
  const p = byNum(r, '1');
  assert.deepEqual(p.matches.map((t) => t.amount).sort(), [-680, -400].sort());
  const only = byNum(dplan([docOrder([{ amount: 400 }, { amount: 680 }])], [txn(-1080)]), '1');
  assert.equal(only.matches.length, 0);
  assert.equal(only.status, 'blocked');
  assert.match(only.problems.join('\n'), /documented charge\(s\) not found in Actual: 4\.00 around 2026-11-02; 6\.80 around 2026-11-02/);
});

test('T2: with only unrelated pieces the order is blocked, never created', () => {
  for (const pl of [dplan, plan]) {
    const p = byNum(pl([docOrder([{ amount: 400 }, { amount: 680 }])], [txn(-300), txn(-780)]), '1');
    assert.equal(p.status, 'blocked');
    assert.equal(p.matches.length, 0);
    assert.match(p.problems.join('\n'), /documented charge\(s\) not found in Actual/);
  }
  const none = byNum(dplan([docOrder([{ amount: 400 }, { amount: 680 }])], []), '1');
  assert.equal(none.status, 'blocked');
});

test('T2: a documented piece outside the order-date window but inside its own date window matches', () => {
  const o = docOrder([{ amount: 400, date: '2026-11-20' }, { amount: 680, date: 'Nov 3, 2026' }]);
  const r = byNum(dplan([o], [txn(-400, '2026-11-21'), txn(-680, '2026-11-03')]), '1');
  assert.equal(r.matches.length, 2);
  assert.equal(r.status, 'split-existing');
  // the same bank date for the first piece does not match when it is outside the piece's own window
  assert.equal(byNum(dplan([o], [txn(-400, '2026-11-03'), txn(-680, '2026-11-03')]), '1').matches.length, 0);
});

test('T2: per-charge card digits restrict the account; an unmapped one blocks', () => {
  const o = (card) => ({ ...order('1', { pay: '' }), charges: [{ amount: 400, card: '2222' }, { amount: 680, card }] }); // receipt names no card: pieces may
  const ex = [txn(-400, '2026-11-03', 'B'), txn(-400, '2026-11-03', 'A'), txn(-680, '2026-11-03', 'A')];
  const ok = byNum(dplan([o('1111')], ex), '1');
  assert.deepEqual(ok.matches.map((t) => t.account).sort(), ['A', 'B']);
  assert.equal(ok.matches.find((t) => t.amount === -400).account, 'B'); // card 2222 is account B
  // the $4 charge only exists in A: card 2222 requires B
  const wrong = byNum(dplan([o('1111')], [txn(-400, '2026-11-03', 'A'), txn(-680, '2026-11-03', 'A')]), '1');
  assert.equal(wrong.matches.length, 0);
  assert.match(wrong.problems.join('\n'), /not found in Actual: 4\.00/);
  // unmapped per-charge card
  const un = byNum(dplan([o('9999')], ex), '1');
  assert.equal(un.status, 'blocked');
  assert.equal(un.matches.length, 0);
  assert.ok(un.problems.includes('no account mapped for card 9999'));
  // per-charge account name works the same way
  const named = byNum(dplan([({ ...order('1', { pay: '' }), charges: [{ amount: 400, account: 'Card B' }, { amount: 680, last4: 'Ending in 1111' }] })], ex), '1');
  assert.equal(named.matches.length, 2);
});

test('T2: invalid charges[] (unreadable, or not adding up) block even on a lenient store', () => {
  const bad = byNum(plan([docOrder([{ amount: 400 }, { amount: 600 }])], [txn(-1080)]), '1');
  assert.equal(bad.matches.length, 0);
  assert.match(bad.problems.join('\n'), /documented charges add up to 10\.00 but the net charge is 10\.80/);
  const unreadable = byNum(plan([docOrder([{ amount: 'abc' }, { amount: 680 }])], [txn(-1080)]), '1');
  assert.equal(unreadable.matches.length, 0);
});

// ---------- U1 / U2: known amount, and the final safety pass ----------
for (const [name, PROFILE] of [['Walmart', WALMART], ['Target', TARGET]]) {
  const ucat = { tax: 'Sales Taxes', tip: 'Tip', fees: 'Delivery Fees', discounts: 'discounts' };
  const uplanner = makePlanner({ store: PROFILE, cat: ucat, cardAccounts: { 4242: 'Example Card', 1234: 'Checking' }, window: PROFILE.window ?? { before: 1, after: 7 }, noCardWindow: PROFILE.noCardWindow ?? { before: 0, after: 3 }, maxPieces: 3 });
  const uaccts = [{ id: 'U', name: 'Example Card' }, { id: 'K', name: 'Checking' }];
  const ucats = Object.fromEntries(['Sales Taxes', 'Tip', 'Delivery Fees', 'discounts', 'Household'].map((n) => [n, { id: `c-${n}` }]));
  const uitems = { 20: { note: 'Soap', category: 'Household' }, 21: { note: 'Bad', category: 'No such category' } };
  let k = 0;
  const C = (amount, date, account = 'U') => ({ id: `u${++k}`, account, date, amount, payee: 'p' });
  const O = (n, date, card, dollars, itemId = 20, extra = {}) => ({ orderNumber: n, orderDate: date, orderTotal: `$${dollars}.00`, tax: '$0.00', paymentSplit: card ? `Ending in ${card}: $${dollars}.00` : '', items: [{ usItemId: String(itemId), productName: 'X', quantity: 1, price: `$${dollars}.00` }], ...extra });
  const run = (orders, existing) => uplanner.planOrders({ orders, itemMap: uitems, existing, accounts: uaccts, catByName: ucats, storePayee: { id: 'p' } });
  const st = (r) => r.plans.map((p) => `${p.order.orderNumber}:${p.status}`).join(' ');

  test(`U1 (${name}): an unmapped item does not hide X's amount: Y is never split onto X's charge`, () => {
    const r = run([O('X', 'Dec 3, 2026', '4242', 20, 77), O('Y', 'Dec 5, 2026', '4242', 20)], [C(-2000, '2026-12-05'), C(-2000, '2026-12-07')]);
    const y = byNum(r, 'Y');
    assert.ok(y.status === 'blocked' || (y.status === 'split-existing' && y.matches[0].date === '2026-12-07'), st(r));
    assert.notEqual(byNum(r, 'X').status, 'split-existing');
    assert.ok(!(y.status === 'split-existing' && y.matches.some((t) => t.date === '2026-12-05')), st(r));
  });

  test(`U1 (${name}): an unmapped-item order with a different amount does not block a create`, () => {
    const r = run([O('X', 'Dec 3, 2026', '4242', 31, 77), O('Z', 'Dec 6, 2026', '4242', 12)], []);
    assert.equal(byNum(r, 'Z').status, 'create', JSON.stringify(byNum(r, 'Z').problems));
  });

  test(`U2 (${name}): an invalid-category order's claimed charge still stops another account's create`, () => {
    const r = run([O('P', 'Dec 2, 2026', '4242', 10, 21), O('Q', 'Dec 2, 2026', '1234', 10)], [C(-1000, '2026-12-02', 'U')]);
    assert.equal(byNum(r, 'P').status, 'blocked');
    assert.notEqual(byNum(r, 'Q').status, 'create', st(r));
    assert.ok(!r.plans.some((p) => p.status === 'create'), st(r));
  });

  test(`U2 (${name}): duplicate rows: identical rows give one create; differing rows are both blocked`, () => {
    const same = run([O('D', 'Dec 2, 2026', '4242', 10), O('D', 'Dec 2, 2026', '4242', 10)], []);
    assert.equal(same.plans.length, 1);
    assert.equal(same.plans.filter((p) => p.status === 'create').length, 1);
    assert.match(same.plans[0].warnings.join(), /1 identical duplicate row\(s\)/);
    const diff = run([O('D', 'Dec 2, 2026', '4242', 10), O('D', 'Dec 2, 2026', '4242', 11)], []);
    assert.equal(diff.plans.length, 2);
    assert.ok(diff.plans.every((p) => p.status === 'blocked'), st(diff));
    assert.match(diff.plans[0].problems.join(), /appears more than once with different data/);
  });

  test(`U2 (${name}): an order with no charge records cannot take a documented piece: both blocked, never "missing"`, () => {
    const D = { ...O('D', 'Dec 2, 2026', '4242', 10), charges: [{ amount: 400 }, { amount: 600 }] };
    const r = run([O('N', 'Dec 2, 2026', '4242', 4), D], [C(-400, '2026-12-03'), C(-600, '2026-12-03')]);
    assert.ok(!r.plans.some((p) => p.status === 'split-existing' || p.status === 'create'), st(r));
    assert.doesNotMatch(byNum(r, 'D').problems.join('\n'), /not found in Actual/);
  });

  test(`U2 (${name}): a blocked unknown-tender receipt and a mapped receipt with one charge: the mapped one is blocked`, () => {
    const unknown = { ...O('U1', 'Dec 2, 2026', '', 10), paymentSplit: 'Bitcoin: $10.00' };
    const r = run([unknown, O('M1', 'Dec 2, 2026', '4242', 10)], [C(-1000, '2026-12-03')]);
    assert.equal(byNum(r, 'M1').status, 'blocked', st(r));
    assert.match(byNum(r, 'M1').problems.join(), /(could also belong to|also matches) order(\(s\))? U1; can't tell which/);
  });

  test(`U2 (${name}): MUST STILL WORK: two $20 orders three days apart, each with its own charge, both split on their own`, () => {
    const c1 = C(-2000, '2026-12-03'), c2 = C(-2000, '2026-12-06');
    const r = run([O('A', 'Dec 2, 2026', '4242', 20), O('B', 'Dec 5, 2026', '4242', 20)], [c1, c2]);
    assert.equal(byNum(r, 'A').status, 'split-existing', st(r));
    assert.equal(byNum(r, 'B').status, 'split-existing', st(r));
    assert.equal(byNum(r, 'A').matches[0].id, c1.id);
    assert.equal(byNum(r, 'B').matches[0].id, c2.id);
  });
}

// ---------- U3: single-entry charges[], card/account contradictions, one validator ----------
test('U3: a single-entry charges[] constrains date: only inside its own window, never create', () => {
  const o = (c) => docOrder(c); // 10.80 on card 1111 (account A)
  for (const pl of [dplan, plan]) {
    const outside = byNum(pl([o([{ amount: 1080, date: '2026-11-20' }])], [txn(-1080, '2026-11-03')]), '1');
    assert.equal(outside.matches.length, 0);
    assert.equal(outside.status, 'blocked');
    assert.match(outside.problems.join('\n'), /documented charge\(s\) not found in Actual: 10\.80 around 2026-11-20/);
    const inside = byNum(pl([o([{ amount: 1080, date: '2026-11-20' }])], [txn(-1080, '2026-11-21')]), '1');
    assert.equal(inside.status, 'split-existing');
    assert.equal(inside.matches.length, 1);
    const none = byNum(pl([o([{ amount: 1080, date: '2026-11-20' }])], []), '1');
    assert.equal(none.status, 'blocked'); // never create
  }
});

test('U3: a single-entry charges[] constrains the account; an unmapped card blocks; a wrong total blocks', () => {
  const o = (c) => ({ ...order('1', { pay: '' }), charges: c }); // receipt names no card: pieces may
  const inA = txn(-1080, '2026-11-03', 'A'), inB = txn(-1080, '2026-11-03', 'B');
  assert.equal(byNum(dplan([o([{ amount: 1080, card: '2222' }])], [inA]), '1').matches.length, 0);
  assert.equal(byNum(dplan([o([{ amount: 1080, card: '2222' }])], [inA, inB]), '1').matches[0].account, 'B');
  assert.equal(byNum(dplan([o([{ amount: 1080, account: 'Card B' }])], [inA, inB]), '1').matches[0].account, 'B');
  const un = byNum(dplan([o([{ amount: 1080, card: '9999' }])], [inA, inB]), '1');
  assert.equal(un.status, 'blocked');
  assert.ok(un.problems.includes('no account mapped for card 9999'));
  const wrong = byNum(dplan([o([{ amount: 500 }])], [txn(-500)]), '1');
  assert.equal(wrong.matches.length, 0);
  assert.match(wrong.problems.join('\n'), /documented charges add up to 5\.00 but the net charge is 10\.80/);
});

test('U3: a piece whose card and account contradict each other is blocked, in both orders of the pair', () => {
  const ex = [txn(-1080, '2026-11-03', 'A'), txn(-1080, '2026-11-03', 'B')];
  for (const entry of [{ amount: 1080, card: '1111', account: 'Card B' }, { amount: 1080, last4: '2222', account: 'Card A' }]) {
    const r = byNum(dplan([docOrder([entry])], ex), '1');
    assert.equal(r.status, 'blocked');
    assert.equal(r.matches.length, 0);
    assert.match(r.problems.join('\n'), /names card \d{4} \(account Card [AB]\) and account Card [AB]: they contradict each other/);
  }
  // a consistent pair is fine
  assert.equal(byNum(dplan([docOrder([{ amount: 1080, card: '1111', account: 'Card A' }])], ex), '1').matches[0].account, 'A');
});

test('U3: one parser for every path; chargePieceDates returns piece dates for valid lists only', () => {
  assert.deepEqual(chargePieceDates({ charges: [{ amount: 400, date: 'Nov 20, 2026' }, { amount: 680, date: '2026-11-03' }, { amount: 100 }] }), ['2026-11-20', '2026-11-03']);
  assert.deepEqual(chargePieceDates({ charges: [{ amount: 1080, date: '2026-11-20' }] }), ['2026-11-20']); // single entry counts
  assert.deepEqual(chargePieceDates({ charges: [{ amount: 400, date: 'not a date' }] }), []);
  assert.deepEqual(chargePieceDates({ charges: [] }), []);
  assert.deepEqual(chargePieceDates({}), []);
  assert.deepEqual(chargePieceDates({ charges: 'x' }), []);
  assert.equal(parseCharges({ charges: [] }).present, false);
  assert.equal(parseCharges({ charges: 'x' }).error, 'the order\'s charges[] is not a list');
  // a non-list charges value blocks the order
  assert.equal(byNum(dplan([{ ...order('1'), charges: 'x' }], [txn(-1080)]), '1').matches.length, 0);
});

// ---------- V1 / V2 / V3 ----------
for (const [name, PROFILE] of [['Walmart', WALMART], ['Target', TARGET]]) {
  const vcat = { tax: 'Sales Taxes', tip: 'Tip', fees: 'Delivery Fees', discounts: 'discounts' };
  const mk = (opts = {}) => makePlanner({ store: PROFILE, cat: vcat, cardAccounts: { 4242: 'Example Card', 1234: 'Checking' }, window: PROFILE.window ?? { before: 1, after: 7 }, noCardWindow: PROFILE.noCardWindow ?? { before: 0, after: 3 }, maxPieces: 3, ...opts });
  const vaccts = [{ id: 'U', name: 'Example Card' }, { id: 'K', name: 'Checking' }];
  const vcats = Object.fromEntries(['Sales Taxes', 'Tip', 'Delivery Fees', 'discounts', 'Household'].map((n) => [n, { id: `c-${n}` }]));
  const vitems = { 20: { note: 'Soap', category: 'Household' } };
  let k = 0;
  const C = (amount, date, account = 'U') => ({ id: `v${++k}`, account, date, amount, payee: 'p' });
  const dollars = (c) => `$${(c / 100).toFixed(2)}`;
  const O = (n, date, card, cents, extra = {}) => ({ orderNumber: n, orderDate: date, orderTotal: dollars(cents), tax: '$0.00', paymentSplit: card ? `Ending in ${card}: ${dollars(cents)}` : '', items: [{ usItemId: '20', productName: 'X', quantity: 1, price: dollars(cents) }], ...extra });
  const run = (orders, existing, opts = {}, pOpts = {}) => mk(pOpts).planOrders({ orders, itemMap: vitems, existing, accounts: vaccts, catByName: vcats, storePayee: { id: 'p' }, ...opts });
  const st = (r) => r.plans.map((p) => `${p.order.orderNumber}:${p.status}`).join(' ');
  const splitOn = (r, n, date) => { const p = byNum(r, n); return p.status === 'split-existing' && p.matches.some((t) => t.date === date); };

  const badX = {
    flagged: (x) => ({ ...x, check: 'items add to $1.00 but the total is different' }),
    'no items': (x) => { const { items, ...rest } = x; return rest; },
    'unreadable price': (x) => ({ ...x, items: [{ usItemId: '20', productName: 'X', quantity: 1, price: 'abc' }] }),
  };
  for (const [kind, damage] of Object.entries(badX)) {
    test(`V1 (${name}): X ${kind} still contests its charge: Y is never split onto it`, () => {
      const r = run([damage(O('X', 'Dec 3, 2026', '4242', 2000)), O('Y', 'Dec 5, 2026', '4242', 2000)], [C(-2000, '2026-12-05'), C(-2000, '2026-12-07')]);
      assert.equal(byNum(r, 'X').invalid, true);
      assert.ok(!splitOn(r, 'Y', '2026-12-05'), st(r));
    });
    test(`V1 (${name}): X ${kind} and a clean Z of the same amount, no charges: Z is not created`, () => {
      const r = run([damage(O('X', 'Dec 3, 2026', '4242', 2000)), O('Z', 'Dec 5, 2026', '4242', 2000)], []);
      assert.notEqual(byNum(r, 'Z').status, 'create', st(r));
      assert.match(byNum(r, 'Z').problems.join('\n'), /could be the same charge \(same amount\)/);
    });
  }

  test(`V1 (${name}): a true refund stays excluded and contests nothing`, () => {
    const r = run([{ ...O('R', 'Dec 3, 2026', '4242', 2000), refund: true }, { ...O('N', 'Dec 3, 2026', '4242', 2000), orderTotal: '-$20.00' }, O('Y', 'Dec 5, 2026', '4242', 2000)], [C(-2000, '2026-12-05')]);
    assert.equal(byNum(r, 'Y').status, 'split-existing', st(r));
  });

  test(`V1 (${name}): reservedParentIds: nobody splits a reserved charge and its amount is not created`, () => {
    const res = C(-2000, '2026-12-05');
    for (const reserved of [[res.id], new Set([res.id]), [{ parentId: res.id }]]) {
      const r = run([O('Y', 'Dec 5, 2026', '4242', 2000)], [res], { reservedParentIds: reserved });
      assert.notEqual(byNum(r, 'Y').status, 'split-existing', st(r));
      assert.notEqual(byNum(r, 'Y').status, 'create', st(r));
      assert.match(byNum(r, 'Y').problems.join('\n'), /reserved by a pending or unclear log entry/);
    }
    // a makePlanner-level option works the same
    assert.notEqual(byNum(run([O('Y', 'Dec 5, 2026', '4242', 2000)], [res], {}, { reservedParentIds: [res.id] }), 'Y').status, 'split-existing');
    // control: without the reservation it splits
    assert.equal(byNum(run([O('Y', 'Dec 5, 2026', '4242', 2000)], [res]), 'Y').status, 'split-existing');
    // an entry that names its order blocks that order outright
    const own = byNum(run([O('Y', 'Dec 5, 2026', '4242', 2000)], [res], { reservedParentIds: [{ parentId: 'gone', order: 'Y' }] }), 'Y');
    assert.equal(own.status, 'blocked');
    assert.match(own.problems.join('\n'), /pending or unclear log entry exists for this order \(parent gone\)/);
  });

  test(`V2 (${name}): a $0.00 order with no payments contests nothing`, () => {
    const zero = { ...O('Z0', 'Dec 5, 2026', '', 0), items: [] };
    const r = run([zero, O('N', 'Dec 5, 2026', '4242', 3100)], [C(-3100, '2026-12-05')]);
    assert.equal(byNum(r, 'N').status, 'split-existing', st(r));
    const r2 = run([zero, O('M', 'Dec 5, 2026', '4242', 3100)], []);
    assert.equal(byNum(r2, 'M').status, 'create', st(r2));
  });

  test(`V2 (${name}): an unrecognized tender contests only charges up to its total plus tip`, () => {
    const ebt = (total, extra = {}) => ({ ...O('EBT', 'Dec 5, 2026', '', total, extra), paymentSplit: `EBT: ${dollars(total)}` });
    const big = run([ebt(1000), O('N', 'Dec 5, 2026', '4242', 2000)], [C(-2000, '2026-12-06')]);
    assert.equal(byNum(big, 'N').status, 'split-existing', st(big));
    const small = run([ebt(2500), O('N', 'Dec 5, 2026', '4242', 2000)], [C(-2000, '2026-12-06')]);
    assert.equal(byNum(small, 'N').status, 'blocked', st(small));
    // the recorded tip raises the bound: total 15.00 + tip 5.00 covers a 20.00 charge
    const tip = run([ebt(1500, { tip: '$5.00' }), O('N', 'Dec 5, 2026', '4242', 2000)], [C(-2000, '2026-12-06')]);
    assert.equal(byNum(tip, 'N').status, 'blocked', st(tip));
  });

  test(`V2 (${name}): synthetic month: unknown-tender orders no longer block bigger unrelated orders`, () => {
    const M = (n, date, cents, extra) => O(n, date, '4242', cents, extra);
    const orders = [
      M('W1', 'Nov 2, 2026', 2000), M('W2', 'Nov 9, 2026', 2000), M('W3', 'Nov 16, 2026', 2000), M('W4', 'Nov 23, 2026', 2000), M('W5', 'Nov 30, 2026', 2000),
      M('P1', 'Nov 4, 2026', 3550), M('P2', 'Nov 7, 2026', 3550),
      M('O1', 'Nov 12, 2026', 4444), M('O2', 'Nov 14, 2026', 1800), M('O3', 'Nov 18, 2026', 6137), M('O4', 'Nov 20, 2026', 2780), M('O5', 'Nov 25, 2026', 999),
      O('UC', 'Nov 6, 2026', '5678', 1234),
      M('UI', 'Nov 13, 2026', 1555, { items: [{ usItemId: '77', productName: 'X', quantity: 1, price: '$15.55' }] }),
      { ...O('EBT', 'Nov 16, 2026', '', 1000), paymentSplit: 'EBT: $10.00' },
      { ...O('CASH', 'Nov 20, 2026', '', 800), paymentSplit: 'Cash: $8.00' },
      { ...O('ZERO', 'Nov 17, 2026', '', 0), items: [] },
    ];
    const existing = [C(-2000, '2026-11-03'), C(-2000, '2026-11-10'), C(-2000, '2026-11-17'), C(-2000, '2026-11-24'), C(-3550, '2026-11-05'), C(-3550, '2026-11-08'),
      C(-4444, '2026-11-13'), C(-1800, '2026-11-15'), C(-6137, '2026-11-19'), C(-2780, '2026-11-21'), C(-999, '2026-11-26')];
    const r = run(orders, existing);
    const want = { W1: 'split-existing', W2: 'split-existing', W3: 'split-existing', W4: 'split-existing', W5: 'create', P1: 'split-existing', P2: 'split-existing',
      O1: 'split-existing', O2: 'split-existing', O3: 'split-existing', O4: 'split-existing', O5: 'split-existing', UC: 'blocked', UI: 'blocked', EBT: 'blocked', CASH: 'blocked', ZERO: 'blocked' };
    for (const [n, status] of Object.entries(want)) assert.equal(byNum(r, n).status, status, `${n}: ${st(r)}`);
  });

  test(`V3 (${name}): swapped charges: A (Nov 2) and B (Nov 5), $42, charges Nov 4 and Nov 5 => both blocked`, () => {
    const r = run([O('A', 'Nov 2, 2026', '4242', 4200), O('B', 'Nov 5, 2026', '4242', 4200)], [C(-4200, '2026-11-04'), C(-4200, '2026-11-05')]);
    assert.equal(byNum(r, 'A').status, 'blocked', st(r));
    assert.equal(byNum(r, 'B').status, 'blocked', st(r));
    assert.match(byNum(r, 'A').problems.join('\n'), /charges could be swapped between orders A, B; can't tell which/);
  });

  test(`V3 (${name}): weekly $42 orders each with its own charge still all split`, () => {
    const dates = [['Nov 2, 2026', '2026-11-04'], ['Nov 9, 2026', '2026-11-11'], ['Nov 16, 2026', '2026-11-18'], ['Nov 23, 2026', '2026-11-25']];
    const r = run(dates.map(([d], i) => O(`WK${i}`, d, '4242', 4200)), dates.map(([, c]) => C(-4200, c)));
    assert.ok(r.plans.every((p) => p.status === 'split-existing'), st(r));
  });

  test(`V3 (${name}): two $35.50 orders three days apart, charges one day later: unique assignment, both split`, () => {
    // B (Nov 5) cannot take A's Nov 3 charge (two days before its order is outside the window), so only one assignment exists.
    const r = run([O('A', 'Nov 2, 2026', '4242', 3550), O('B', 'Nov 5, 2026', '4242', 3550)], [C(-3550, '2026-11-03'), C(-3550, '2026-11-06')]);
    assert.equal(byNum(r, 'A').status, 'split-existing', st(r));
    assert.equal(byNum(r, 'B').status, 'split-existing', st(r));
  });

  test(`V3 (${name}): a three-order group with more than one assignment is blocked as a whole`, () => {
    const r = run([O('A', 'Nov 2, 2026', '4242', 4200), O('B', 'Nov 3, 2026', '4242', 4200), O('C', 'Nov 4, 2026', '4242', 4200)], [C(-4200, '2026-11-04'), C(-4200, '2026-11-05'), C(-4200, '2026-11-06')]);
    assert.ok(r.plans.every((p) => p.status === 'blocked'), st(r));
  });
}

// ---------- V4: delivery date; V5: documented piece vs the receipt's card ----------
test('V4: orderDates lists order, delivery and piece dates as YYYY-MM-DD', () => {
  assert.deepEqual(orderDates({ orderDate: 'Nov 2, 2026', deliveredDate: 'Nov 13, 2026', charges: [{ amount: 100, date: '2026-11-20' }, { amount: 200 }] }), ['2026-11-02', '2026-11-13', '2026-11-20']);
  assert.deepEqual(orderDates({ orderDate: 'Nov 2, 2026', deliveredDate: '' }), ['2026-11-02']);
  assert.deepEqual(orderDates({ orderDate: 'nonsense', deliveredDate: 'Nov 13, 2026', charges: [{ amount: 'abc' }] }), ['2026-11-13']);
  assert.deepEqual(orderDates(null), []);
});

for (const [name, PROFILE] of [['Walmart', WALMART], ['Target', TARGET]]) {
  const vcat = { tax: 'Sales Taxes', tip: 'Tip', fees: 'Delivery Fees', discounts: 'discounts' };
  const planner = makePlanner({ store: PROFILE, cat: vcat, cardAccounts: { 4242: 'Example Card' }, window: PROFILE.window ?? { before: 1, after: 7 }, noCardWindow: PROFILE.noCardWindow ?? { before: 0, after: 3 } });
  const accts = [{ id: 'U', name: 'Example Card' }, { id: 'K', name: 'Checking' }];
  const cats = Object.fromEntries(['Sales Taxes', 'Tip', 'Delivery Fees', 'discounts', 'Household'].map((n) => [n, { id: `c-${n}` }]));
  let k = 0;
  const C = (amount, date, account = 'U') => ({ id: `d${++k}`, account, date, amount, payee: 'p' });
  const O = (n, date, extra = {}) => ({ orderNumber: n, orderDate: date, orderTotal: '$20.00', tax: '$0.00', paymentSplit: 'Ending in 4242: $20.00', items: [{ usItemId: '20', productName: 'X', quantity: 1, price: '$20.00' }], ...extra });
  const run = (orders, existing) => planner.planOrders({ orders, itemMap: { 20: { note: 'Soap', category: 'Household' } }, existing, accounts: accts, catByName: cats, storePayee: { id: 'p' } });

  test(`V4 (${name}): a charge on the delivery date is a candidate: the order splits onto it`, () => {
    const r = run([O('A', 'Nov 2, 2026', { deliveredDate: 'Nov 13, 2026' })], [C(-2000, '2026-11-13')]);
    assert.equal(byNum(r, 'A').status, 'split-existing');
    assert.equal(byNum(r, 'A').matches[0].date, '2026-11-13');
  });

  test(`V4 (${name}): the create guard sees a delivery-date charge even in another account: not create`, () => {
    const r = run([O('A', 'Nov 2, 2026', { deliveredDate: 'Nov 13, 2026' })], [C(-2000, '2026-11-13', 'K')]);
    assert.equal(byNum(r, 'A').status, 'blocked');
    assert.match(byNum(r, 'A').problems.join('\n'), /not creating a possible duplicate/);
  });

  test(`V4 (${name}): the safety pass counts delivery dates: a flagged order delivered Nov 13 contests a Nov 13 charge`, () => {
    const x = O('X', 'Nov 2, 2026', { deliveredDate: 'Nov 13, 2026', check: 'export flag' });
    const r = run([x, O('Y', 'Nov 12, 2026')], [C(-2000, '2026-11-13')]);
    assert.notEqual(byNum(r, 'Y').status, 'split-existing');
  });

  test(`V5 (${name}): a documented piece naming a card the receipt was not paid with is blocked, not assigned`, () => {
    const o = (pieces, pay = 'Ending in 1111: $10.80') => ({ ...order('1', { pay }), charges: pieces });
    const B = txn(-1080, '2026-11-03', 'B'), A = txn(-1080, '2026-11-03', 'A');
    for (const pl of [plan, splan]) {
      const r = byNum(pl([o([{ amount: 1080, card: '2222', account: 'Card B' }])], [A, B]), '1');
      assert.equal(r.status, 'blocked');
      assert.equal(r.matches.length, 0);
      assert.match(r.problems.join('\n'), /documented charge names card 2222 but the receipt was paid with card 1111/);
      const two = byNum(pl([o([{ amount: 400, card: '2222', account: 'Card B' }, { amount: 680 }])], [txn(-400, '2026-11-03', 'B'), txn(-680, '2026-11-03', 'A')]), '1');
      assert.equal(two.matches.length, 0);
      // a piece naming only an account: must be the account of one of the receipt's cards
      assert.match(byNum(pl([o([{ amount: 1080, account: 'Card B' }])], [A, B]), '1').problems.join('\n'), /documented charge names account Card B but the receipt was paid with card 1111/);
      assert.equal(byNum(pl([o([{ amount: 1080, account: 'Card A' }])], [A, B]), '1').matches[0].account, 'A');
      assert.equal(byNum(pl([o([{ amount: 1080, card: '1111' }])], [A, B]), '1').matches[0].account, 'A');
    }
  });

  test(`V5 (${name}): an explicit multi-card receipt whose piece subtotals match its tenders stays allowed`, () => {
    const pay = 'Ending in 1111: $5.00; Ending in 2222: $5.80';
    const ok = ({ ...order('1', { pay }), charges: [{ amount: 500, card: '1111' }, { amount: 580, card: '2222' }] });
    const ex = [txn(-500, '2026-11-03', 'A'), txn(-580, '2026-11-03', 'B')];
    for (const pl of [plan, splan]) {
      const r = byNum(pl([ok], ex), '1');
      assert.equal(r.status, 'split-existing', r.problems.join());
      assert.equal(r.matches.length, 2);
      const bad = byNum(pl([{ ...ok, charges: [{ amount: 600, card: '1111' }, { amount: 480, card: '2222' }] }], [txn(-600, '2026-11-03', 'A'), txn(-480, '2026-11-03', 'B')]), '1');
      assert.equal(bad.matches.length, 0);
      assert.match(bad.problems.join('\n'), /documented charges on card 1111 add up to 6\.00 but the receipt paid 5\.00 with it/);
    }
  });
}
