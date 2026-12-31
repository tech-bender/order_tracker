// Store order export JSON -> Actual Budget split transactions.
//
//   node orders2actual.mjs --store S                   dry run: report + CSV, no writes
//   node orders2actual.mjs --store S --apply --only N  back up, then split/create just order N
//   node orders2actual.mjs --store S --apply           back up, then apply every ready order
//   add --create to also create transactions for orders not yet entered in Actual
//   --orders <file> to use a different export (default: the store profile's file in ~)
//   --csv <file> to write the dry-run CSV elsewhere, --no-csv to skip it
//
// Matching rules live in lib/plan.mjs (ties, shared charges and unclear payments are BLOCKED).
// --apply is staged: each change is logged as "pending" before it is written and "done" after it
// is verified, so an interrupted run can be checked and resumed. Only one --apply at a time.
//
// S is a profile in stores/ (stores/walmart.mjs, ...). walmart2actual.mjs is the same
// as --store walmart.
//
// order-overrides.json adds lines the export is missing, e.g. delivery fees:
//   { "<orderNumber>": { "extraLines": [ { "note": "...", "amount": "-6.99", "category": "..." } ] } }
// (category defaults to CAT.fees)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, cents, PROJECT_DIR } from './lib/actual.mjs';
import {
  planSplitExisting, planCreate, send, checkUnsplit, verifySplit, settlePending, shouldSkipCreate, querySpan, reservedParents, existingChargeForCreate, queryDatesOf,
  readLog, describeBadLines, describeInterior, appendLog as appendLogTo, unsettledPending, acquireLock, describeOrdersFile, newerExports, LOG_FILE, LOCK_FILE,
} from './lib/splits.mjs';
import { backup } from './lib/backup.mjs';
import { renderDryRun, toCsv } from './lib/render.mjs';
import { makePlanner, toISO, addDays, chargePieceDates } from './lib/plan.mjs';
import * as planLib from './lib/plan.mjs';
import { parseArgs } from './lib/cli.mjs';

let args;
try { args = parseArgs(process.argv.slice(2)); } catch (e) {
  console.error(`${e.message}. Nothing was read or changed.`);
  process.exit(2);
}
const APPLY = args.apply;
const CREATE = args.create;
const ONLY = args.only;
const STORE_ID = args.store;
if (!/^[a-z]+$/.test(STORE_ID ?? '') || !fs.existsSync(path.join(PROJECT_DIR, 'stores', `${STORE_ID}.mjs`))) {
  const known = fs.readdirSync(path.join(PROJECT_DIR, 'stores')).map((f) => f.replace(/\.mjs$/, '')).join(', ');
  console.error(`--store <name> is required. Known stores: ${known}`);
  process.exit(2);
}
const STORE = (await import(`./stores/${STORE_ID}.mjs`)).default;
const ORDERS_FILE = args.orders ?? path.join(os.homedir(), STORE.ordersFile);
const ITEM_MAP = path.join(PROJECT_DIR, STORE.itemMapFile);
const OVERRIDES = path.join(PROJECT_DIR, STORE.overridesFile);
const CSV_OUT = args.noCsv ? null : (args.csv ?? path.join(PROJECT_DIR, STORE.csvFile));

const cardMap = path.join(PROJECT_DIR, 'card-accounts.json');
const CARD_ACCOUNTS = fs.existsSync(cardMap) ? JSON.parse(fs.readFileSync(cardMap, 'utf8')) : {};
const CAT = { tax: 'Sales Taxes', tip: 'Tip', fees: 'Delivery Fees', discounts: 'discounts' };
const planner = makePlanner({
  store: STORE, cat: CAT, cardAccounts: CARD_ACCOUNTS,
  window: STORE.window ?? { before: 1, after: 7 },          // charge date vs order date, in days
  noCardWindow: STORE.noCardWindow ?? { before: 0, after: 3 }, // tighter for orders without card digits
  maxPieces: 3,                                             // most charges one order may be split into
});

