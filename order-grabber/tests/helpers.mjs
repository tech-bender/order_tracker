// Test helpers: run extension scripts in a sandbox with fake browser APIs. Synthetic data only.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

export const EXT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../extension');

// A fake clock: setTimeout(fn, ms) advances time by ms and runs fn soon, so 2-second waits are instant.
export function fakeTimers() {
  let now = Date.UTC(2026, 11, 13, 12);
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  }
  const setTimeout = (fn, ms = 0, ...args) => { now += Math.max(0, ms); const h = setImmediate(() => fn(...args)); return h; };
  const clearTimeout = (h) => clearImmediate(h);
  return { Date: FakeDate, setTimeout, clearTimeout, advance: (ms) => { now += ms; } };
}

// chrome.storage area kept in memory (values are deep-copied like the real one).
export function memArea(changes) {
  const data = {};
  const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  return {
    data,
    async get(keys) {
      if (keys == null) return copy(data);
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (k in data) out[k] = copy(data[k]);
      return out;
    },
    async set(obj) {
      await new Promise((r) => setImmediate(r)); // let other writers interleave, like the real API
      for (const [k, v] of Object.entries(obj)) { const old = data[k]; data[k] = copy(v); changes?.(k, old, data[k]); }
    },
    async remove(keys) {
      await new Promise((r) => setImmediate(r));
      for (const k of Array.isArray(keys) ? keys : [keys]) { const old = data[k]; delete data[k]; changes?.(k, old, undefined); }
    },
    async getBytesInUse() { return JSON.stringify(data).length; },
  };
}

// Run extension files in one sandbox sharing `globals`. Returns the sandbox.
export function load(files, globals = {}) {
  const ctx = vm.createContext({
    console, URL, URLSearchParams, AbortController, TextEncoder, TextDecoder, structuredClone,
    crypto: globalThis.crypto, setImmediate, clearImmediate, setTimeout, clearTimeout, Date, Math, JSON, Promise,
    ...globals,
  });
  ctx.globalThis = ctx;
  ctx.self = ctx;
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(EXT, f), 'utf8'), ctx, { filename: f });
  return ctx;
}
export const UTIL = ['providers/util.js'];
export const READERS = ['stores.js', 'providers/util.js', 'providers/target.js', 'providers/costco.js', 'providers/amazon.js'];

// ---------- synthetic fixtures (made-up numbers, no real orders) ----------
export const targetLine = (tcin, unit, qty = 1, extra = {}) => ({
  item: { tcin: String(tcin), description: `Thing ${tcin} &amp; more`, unit_price: unit }, quantity: qty, ...extra,
});
export const targetOnline = ({ id = '900000000001', date = '2026-11-02T15:00:00Z', lines, summary, payments } = {}) => ({
  order_number: id, order_date: date,
  packages: [{ order_lines: lines ?? [targetLine(1, 10), targetLine(2, 5.5, 2)] }],
  summary: summary ?? { grand_total: 22.08, total_taxes: 1.08, total_adjustments: 0, total_product_price: 21, total_shipping_charges: 0 },
  payments: payments ?? [{ payment_type: 'VISA', card_number: '************1111', amount: 22.08 }],
});
export const targetStore = ({ id = '1111-2222-3333-4444', date = '2026-11-03T18:00:00Z', lines, summary, payments } = {}) => ({
  store_receipt_id: id, order_date: date,
  packages: [{ order_lines: lines ?? [targetLine(3, '4.00'), targetLine(4, '6.00')] }],
  summary: summary ?? { grand_total: 10.8, total_taxes: 0.8, total_adjustments: 0, total_product_price: 10 },
  payments: payments ?? [{ payment_type: 'DEBIT', card_number: 'XXXX2222', amount: 10.8 }],
});
export const costcoReceipt = (over = {}) => ({
  warehouseNumber: 1, registerNumber: 2, transactionNumber: 3, transactionDate: '2026-10-30',
  warehouseName: 'TEST', transactionType: 'Sales', total: 33, taxes: 3,
  itemArray: [{ itemNumber: 11, itemDescription01: 'A', amount: 20, unit: 1 }, { itemNumber: 12, itemDescription01: 'B', amount: 10, unit: 2 }],
  tenderArray: [{ tenderDescription: 'VISA', displayAccountNumber: '************3333', amountTender: 33 }],
  ...over,
});
