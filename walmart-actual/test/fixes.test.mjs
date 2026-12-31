// Offline regressions: CLI parsing, the create guard and verify-before-match. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from '../lib/cli.mjs';
import { makePlanner } from '../lib/plan.mjs';
import { existingChargeForCreate } from '../lib/splits.mjs';
import WALMART from '../stores/walmart.mjs';
import COSTCO from '../stores/costco.mjs';
import { addDays } from '../lib/plan.mjs';

test('cli: missing, blank, flag-like, unknown, repeated and stray arguments are refused', () => {
  const base = ['--store', 'walmart', '--apply'];
  for (const bad of [['--only'], ['--only', ''], ['--only', '   '], ['--only', '--create'], ['--only=123'], ['--onyl', '123'],
    ['123'], ['--apply'], ['--only', '1', '--only', '2'], ['--orders'], ['--csv', '-x'], ['toString']]) {
    assert.throws(() => parseArgs([...base, ...bad]), undefined, bad.join(' '));
  }
  assert.deepEqual(parseArgs([...base, '--only', '123']), { apply: true, create: false, noCsv: false, store: 'walmart', only: '123' });
});

test('cli: a malformed command exits 2 before reading or connecting, both entry points', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-cli-'));
  const env = { PATH: process.env.PATH, HOME: home, WALMART_ACTUAL_LOG: path.join(home, 'log'), WALMART_ACTUAL_LOCK: path.join(home, 'lock') };
  for (const cmd of [['../orders2actual.mjs', '--store', 'walmart', '--apply', '--only'], ['../walmart2actual.mjs', '--apply', '--onyl', '1']]) {
    const r = spawnSync(process.execPath, [new URL(cmd[0], import.meta.url).pathname, ...cmd.slice(1)], { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /Nothing was read or changed/);
  }
  assert.deepEqual(fs.readdirSync(home), []);
  fs.rmSync(home, { recursive: true, force: true });
});

const accounts = [{ id: 'U', name: 'Example Card' }, { id: 'X', name: 'Checking' }];
const catByName = Object.fromEntries(['Sales Taxes', 'Tip', 'Delivery Fees', 'discounts', 'Food'].map((n) => [n, { id: `c-${n}` }]));
const itemMap = { 1: { note: 'Snack', category: 'Food' } };
const mk = (store) => makePlanner({ store, cat: { tax: 'Sales Taxes', tip: 'Tip', fees: 'Delivery Fees', discounts: 'discounts' }, cardAccounts: { 4242: 'Example Card' } });
const order = (over = {}) => ({ orderNumber: 'N1', orderDate: 'Nov 2, 2026', orderTotal: '$10.80', tax: '$0.80', paymentSplit: 'Ending in 4242: $10.80',
  items: [{ usItemId: '1', quantity: 1, price: '$10.00' }], ...over });
const txn = (id, amount, over = {}) => ({ id, account: 'U', date: '2026-11-03', amount, payee: 'p', ...over });
const run = (store, orders, existing, extra = {}) => mk(store).planOrders({ orders, itemMap, existing, accounts, catByName, storePayee: { id: 'p' }, ...extra }).plans[0];

for (const [name, store] of [['walmart', WALMART], ['costco', COSTCO]]) {
  test(`${name}: agreeing net, lines and tenders still match, including two charges`, () => {
    assert.equal(run(store, [order()], [txn('a', -1080)]).status, 'split-existing');
    const two = run(store, [order()], [txn('a', -500), txn('b', -580)]);
    assert.equal(two.status, 'split-existing', two.problems.join());
    assert.equal(two.matches.length, 2);
  });
  for (const [what, over, amount] of [
    ['order total', { orderTotal: '$12.00', paymentSplit: 'Ending in 4242: $12.00' }, -1080],
    ['lines', { items: [{ usItemId: '1', quantity: 1, price: '$9.00' }] }, -1080],
    ['tenders', { paymentSplit: 'Ending in 4242: $9.00' }, -1080],
  ]) {
    test(`${name}: disagreeing ${what} is never split or created, alone or in two charges`, () => {
      for (const pool of [[txn('a', amount)], [txn('a', -500), txn('b', -580)], []]) {
        const p = run(store, [order(over)], pool);
        assert.equal(p.status, 'blocked', what);
        assert.equal(p.matches.length, 0);
      }
    });
  }
  test(`${name}: a charge already split is still recognised when the export does not add up`, () => {
    assert.equal(run(store, [order({ items: [{ usItemId: '1', quantity: 1, price: '$9.00' }] })], [txn('a', -1080, { is_parent: true })]).status, 'already-split');
  });
}

test('create guard: same account and amount blocks a create for any payee; other accounts and owned charges do not', () => {
  const create = (allTxns, log) => run(WALMART, [order()], [], { allTxns, log });
  assert.equal(create([]).status, 'create');
  for (const payee of [undefined, null, 'somebody-else']) {
    const p = create([txn('z', -1080, { payee })]);
    assert.equal(p.status, 'blocked');
    assert.match(p.problems.join(), /another or blank payee/);
  }
  assert.equal(create([txn('z', -1080, { account: 'X' })]).status, 'create');
  assert.equal(create([txn('z', -1080, { date: '2026-12-20' })]).status, 'create');
  assert.equal(create([txn('z', -1080)], [{ parentId: 'z', store: 'walmart', order: 'OTHER', stage: 'done' }]).status, 'create');
  assert.equal(create([txn('z', -1080)], [{ parentId: 'z', store: 'walmart', order: 'OTHER', stage: 'done', undone: true }]).status, 'blocked');
});

test('create recheck: blank payee in the target account, on any order date', () => {
  const args = { amount: -1080, date: '2026-11-20', dates: ['2026-11-02', '2026-11-20'], accountId: 'U', window: { before: 1, after: 7 }, addDays, isStorePayee: (t) => t.payee === 'p' };
  const hit = (t, extra = {}) => existingChargeForCreate({ ...args, transactions: [t], ...extra });
  assert.ok(hit(txn('a', -1080, { payee: null })));
  assert.ok(hit(txn('a', -1080, { payee: 'p', account: 'X' })));
  assert.equal(hit(txn('a', -1080, { payee: null, account: 'X' })), null);
  assert.equal(hit(txn('a', -1080, { payee: null, date: '2026-11-12' })), null);
  assert.equal(hit(txn('a', -1080, { payee: null }), { ignoreIds: new Set(['a']) }), null);
});
