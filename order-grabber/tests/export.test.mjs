import os from 'node:os';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { load, READERS, targetOnline, targetStore } from './helpers.mjs';

const ctx = load([...READERS, 'lib/export.js']);
const X = ctx.OG_EXPORT;
const T = ctx.OG_PROVIDERS.target;
const orders = [
  T.normalize(targetOnline()),
  T.normalizeStore(targetStore()),
  { ...T.normalize(targetOnline({ id: '900000000009' })), items: [{ usItemId: '1', productName: '=HYPERLINK("http://x")', quantity: 1, price: '$21.00' }],
    paymentSplit: '@SUM(A1)', orderTotal: '$22.08' },
];

test('orders table has one row per order with tip in its own column', () => {
  const rows = X.orderRows(orders);
  assert.equal(rows.length, 3);
  assert.equal(X.ORDER_HEADERS[9], 'Tip');
  const sum = rows.reduce((a, r) => a + r[11], 0);
  assert.equal(Math.round(sum * 100), 2208 + 1080 + 2208); // order totals add up without repeats
});

test('items table: one row per item, linked by order number', () => {
  const rows = X.itemRows(orders);
  assert.equal(rows.length, 5);
  assert.ok(rows.every((r) => typeof r[2] === 'string' && r[2].length));
});

test('CSV neutralizes formula-like text, keeps negative numbers numeric, keeps ids as text', () => {
  assert.equal(X.csvCell('=1+1'), "'=1+1");
  assert.equal(X.csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(X.csvCell('-x'), "'-x");
  assert.equal(X.csvCell(-12.5), '-12.5');
  const csv = X.toItemsCSV(orders);
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/x""\)"/);
  assert.match(X.toOrdersCSV(orders), /'@SUM\(A1\)/);
});

test('XML text: drops control characters and lone surrogates, protects _xHHHH_, caps length', () => {
  assert.equal(X.xmlText('a\u0001b\uD800c￾d'), 'abcd');
  assert.equal(X.xmlText('_x000D_'), '_x005F_x000D_');
  assert.equal(X.xmlText('x'.repeat(40000)).length, 32767);
});

test('XLSX: valid zip and XML, and LibreOffice reads the same numbers', () => {
  const WORK = os.tmpdir();
  fs.mkdirSync(WORK, { recursive: true });
  const dir = fs.mkdtempSync(path.join(WORK, 'og-xlsx-'));
  try {
  const file = path.join(dir, 'orders.xlsx');
  const evil = { ...orders[0], orderNumber: '900000000010', items: [{ usItemId: '1', productName: 'bad \u0001 char \uD800 _x0041_ <tag>&', quantity: 1, price: '$21.00' }] };
  fs.writeFileSync(file, Buffer.from(X.toXLSX([...orders, evil])));
  const py = `
import sys, zipfile, xml.etree.ElementTree as ET
z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
for n in z.namelist(): ET.fromstring(z.read(n))
print(len(z.namelist()))`;
  assert.equal(execFileSync('python3', ['-I', '-c', py, file]).toString().trim(), '7');
  let soffice = true;
  try { execFileSync('which', ['soffice']); } catch { soffice = false; }
  if (!soffice) return;
  execFileSync('soffice', ['--headless', '--convert-to', 'csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,true,false,false,-1', '--outdir', dir, file], { stdio: 'ignore', timeout: 120000, env: { ...process.env, HOME: dir } });
  const sheets = fs.readdirSync(dir).filter((f) => f.endsWith('.csv')).sort();
  assert.ok(sheets.length >= 1, 'LibreOffice produced no CSV');
  const ordersCsv = fs.readFileSync(path.join(dir, sheets.find((s) => /Orders/.test(s)) ?? sheets[0]), 'utf8');
  assert.match(ordersCsv, /Order total/);
  assert.match(ordersCsv, /900000000001/);
  assert.match(ordersCsv, /2026-11-02/);         // real date cell, shown with the date format
  assert.match(ordersCsv, /,900000000001,2026-11-02,\$21\.00,\$1\.08,/); // money cells, shown with the money format
  const itemsCsv = sheets.find((s) => /Items/.test(s));
  if (itemsCsv) assert.match(fs.readFileSync(path.join(dir, itemsCsv), 'utf8'), /bad  char  _x0041_ <tag>&/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('CSV IDs stay text: leading apostrophe (same method as the formula guard) on digit-led or formula-like IDs', () => {
  assert.equal(X.csvId('00123'), "'00123");
  assert.equal(X.csvId('900000000000888'), "'900000000000888");
  assert.equal(X.csvId('-5'), "'-5");
  assert.equal(X.csvId('=A1'), "'=A1");
  assert.equal(X.csvId('ABC-1'), 'ABC-1');
  const rows = X.toOrdersCSV(orders).split('\r\n');
  assert.match(rows[1], /^target,store,'\d/);
  const items = X.toItemsCSV(orders).split('\r\n');
  assert.match(items[1], /,'\d+,/); // order number cell
  // prices, dates and quantities are not touched
  assert.ok(!/'\d{4}-\d\d-\d\d/.test(items[1]));
});

test('item export keeps quantity 0 as 0; missing quantity is 1', () => {
  const mk = (q) => ({ ...orders[0], items: [{ usItemId: '9', productName: 'x', quantity: q, price: '$0.00' }] });
  assert.equal(X.itemRows([mk(0)])[0][6], 0);
  assert.equal(X.itemRows([mk('0')])[0][6], 0);
  assert.equal(X.itemRows([mk(undefined)])[0][6], 1);
  assert.equal(X.itemRows([mk(3)])[0][6], 3);
  assert.equal(X.itemRows([mk(-1)])[0][6], -1);
});

test('selection pruning drops rows that no longer exist; hidden-selected count', () => {
  const picked = new Set(['target:1', 'target:2', 'costco:3']);
  assert.equal(X.pruneSelection(picked, new Set(['target:1', 'costco:3'])), 1);
  assert.deepEqual([...picked].sort(), ['costco:3', 'target:1']);
  assert.equal(X.hiddenPickedCount(picked, new Set(['target:1'])), 1);
  assert.equal(X.hiddenPickedCount(picked, new Set(['target:1', 'costco:3'])), 0);
});