// ---------- input ----------
const readJson = (file, what) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${what} ${file}: ${e.code === 'ENOENT' ? 'not found' : e.message}`); }
};
const orders = readJson(ORDERS_FILE, 'orders file');
if (!Array.isArray(orders)) throw new Error(`orders file ${ORDERS_FILE} is not a list of orders`);
const foreign = orders.filter((o) => o?.store && o.store !== STORE.id).length;
if (foreign) throw new Error(`${foreign} order(s) in ${ORDERS_FILE} are from another store; export one store per file`);
let itemMap = {};
if (fs.existsSync(ITEM_MAP)) itemMap = readJson(ITEM_MAP, 'item map');
else console.log(`Note: no item map yet (${ITEM_MAP}); every item will show as unmapped.`);
const overrides = fs.existsSync(OVERRIDES) ? readJson(OVERRIDES, 'overrides') : {};
const logEntries = () => readLog(LOG_FILE).entries;
const appendLog = (e) => appendLogTo(e, LOG_FILE);

const dates = orders.map((o) => toISO(o?.orderDate)).filter(Boolean).sort();
if (!dates.length) throw new Error(`no order in ${ORDERS_FILE} has a usable date`);
console.log(describeOrdersFile(ORDERS_FILE, orders, dates));
for (const f of newerExports(ORDERS_FILE)) console.log(`  WARNING: a newer export exists: ${f} - is ${ORDERS_FILE} the one you meant?`);

// One --apply at a time against this budget. The lock is taken BEFORE anything is read from
// Actual or planned, so two runs cannot plan from the same state.
const releaseLock = APPLY ? acquireLock(LOCK_FILE) : () => {};
try {
// First log read, under the lock. An unreadable line in the middle may have hidden a change.
const firstRead = readLog(LOG_FILE);
if (firstRead.bad.length) console.log(describeBadLines(firstRead.bad, LOG_FILE));
if (APPLY && firstRead.interior.length) throw new Error(describeInterior(firstRead.interior, LOG_FILE));

const api = await connect();
try {
  const accounts = await api.getAccounts();
  const acctById = Object.fromEntries(accounts.map((a) => [a.id, a]));
  const cats = await api.getCategories();
  const catByName = Object.fromEntries(cats.map((c) => [c.name, c]));
  const payees = await api.getPayees();
  const payeeById = Object.fromEntries(payees.map((p) => [p.id, p]));
  const storePayee = payees.find((p) => p.name === STORE.payeeName);
  if (!storePayee) console.log(`Note: payee "${STORE.payeeName}" is not in Actual; existing charges can still be split, but new transactions can't be created.`);

  const w = STORE.window ?? { before: 1, after: 7 };
  // Every order date AND every documented charge-piece date, so a piece outside the order dates is still fetched.
  const pieceDates = orders.flatMap((o) => queryDatesOf(o, { toISO, chargePieceDates, orderDates: planLib.orderDates }));
  const { from, to } = querySpan({ orderDates: dates, pieceDates, window: w, addDays });
  const existing = [];
  const allTxns = []; // every payee: the create guard must see blank and unrecognized ones too
  for (const a of accounts) {
    for (const t of await api.getTransactions(a.id, from, to)) {
      allTxns.push(t);
      const names = [t.payee, ...(t.subtransactions ?? []).map((s) => s.payee)].map((id) => payeeById[id]?.name ?? '');
      if (names.some((n) => STORE.payeeRe.test(n))) existing.push(t);
    }
  }

  // Changes logged as pending with no outcome (an earlier --apply was interrupted).
  // The latest log entry per parentId decides: a pending entry that nothing later settled.
  const pending = unsettledPending(logEntries());
  const unclearOrders = await settlePending(api, pending, { apply: APPLY, append: appendLog, say: console.log });

  const txnLabel = (t) => `${t.date} ${acctById[t.account]?.name ?? '?'} ${cents(t.amount)}`;
  const { plans, leftovers } = planner.planOrders({
    orders, itemMap, overrides, existing, allTxns, accounts, catByName, log: logEntries(), reservedParentIds: reservedParents(logEntries()), storePayee, label: txnLabel,
  });

  // ---------- report ----------
  const report = renderDryRun(plans, leftovers, {
    storeLabel: STORE.label, create: CREATE, txnLabel,
    accountName: (id) => acctById[id]?.name, payeeName: (id) => payeeById[id]?.name,
  });
  for (const line of report.lines) console.log(line);
  if (CSV_OUT) {
    // Formula-safe text cells; see lib/render.mjs.
    fs.writeFileSync(CSV_OUT, toCsv(report.rows));
    console.log(`CSV written: ${CSV_OUT}`);
  }

  // ---------- apply ----------
  if (!APPLY) {
    console.log('\nDry run only - nothing was written to Actual.');
  } else {
    const ready = plans.filter((p) => (p.status === 'split-existing' || (CREATE && p.status === 'create'))
      && (ONLY === undefined || String(p.order.orderNumber) === ONLY));
    const heldBack = ready.filter((p) => unclearOrders.has(String(p.order.orderNumber)));
    for (const p of heldBack) console.log(`  NOT applying #${p.order.orderNumber}: an earlier interrupted change to it is unclear (see above); check it in Actual first.`);
    const todo = ready.filter((p) => !heldBack.includes(p));
    if (ONLY && heldBack.length && !todo.length) throw new Error(`order ${ONLY} has an unclear interrupted change; check it in Actual first`);
    if (ONLY && !todo.length) throw new Error(`order ${ONLY} is not ready to apply (see report above)`);
    if (!todo.length) {
      console.log('\nNothing to apply.');
    } else {
      {
        const bk = backup();
        console.log(`\nBackup OK: ${bk.dest}\n  ${bk.files.join('\n  ')}`);
        const run = new Date().toISOString();
        const createdThisRun = new Set();
        let skippedCreates = 0;
        for (const p of todo) {
          const jobs = p.status === 'split-existing'
            ? p.parts.filter((part) => !part.done).map((part) => ({ part, target: part.txn.amount }))
            : [{ part: null, target: p.target }];
          for (const { part, target } of jobs) {
            const splits = part ? part.splits : p.splits;
            if (!part) {
              // Never create a second transaction for an order that already has one.
              const chk = shouldSkipCreate({ orderId: p.order.orderNumber, store: STORE.id, createdThisRun, logEntries: logEntries() });
              if (chk.skip) { skippedCreates++; console.log(`  skipped create #${p.order.orderNumber}: ${chk.reason}`); continue; }
              // Re-query Actual: did a same-amount charge from this store appear since the dry run?
              const fresh = [];
              const span = querySpan({ orderDates: [...p.dates, p.date], window: w, addDays });
              for (const a of accounts) fresh.push(...await api.getTransactions(a.id, span.from, span.to));
              // Only charges a finished change gave to ANOTHER order are set aside (not undone, pending or abandoned ones).
              const owned = new Set([...planLib.ownershipFromLog(logEntries())]
                .filter(([, o]) => !(o.store === STORE.id && o.order === String(p.order.orderNumber))).map(([id]) => id));
              const hit = existingChargeForCreate({
                transactions: fresh, amount: target, date: p.date, dates: [...p.dates, p.date], accountId: p.account.id, window: w, addDays, ignoreIds: owned,
                isStorePayee: (t) => [t.payee, ...(t.subtransactions ?? []).map((x) => x.payee)].some((id) => STORE.payeeRe.test(payeeById[id]?.name ?? '')),
              });
              if (hit) { skippedCreates++; console.log(`  skipped create #${p.order.orderNumber}: a ${cents(hit.amount)} charge that could be this order now exists (${txnLabel(hit)}); re-run the dry run`); continue; }
            }
            if (part) await checkUnsplit(api, part.txn);
            if (part && !(part.txn.payee ?? storePayee?.id)) throw new Error(`#${p.order.orderNumber}: charge has no payee and "${STORE.payeeName}" is not in Actual`);
            const { entry, payload } = part
              ? planSplitExisting(part.txn, part.txn.payee ?? storePayee?.id, splits)
              : planCreate({ accountId: p.account.id, date: p.date, amount: target }, storePayee.id, splits);
            const base = { run, store: STORE.id, order: String(p.order.orderNumber), ...entry };
            appendLog({ ...base, stage: 'pending' });
            await send(api, payload);
            await verifySplit(api, entry, target, splits);
            appendLog({ ...base, stage: 'done' });
            if (!part) createdThisRun.add(String(p.order.orderNumber));
            console.log(`  ${entry.action === 'split' ? 'split  ' : 'created'} #${p.order.orderNumber} ${entry.date} ${cents(target)} (${splits.length} lines) - verified`);
          }
        }
        if (skippedCreates) console.log(`${skippedCreates} create(s) skipped: the order already has a created transaction.`);
        await api.sync();
        console.log(`Synced to server. Change log: ${LOG_FILE} (run ${run}); undo with: node undo.mjs --run ${run}`);
      }
    }
  }
} finally {
  await api.shutdown();
}
} finally {
  releaseLock();
}
