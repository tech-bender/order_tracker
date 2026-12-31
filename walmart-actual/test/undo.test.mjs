import os from 'node:os';
// undo.mjs lists only finished changes and warns about unfinished ones. Runs a copy of the script
// in a temporary folder with a made-up change log; listing does not connect to the budget.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import {
  readLog, appendLog, acquireLock, latestByParent, unsettledPending, settlePending, pendingOutcome, undoEntry, UndoRefused,
  planSplitExisting, planCreate, describeOrdersFile, newerExports, abandonEntry, shouldSkipCreate, querySpan, reservedParents, existingChargeForCreate, queryDatesOf, isRealDay, checkUnsplit,
} from '../lib/splits.mjs';
import * as planLibForSpan from '../lib/plan.mjs';
import { renderDryRun, toCsv } from '../lib/render.mjs';
import { ownershipFromLog } from '../lib/plan.mjs';

const WORK = os.tmpdir();
fs.mkdirSync(WORK, { recursive: true });
const tmp = (n) => fs.mkdtempSync(path.join(WORK, `${n}-`));
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('undo lists finished runs only and notes interrupted ones', () => {
  const dir = tmp('undo');
  fs.cpSync(path.join(ROOT, 'undo.mjs'), path.join(dir, 'undo.mjs'));
  fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  const P = { account: 'acc', date: '2026-01-05', amount: -100, childIds: ['k'] };
  const log = [
    { run: 'old', order: '1', action: 'split', parentId: 'a' },                       // before stages existed
    { ...P, run: 'new', order: '2', action: 'split', parentId: 'b', stage: 'pending' },
    { run: 'new', order: '2', action: 'split', parentId: 'b', stage: 'done' },
    { ...P, run: 'new', order: '3', action: 'split', parentId: 'c', stage: 'pending' },     // interrupted
    { run: 'gone', order: '4', action: 'create', parentId: 'd', stage: 'done' },
    { run: 'gone', order: '4', action: 'create', parentId: 'd', stage: 'done', undone: 'x' },
  ];
  fs.writeFileSync(path.join(dir, 'changes-log.jsonl'), log.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const out = execFileSync('node', ['undo.mjs'], { cwd: dir, env: { ...process.env, WALMART_ACTUAL_LOG: path.join(dir, 'changes-log.jsonl'), WALMART_ACTUAL_LOCK: path.join(dir, '.apply.lock') } }).toString();
  assert.match(out, /1 change\(s\) from an interrupted run/);
  assert.match(out, /^old {2}\(1 changes\)$/m);
  assert.match(out, /^new {2}\(1 changes\)$/m);
  assert.doesNotMatch(out, /gone/);
});

// ---------- fake budget ----------
// rows: parent transactions by id; getTransactions returns those on the given account/date.
function fakeApi(rows) {
  const sent = [];
  return {
    sent, rows,
    getAccounts: async () => [...new Set(rows.map((r) => r.account))].map((id) => ({ id })),
    getTransactions: async (account, from, to) => rows.filter((r) => r.account === account && r.date >= from && r.date <= to),
    internal: { send: async (_k, payload) => sent.push(payload) },
  };
}
const splits = [{ amount: -600, categoryId: 'cat-a' }, { amount: -400, categoryId: 'cat-b' }];
const charge = { id: 'p1', account: 'acc', date: '2026-01-05', amount: -1000, payee: 'pay', category: null, cleared: true };
// the parent as it looks in Actual after the split was written
const splitRow = (entry, over = {}) => ({
  ...charge, is_parent: true, payee: null,
  subtransactions: entry.children.map((c) => ({ id: c.id, amount: c.amount, category: c.category })), ...over,
});

test('lock: second holder is refused, release frees it, a crashed holder is reported not removed', async () => {
  const lock = path.join(tmp('lock'), '.apply.lock');
  const release = acquireLock(lock);
  assert.throws(() => acquireLock(lock), /another --apply or undo seems to be running.*Held by pid \d+ \(still running\)/);
  release();
  assert.ok(!fs.existsSync(lock));
  const r2 = acquireLock(lock); r2(); // reusable
  // a lock left behind by a process that is gone (kill -9): refused, says not running, file kept
  const dead = spawn('node', ['-e', '0']); await new Promise((r) => dead.on('exit', r));
  fs.writeFileSync(lock, `${dead.pid} 2026-01-01T00:00:00.000Z\n`);
  assert.throws(() => acquireLock(lock), /not running - a crashed run left it/);
  assert.ok(fs.existsSync(lock));
});

test('lock: two real processes - one wins, the other is refused; lock removed on exit', async () => {
  const lock = path.join(tmp('lock2'), '.apply.lock');
  const code = `import { acquireLock } from '${path.join(ROOT, 'lib/splits.mjs')}';
    try { const r = acquireLock(process.argv[1]); console.log('GOT'); setTimeout(() => { r(); }, 1500); } catch (e) { console.log('REFUSED'); }`;
  const run = () => new Promise((res) => {
    const c = spawn('node', ['--input-type=module', '-e', code, lock]);
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.on('exit', () => res(out.trim()));
  });
  const first = run();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await run(), 'REFUSED');
  assert.equal(await first, 'GOT');
  assert.ok(!fs.existsSync(lock));
});

test('log: torn last line is reported and ignored; append starts a fresh line; file is not rewritten', () => {
  const file = path.join(tmp('log'), 'changes-log.jsonl');
  const good = JSON.stringify({ run: 'r', order: '1', action: 'split', parentId: 'a', stage: 'done' });
  fs.writeFileSync(file, good + '\n{"run":"r","order":"2","act');
  const before = fs.readFileSync(file, 'utf8');
  const { entries, bad } = readLog(file);
  assert.equal(entries.length, 1);
  assert.deepEqual(bad.map((b) => b.line), [2]);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'reading never rewrites');
  appendLog({ run: 'r', order: '3', action: 'split', parentId: 'c', stage: 'done' }, file);
  const again = readLog(file);
  assert.equal(again.entries.length, 2, 'the new entry is not glued to the torn text');
  assert.equal(again.bad.length, 1);
  assert.ok(fs.readFileSync(file, 'utf8').startsWith(before), 'append only');
});

test('undo.mjs listing survives a torn last line and warns', () => {
  const dir = tmp('torn');
  fs.cpSync(path.join(ROOT, 'undo.mjs'), path.join(dir, 'undo.mjs'));
  fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  const log = path.join(dir, 'changes-log.jsonl');
  fs.writeFileSync(log, JSON.stringify({ run: 'r1', order: '1', action: 'split', parentId: 'a', stage: 'done' }) + '\n{"run":"r2","ord');
  const out = execFileSync('node', ['undo.mjs'], { cwd: dir, env: { ...process.env, WALMART_ACTUAL_LOG: log, WALMART_ACTUAL_LOCK: path.join(dir, '.l') } }).toString();
  assert.match(out, /1 unreadable line\(s\).*ignored/);
  assert.match(out, /^r1 {2}\(1 changes\)$/m);
});

test('markers: done, undone, re-applied is owned again; undone alone is not; undo listing agrees', () => {
  const E = (o) => ({ run: 'r', order: '7', action: 'split', parentId: 'x', ...o });
  assert.ok(!ownershipFromLog([E({ stage: 'done' }), E({ stage: 'done', undone: 't' })]).has('x'));
  assert.ok(ownershipFromLog([E({ stage: 'done' }), E({ stage: 'done', undone: 't' }), E({ run: 'r2', stage: 'pending' }), E({ run: 'r2', stage: 'done' })]).has('x'));
  // undo.mjs lists the re-applied change (latest entry) under its new run
  const dir = tmp('redo');
  fs.cpSync(path.join(ROOT, 'undo.mjs'), path.join(dir, 'undo.mjs'));
  fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  const log = path.join(dir, 'changes-log.jsonl');
  const lines = [E({ stage: 'done' }), E({ stage: 'done', undone: 't' }), E({ run: 'r2', stage: 'pending', account: 'a', date: '2026-01-01', amount: -1, childIds: [] }), E({ run: 'r2', stage: 'done' })];
  fs.writeFileSync(log, lines.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const out = execFileSync('node', ['undo.mjs'], { cwd: dir, env: { ...process.env, WALMART_ACTUAL_LOG: log, WALMART_ACTUAL_LOCK: path.join(dir, '.l') } }).toString();
  assert.match(out, /^r2 {2}\(1 changes\)$/m);
  assert.doesNotMatch(out, /^r {2}/m);
  assert.doesNotMatch(out, /interrupted/);
});

test('pendingOutcome: done only when children match logged amounts and categories', async () => {
  const { entry } = planSplitExisting(charge, 'pay', splits);
  assert.equal(await pendingOutcome(fakeApi([splitRow(entry)]), entry), 'done');
  assert.equal(await pendingOutcome(fakeApi([{ ...charge }]), entry), 'not-applied');
  assert.equal(await pendingOutcome(fakeApi([]), entry), 'unclear');
  // same ids, one amount edited (sum kept equal)
  const edited = splitRow(entry); edited.subtransactions[0].amount = -500; edited.subtransactions[1].amount = -500;
  assert.equal(await pendingOutcome(fakeApi([edited]), entry), 'unclear');
  // same ids and amounts, a category changed
  const recat = splitRow(entry); recat.subtransactions[1].category = 'other';
  assert.equal(await pendingOutcome(fakeApi([recat]), entry), 'unclear');
  // extra child
  const extra = splitRow(entry); extra.subtransactions.push({ id: 'zz', amount: 0, category: null });
  assert.equal(await pendingOutcome(fakeApi([extra]), entry), 'unclear');
  // create: parent missing -> not applied; children wrong -> unclear
  const { entry: ce } = planCreate({ accountId: 'acc', date: '2026-01-05', amount: -1000 }, 'pay', splits);
  const created = { id: ce.parentId, account: 'acc', date: '2026-01-05', amount: -1000, is_parent: true, subtransactions: ce.children.map((c) => ({ ...c })) };
  assert.equal(await pendingOutcome(fakeApi([]), ce), 'not-applied');
  assert.equal(await pendingOutcome(fakeApi([created]), ce), 'done');
  assert.equal(await pendingOutcome(fakeApi([{ ...created, subtransactions: created.subtransactions.slice(1) }]), ce), 'unclear');
});

test('unclear pending: reported, its order is returned to block --apply; clear outcomes are recorded only with apply', async () => {
  const a = planSplitExisting(charge, 'pay', splits).entry;
  const b = planSplitExisting({ ...charge, id: 'p2' }, 'pay', splits).entry;
  const c = planSplitExisting({ ...charge, id: 'p3' }, 'pay', splits).entry;
  const rows = [splitRow(a), { ...charge, id: 'p2' } /* not applied */, { ...splitRow(c, { id: 'p3' }), subtransactions: [] } /* unclear */];
  const pend = [{ ...a, order: '1', stage: 'pending' }, { ...b, order: '2', stage: 'pending' }, { ...c, order: '3', stage: 'pending' }];
  const said = [], appended = [];
  const dry = await settlePending(fakeApi(rows), pend, { apply: false, append: (e) => appended.push(e), say: (m) => said.push(m) });
  assert.deepEqual([...dry], ['3']);
  assert.equal(appended.length, 0);
  assert.match(said.join('\n'), /BLOCKED for --apply: order\(s\) 3/);
  const live = await settlePending(fakeApi(rows), pend, { apply: true, append: (e) => appended.push(e), say: () => {} });
  assert.deepEqual([...live], ['3']);
  assert.deepEqual(appended.map((e) => `${e.order}:${e.stage}`), ['1:done', '2:abandoned']);
});

test('unsettledPending: latest entry per parent decides', () => {
  const E = (o) => ({ run: 'r', order: '1', action: 'split', parentId: 'x', ...o });
  assert.equal(unsettledPending([E({ stage: 'pending' })]).length, 1);
  assert.equal(unsettledPending([E({ stage: 'pending' }), E({ stage: 'done' })]).length, 0);
  // a later run's pending on the same parent is open even though an earlier run finished it
  assert.equal(unsettledPending([E({ stage: 'done' }), E({ stage: 'done', undone: 't' }), E({ run: 'r2', stage: 'pending' })]).length, 1);
  assert.equal(latestByParent([E({ stage: 'pending' }), E({ stage: 'done' })]).get('x').stage, 'done');
});

test('undoEntry: refuses when the parent no longer carries exactly the logged children', async () => {
  const { entry } = planSplitExisting(charge, 'pay', splits);
  const ok = fakeApi([splitRow(entry)]);
  await undoEntry(ok, { ...entry, before: { payee: 'pay', category: null } });
  assert.equal(ok.sent.length, 1);
  assert.equal(ok.sent[0].deleted.length, 2);
  const refuse = async (row, re) => {
    const api = fakeApi(row ? [row] : []);
    await assert.rejects(() => undoEntry(api, entry), (e) => e instanceof UndoRefused && re.test(e.message));
    assert.equal(api.sent.length, 0, 'nothing written when refused');
  };
  const edited = splitRow(entry); edited.subtransactions[0].amount = -100; edited.subtransactions[1].amount = -900;
  await refuse(edited, /split 1 is -100/);
  const extra = splitRow(entry); extra.subtransactions.push({ id: 'new', amount: 0, category: null });
  await refuse(extra, /3 splits, expected 2/);
  const gone = splitRow(entry); gone.subtransactions = gone.subtransactions.slice(1);
  await refuse(gone, /missing/);
  await refuse(null, /parent not found/);
  await refuse({ ...splitRow(entry), amount: -1200 }, /parent amount/);
  // create entries too
  const { entry: ce } = planCreate({ accountId: 'acc', date: '2026-01-05', amount: -1000 }, 'pay', splits);
  const row = { id: ce.parentId, account: 'acc', date: '2026-01-05', amount: -1000, is_parent: true, subtransactions: ce.children.map((c) => ({ ...c })) };
  const capi = fakeApi([row]); await undoEntry(capi, ce);
  assert.equal(capi.sent[0].deleted.length, 3);
  const bad = fakeApi([{ ...row, subtransactions: [...row.subtransactions, { id: 'q', amount: 0 }] }]);
  await assert.rejects(() => undoEntry(bad, ce), UndoRefused);
});

test('undoEntry: older log entries without child detail are checked by ids and sum', async () => {
  const { entry } = planSplitExisting(charge, 'pay', splits);
  const old = { ...entry, before: { payee: 'pay', category: null } }; delete old.children;
  const api = fakeApi([splitRow(entry)]);
  await undoEntry(api, old);
  assert.equal(api.sent.length, 1);
});

test('orders file: path/count/span shown; newer "(N)" export and Downloads copy are found', () => {
  const home = tmp('home'); fs.mkdirSync(path.join(home, 'Downloads'));
  const f = path.join(home, 'Target_Orders.json'); fs.writeFileSync(f, '[]');
  const old = new Date(Date.now() - 86400000); fs.utimesSync(f, old, old);
  assert.deepEqual(newerExports(f, home), []);
  fs.writeFileSync(path.join(home, 'Downloads', 'Target_Orders (2).json'), '[]');
  fs.writeFileSync(path.join(home, 'Downloads', 'Target_Orders (x).json'), '[]');
  fs.writeFileSync(path.join(home, 'Target_Orders (3).json'), '[]');
  fs.writeFileSync(path.join(home, 'Downloads', 'Walmart_Orders (2).json'), '[]');
  assert.deepEqual(newerExports(f, home).map((x) => path.relative(home, x)).sort(), ['Downloads/Target_Orders (2).json', 'Target_Orders (3).json']);
  const txt = describeOrdersFile(f, [1, 2], ['2026-01-01', '2026-02-02']);
  assert.match(txt, /Target_Orders\.json/);
  assert.match(txt, /2 order\(s\), 2026-01-01 to 2026-02-02/);
});

// ---------- round 2 ----------
test('recovery: a pending create that exists on another date is unclear, never absent', async () => {
  const { entry: ce } = planCreate({ accountId: 'acc', date: '2026-01-05', amount: -1000 }, 'pay', splits);
  const moved = { id: ce.parentId, account: 'acc', date: '2026-01-09', amount: -1000, is_parent: true, subtransactions: ce.children.map((c) => ({ ...c })) };
  const api = fakeApi([moved]); api.getAccounts = async () => [{ id: 'acc' }, { id: 'acc2' }];
  assert.equal(await pendingOutcome(api, ce), 'unclear');
  // moved to another account
  const other = fakeApi([{ ...moved, account: 'acc2' }]); other.getAccounts = api.getAccounts;
  assert.equal(await pendingOutcome(other, ce), 'unclear');
  // only a child id survives somewhere
  const kid = fakeApi([{ id: 'zzz', account: 'acc', date: '2026-02-01', amount: -1, subtransactions: [{ id: ce.childIds[0] }] }]);
  assert.equal(await pendingOutcome(kid, ce), 'unclear');
  // truly nowhere: not applied
  const none = fakeApi([{ id: 'unrelated', account: 'acc', date: '2026-01-05', amount: -1000 }]); none.getAccounts = api.getAccounts;
  assert.equal(await pendingOutcome(none, ce), 'not-applied');
});

test('log: an interior unreadable line is flagged (with its line number); a torn final line is not', () => {
  const dir = tmp('interior');
  const file = path.join(dir, 'changes-log.jsonl');
  const g = (n) => JSON.stringify({ run: 'r', order: n, action: 'split', parentId: `p${n}`, stage: 'done' });
  fs.writeFileSync(file, `${g(1)}\n{broken\n${g(3)}\n{"torn":`);
  const r = readLog(file);
  assert.deepEqual(r.bad.map((b) => b.line), [2, 4]);
  assert.deepEqual(r.interior.map((b) => b.line), [2]);
  // torn final line only: nothing interior; stays that way after an append acknowledges it
  const f2 = path.join(dir, 'two.jsonl'); fs.writeFileSync(f2, `${g(1)}\n{"torn":`);
  assert.equal(readLog(f2).interior.length, 0);
  appendLog({ run: 'r', order: '9', action: 'split', parentId: 'p9', stage: 'pending', account: 'a', date: '2026-01-01', amount: -1, childIds: [] }, f2);
  const after = readLog(f2);
  assert.equal(after.interior.length, 0, 'acknowledged torn line does not block later runs');
  assert.deepEqual(after.entries.map((e) => e.parentId), ['p1', 'p9'], 'the acknowledgement note is not a change');
  // undo.mjs --run refuses to act on a log with an interior bad line, naming it
  const u = tmp('undo-int');
  fs.cpSync(path.join(ROOT, 'undo.mjs'), path.join(u, 'undo.mjs'));
  fs.cpSync(path.join(ROOT, 'lib'), path.join(u, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(u, 'node_modules'));
  const env = { ...process.env, WALMART_ACTUAL_LOG: file, WALMART_ACTUAL_LOCK: path.join(u, '.l') };
  assert.throws(() => execFileSync('node', ['undo.mjs', '--run', 'r'], { cwd: u, env, stdio: 'pipe' }), (e) => /MIDDLE of .*line 2/.test(String(e.stderr)));
  assert.ok(!fs.existsSync(path.join(u, '.l')), 'lock released');
});

test('abandon: needs "yes"; appends an abandoned entry, never rewrites; resolves the pending block', async () => {
  const file = path.join(tmp('abandon'), 'changes-log.jsonl');
  const { entry } = planSplitExisting(charge, 'pay', splits);
  appendLog({ run: 'r1', store: 'walmart', order: '5', ...entry, stage: 'pending' }, file);
  const before = fs.readFileSync(file, 'utf8');
  const said = [];
  assert.equal(await abandonEntry({ file, parentId: 'p1', ask: async () => 'y', say: (m) => said.push(m) }), false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.match(said.join('\n'), /order #5 split 2026-01-05 -10\.00/);
  assert.equal(await abandonEntry({ file, parentId: 'p1', ask: async () => ' yes\n', say: () => {} }), true);
  const now = fs.readFileSync(file, 'utf8');
  assert.ok(now.startsWith(before), 'append only');
  const { entries } = readLog(file);
  const last = entries.at(-1);
  assert.equal(last.stage, 'abandoned');
  assert.equal(last.reason, 'abandoned by user');
  assert.equal(last.parentId, 'p1');
  assert.ok(last.run && last.ts && last.order === '5');
  assert.equal(last.abandonedRun, 'r1', 'original run id kept');
  assert.equal(unsettledPending(entries).length, 0);
  assert.ok(!ownershipFromLog(entries).has('p1'));
  // an unclear pending that was abandoned no longer blocks its order
  const blocked = await settlePending(fakeApi([]), unsettledPending(readLog(file).entries), { apply: true, append: () => {}, say: () => {} });
  assert.equal(blocked.size, 0);
  // refuses things that are not pending, and unknown ids
  await assert.rejects(() => abandonEntry({ file, parentId: 'p1', ask: async () => 'yes' }), /nothing to abandon/);
  await assert.rejects(() => abandonEntry({ file, parentId: 'nope', ask: async () => 'yes' }), /no entry/);
});

test('undo.mjs --abandon: reads the answer from stdin, takes the shared lock', () => {
  const dir = tmp('abandon-cli');
  fs.cpSync(path.join(ROOT, 'undo.mjs'), path.join(dir, 'undo.mjs'));
  fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  const log = path.join(dir, 'changes-log.jsonl'); const lock = path.join(dir, '.l');
  const { entry } = planSplitExisting(charge, 'pay', splits);
  appendLog({ run: 'r1', store: 'walmart', order: '5', ...entry, stage: 'pending' }, log);
  const env = { ...process.env, WALMART_ACTUAL_LOG: log, WALMART_ACTUAL_LOCK: lock };
  fs.writeFileSync(lock, `${process.pid} 2026-01-01T00:00:00.000Z\n`);
  assert.throws(() => execFileSync('node', ['undo.mjs', '--abandon', 'p1'], { cwd: dir, env, input: 'yes\n', stdio: 'pipe' }), (e) => /another --apply or undo/.test(String(e.stderr)));
  assert.equal(readLog(log).entries.length, 1);
  fs.rmSync(lock);
  const out = execFileSync('node', ['undo.mjs', '--abandon', 'p1'], { cwd: dir, env, input: 'yes\n' }).toString();
  assert.match(out, /Recorded: p1 abandoned/);
  assert.equal(readLog(log).entries.at(-1).stage, 'abandoned');
  assert.ok(!fs.existsSync(lock));
});

// ---------- renderer (what orders2actual.mjs prints and writes) ----------
const mkPlan = (over) => ({ order: { orderNumber: 'N1', orderTotal: '$10.80', paymentSplit: 'Ending in 1111: $10.80' }, orderDate: '2026-11-02', problems: [], review: [], warnings: [], matches: [], status: 'blocked', splits: [], sum: 0, ...over });
const rctx = { storeLabel: 'Target', create: false, txnLabel: (t) => `${t.date} Card A ${(t.amount / 100).toFixed(2)}`, accountName: () => 'Card A', payeeName: () => undefined };

test('render: unmapped-card blocked order, formula-like names, warnings; exact console lines and CSV', () => {
  const t = { date: '2026-11-03', account: 'A', amount: -1080 };
  const blocked = mkPlan({ order: { orderNumber: 'B1', orderTotal: '$5.00', paymentSplit: 'Ending in 9999: $5.00' }, problems: ['no account mapped for card 9999', 'no account mapped for card 9999'] });
  const ok = mkPlan({
    status: 'split-existing', matches: [t], parts: [{ txn: t, splits: [], done: false }], warnings: ['2 other unclaimed Target charge(s)'], review: ['check qty'],
    splits: [
      { amount: -300, category: 'Food', note: '=HYPERLINK("x")' }, { amount: -200, category: 'Food', note: '+1' },
      { amount: -100, category: 'Food', note: '@SUM' }, { amount: -50, category: 'Food', note: '\tTab' },
      { amount: -430, category: 'Food', note: '-5 off, "quoted"' }, { amount: 0, category: 'Food', note: 'plain' },
    ], sum: -1080,
  });
  ok.parts[0].splits = ok.splits;
  const r = renderDryRun([blocked, ok], [{ date: '2026-11-09', account: 'A', amount: -77, payee: 'p' }], rctx);
  assert.deepEqual(r.lines, [
    '\n#B1  ordered 2026-11-02  total $5.00  Ending in 9999: $5.00',
    '  => BLOCKED - needs a decision',
    '     ! no account mapped for card 9999',
    '           0.00  = splits total',
    '\n#N1  ordered 2026-11-02  total $10.80  Ending in 1111: $10.80',
    '  => SPLIT existing transaction  [matches 2026-11-03 Card A -10.80]',
    '     ~ warning: 2 other unclaimed Target charge(s)',
    '     ? review: check qty',
    '          -3.00  Food             =HYPERLINK("x")',
    '          -2.00  Food             +1',
    '          -1.00  Food             @SUM',
    '          -0.50  Food             \tTab',
    '          -4.30  Food             -5 off, "quoted"',
    '           0.00  Food             plain',
    '         -10.80  = splits total',
    '\nTarget transactions in Actual in this date range with no matching order:',
    '  2026-11-09 Card A -0.77 (split)',
    '\nSummary: {"blocked":1,"split-existing":1}',
  ]);
  assert.equal(toCsv(r.rows), [
    '"order_number","order_date","status","txn_date","account","category","notes","amount"',
    '"N1","2026-11-02","split-existing","2026-11-03","Card A","Food","\'=HYPERLINK(""x"")","-3.00"',
    '"N1","2026-11-02","split-existing","2026-11-03","Card A","Food","\'+1","-2.00"',
    '"N1","2026-11-02","split-existing","2026-11-03","Card A","Food","\'@SUM","-1.00"',
    '"N1","2026-11-02","split-existing","2026-11-03","Card A","Food","\'\tTab","-0.50"',
    '"N1","2026-11-02","split-existing","2026-11-03","Card A","Food","\'-5 off, ""quoted""","-4.30"',
    '"N1","2026-11-02","split-existing","2026-11-03","Card A","Food","plain","0.00"',
    '',
  ].join('\n'));
});

// ---------- round 3 ----------
test('recovery: an incomplete lookup is unclear, never absent', async () => {
  const { entry: ce } = planCreate({ accountId: 'acc', date: '2026-01-05', amount: -1000 }, 'pay', splits);
  const base = () => fakeApi([{ id: 'other', account: 'acc', date: '2026-01-05', amount: -5 }]);
  // account enumeration fails
  const a1 = base(); a1.getAccounts = async () => { throw new Error('boom'); };
  assert.equal(await pendingOutcome(a1, ce), 'unclear');
  // no way to list accounts at all
  const a2 = base(); delete a2.getAccounts;
  assert.equal(await pendingOutcome(a2, ce), 'unclear');
  // one account cannot be read
  const a3 = base(); a3.getAccounts = async () => [{ id: 'acc' }, { id: 'bad' }];
  const get = a3.getTransactions;
  a3.getTransactions = async (acc, f, t) => { if (acc === 'bad' && f === '1970-01-01') throw new Error('unreadable'); return get(acc, f, t); };
  assert.equal(await pendingOutcome(a3, ce), 'unclear');
  // complete lookup, moved parent in another account -> unclear; nothing anywhere -> not-applied
  const moved = { id: ce.parentId, account: 'acc2', date: '2026-02-02', amount: -1000, is_parent: true, subtransactions: [] };
  const a4 = fakeApi([moved, { id: 'x', account: 'acc', date: '2026-01-05', amount: -1 }]);
  assert.equal(await pendingOutcome(a4, ce), 'unclear');
  assert.equal(await pendingOutcome(base(), ce), 'not-applied');
});

const goodDone = { run: 'r', store: 'walmart', order: '1', action: 'split', parentId: 'p1', stage: 'done' };
const goodPending = { run: 'r', store: 'walmart', order: '2', action: 'split', parentId: 'p2', stage: 'pending', account: 'a', date: '2026-01-01', amount: -1, childIds: ['k'] };

test('log: a torn final line that ENDS with a newline is acknowledged on append (never becomes interior)', () => {
  const file = path.join(tmp('torn-nl'), 'changes-log.jsonl');
  fs.writeFileSync(file, JSON.stringify(goodDone) + '\n{"run":"r","ord\n');
  assert.equal(readLog(file).interior.length, 0);
  appendLog(goodPending, file);
  appendLog({ ...goodPending, order: '3', parentId: 'p3' }, file);
  const r = readLog(file);
  assert.equal(r.interior.length, 0);
  assert.equal(r.bad.length, 1);
  assert.deepEqual(r.entries.map((e) => e.parentId), ['p1', 'p2', 'p3']);
  // trailing blank lines after the torn line are still "final"
  const f2 = path.join(path.dirname(file), 'blank.jsonl');
  fs.writeFileSync(f2, JSON.stringify(goodDone) + '\n{"torn"\n\n\n');
  assert.equal(readLog(f2).interior.length, 0);
  appendLog(goodPending, f2);
  assert.equal(readLog(f2).interior.length, 0);
  // a valid last line without newline gets a newline only, no acknowledgement note
  const f3 = path.join(path.dirname(file), 'nonl.jsonl');
  fs.writeFileSync(f3, JSON.stringify(goodDone));
  appendLog(goodPending, f3);
  assert.ok(!fs.readFileSync(f3, 'utf8').includes('acknowledgesTornLine'));
  assert.equal(readLog(f3).entries.length, 2);
});

test('log: valid JSON without the fields its stage needs is malformed (interior blocks, final tolerated)', () => {
  const dir = tmp('shape');
  const bads = [
    { stage: 'done', order: '1', action: 'split' },                       // no parentId
    { stage: 'done', parentId: 'x', action: 'split' },                    // no order
    { stage: 'done', parentId: 'x', order: '1' },                         // no action
    { stage: 'done', parentId: 'x', order: '1', action: 'delete' },       // unknown action
    { stage: 'weird', parentId: 'x', order: '1', action: 'split' },       // unknown stage
    { ...goodPending, childIds: undefined },                              // pending without children
    { ...goodPending, amount: '-1' },                                     // pending, amount not a number
    [1, 2], 42, null,
  ];
  for (const [i, b] of bads.entries()) {
    const f = path.join(dir, `b${i}.jsonl`);
    fs.writeFileSync(f, `${JSON.stringify(goodDone)}\n${JSON.stringify(b)}\n${JSON.stringify(goodPending)}\n`);
    const r = readLog(f);
    assert.deepEqual(r.interior.map((x) => x.line), [2], `case ${i} interior`);
    assert.equal(r.entries.length, 2);
    // as the final line it is tolerated, and acknowledged by the next append
    const g = path.join(dir, `f${i}.jsonl`);
    fs.writeFileSync(g, `${JSON.stringify(goodDone)}\n${JSON.stringify(b)}\n`);
    assert.equal(readLog(g).interior.length, 0, `case ${i} final`);
    appendLog(goodPending, g);
    assert.equal(readLog(g).interior.length, 0, `case ${i} after append`);
  }
  // shapes this code writes (and older finished entries without stage or child detail) are accepted
  const f = path.join(dir, 'good.jsonl');
  const { entry } = planSplitExisting(charge, 'pay', splits);
  const { entry: ce } = planCreate({ accountId: 'acc', date: '2026-01-05', amount: -1000 }, 'pay', splits);
  const lines = [{ run: 'r', order: '1', ...entry, stage: 'pending' }, { run: 'r', order: '1', ...entry, stage: 'done' }, { run: 'r', order: '2', ...ce, stage: 'done' },
    { run: 'r', order: '1', ...entry, stage: 'done', undone: 't' }, { run: 'old', order: '9', action: 'split', parentId: 'o', account: 'a', date: '2025-01-01', amount: 1, childIds: [] }];
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  assert.equal(readLog(f).bad.length, 0);
  assert.equal(readLog(f).entries.length, 5);
});

test('undoEntry: an entry lacking the fields undo needs is refused, not crashed on', async () => {
  const api = fakeApi([]);
  await assert.rejects(() => undoEntry(api, { run: 'old', order: '9', action: 'split', parentId: 'o' }), UndoRefused);
  assert.equal(api.sent.length, 0);
});

// ---------- round 4: order-identity check before a create ----------
test('shouldSkipCreate: same run, log done, undone/abandoned latest, other order', () => {
  const { entry } = planCreate({ accountId: 'acc', date: '2026-01-05', amount: -1000 }, 'pay', splits);
  const C = (o) => ({ run: 'r', store: 'walmart', order: '77', ...entry, ...o });
  // created earlier in this run
  assert.equal(shouldSkipCreate({ orderId: 77, createdThisRun: new Set(['77']), logEntries: [] }).skip, true);
  // the log has it done (pending then done)
  const done = shouldSkipCreate({ orderId: '77', store: 'walmart', logEntries: [C({ stage: 'pending' }), C({ stage: 'done' })] });
  assert.equal(done.skip, true);
  assert.match(done.reason, /already logged as created/);
  // older entry without stage counts as done
  assert.equal(shouldSkipCreate({ orderId: '77', logEntries: [C({})] }).skip, true);
  // undone or abandoned as the latest entry: not skipped
  assert.equal(shouldSkipCreate({ orderId: '77', logEntries: [C({ stage: 'done' }), C({ stage: 'done', undone: 't' })] }).skip, false);
  assert.equal(shouldSkipCreate({ orderId: '77', logEntries: [C({ stage: 'pending' }), C({ stage: 'abandoned' })] }).skip, false);
  // done, undone, created again -> skipped again
  assert.equal(shouldSkipCreate({ orderId: '77', logEntries: [C({ stage: 'done' }), C({ stage: 'done', undone: 't' }), C({ run: 'r2', stage: 'done' })] }).skip, true);
  // a different order, a split of the same order number, or another store: not skipped
  assert.equal(shouldSkipCreate({ orderId: '78', createdThisRun: new Set(['77']), logEntries: [C({ stage: 'done' })] }).skip, false);
  // a finished, not-undone SPLIT of the same order also blocks a create; undone/abandoned does not
  const sp = shouldSkipCreate({ orderId: '77', logEntries: [C({ stage: 'done', action: 'split' })] });
  assert.equal(sp.skip, true);
  assert.match(sp.reason, /logged as split/);
  assert.equal(shouldSkipCreate({ orderId: '77', logEntries: [C({ stage: 'done', action: 'split' }), C({ stage: 'done', action: 'split', undone: 't' })] }).skip, false);
  // logged as created but the transaction was deleted by hand: still skipped (undo clears the entry)
  assert.equal(shouldSkipCreate({ orderId: '77', logEntries: [C({ stage: 'done' })] }).skip, true);
  assert.equal(shouldSkipCreate({ orderId: '77', store: 'target', logEntries: [C({ stage: 'done' })] }).skip, false);
});

// ---------- round 4: U3 / U4 / U5 ----------
test('querySpan: a charge piece dated outside the order dates extends the span (plus window)', () => {
  const w = { before: 1, after: 7 };
  const { addDays, chargePieceDates } = planLibForSpan;
  const o = { orderDate: '2026-03-10', charges: [{ amount: 500, date: '2026-03-10' }, { amount: 600, date: '2026-04-02' }] };
  assert.deepEqual(chargePieceDates(o), ['2026-03-10', '2026-04-02']);
  assert.deepEqual(querySpan({ orderDates: ['2026-03-10'], pieceDates: chargePieceDates(o), window: w, addDays }), { from: '2026-03-09', to: '2026-04-09' });
  assert.deepEqual(querySpan({ orderDates: ['2026-03-10'], pieceDates: [], window: w, addDays }), { from: '2026-03-09', to: '2026-03-17' });
  // a piece before the first order date moves `from`
  assert.equal(querySpan({ orderDates: ['2026-03-10'], pieceDates: ['2026-02-20'], window: w, addDays }).from, '2026-02-19');
  assert.equal(querySpan({ orderDates: [], pieceDates: [], window: w, addDays }), null);
});

test('pendingOutcome: the first lookup failing is unclear (no throw), also for splits', async () => {
  const { entry } = planSplitExisting(charge, 'pay', splits);
  const { entry: ce } = planCreate({ accountId: 'acc', date: '2026-01-05', amount: -1000 }, 'pay', splits);
  const api = fakeApi([]); api.getTransactions = async () => { throw new Error('db down'); };
  assert.equal(await pendingOutcome(api, entry), 'unclear');
  assert.equal(await pendingOutcome(api, ce), 'unclear');
});

test('log shape: field types are checked per record', () => {
  const dir = tmp('types');
  const base = { run: 'r', order: '1', action: 'split', parentId: 'p', stage: 'pending', account: 'a', date: '2026-01-01', amount: -5, childIds: ['k'] };
  const cases = {
    'date format': { ...base, date: '01/02/2026' }, 'date not text': { ...base, date: 20260101 },
    'empty child id': { ...base, childIds: ['k', ''] }, 'child id not text': { ...base, childIds: [7] },
    'float amount': { ...base, amount: -1.5 }, 'string amount': { ...base, amount: '-5' },
    'empty account': { ...base, account: '' }, 'account not text': { ...base, account: 3 },
    'parentId number': { ...base, parentId: 5 },
    // legacy finished entries are type-checked where the fields exist
    'legacy bad date': { run: 'o', order: '9', action: 'split', parentId: 'o', date: 'x' },
    'legacy bad amount': { run: 'o', order: '9', action: 'split', parentId: 'o', amount: 'x' },
  };
  for (const [name, rec] of Object.entries(cases)) {
    const f = path.join(dir, `${name.replace(/\W/g, '_')}.jsonl`);
    fs.writeFileSync(f, `${JSON.stringify(goodDone)}\n${JSON.stringify(rec)}\n${JSON.stringify(goodDone)}\n`);
    assert.deepEqual(readLog(f).interior.map((b) => b.line), [2], name);
  }
  const ok = path.join(dir, 'ok.jsonl');
  fs.writeFileSync(ok, [base, { ...base, stage: 'done' }, { run: 'o', order: '9', action: 'split', parentId: 'o' }, { run: 'o', order: '9', action: 'create', parentId: 'o2', account: 'a', date: '2026-01-01', amount: 100, childIds: [] }].map((x) => JSON.stringify(x)).join('\n') + '\n');
  assert.equal(readLog(ok).bad.length, 0);
});

test('log: an acknowledgement note counts only for the unreadable line right before it', () => {
  const dir = tmp('ack');
  const note = (n) => JSON.stringify({ stage: 'note', acknowledgesTornLine: n });
  const wr = (name, lines) => { const f = path.join(dir, name); fs.writeFileSync(f, lines.join('\n') + '\n'); return f; };
  const G = JSON.stringify(goodDone), P = JSON.stringify(goodPending);
  // proper: bad line 2, note on 3 naming 2
  assert.equal(readLog(wr('ok', [G, '{torn', note(2), P, G])).interior.length, 0);
  // note names a different (earlier, bad) line: the interior bad line stays blocking and the note is itself bad
  const far = readLog(wr('far', ['{torn1', G, '{torn2', note(1), P]));
  assert.deepEqual(far.interior.map((b) => b.line), [1, 3, 4], 'torn1 not acknowledged by a distant note; the misplaced note is itself malformed, so torn2 is unacknowledged too');
  // note after a GOOD line
  const good = readLog(wr('good', [G, note(1), P]));
  assert.deepEqual(good.interior.map((b) => b.line), [2]);
  // note naming a line that does not exist
  assert.equal(readLog(wr('none', ['{torn', note(9), P])).interior.length >= 1, true);
  // blank lines between the torn line and its note are fine
  assert.equal(readLog(wr('blank', [G, '{torn', '', note(2), P])).interior.length, 0);
});

// ---------- round 5 ----------
test('reservedParents: pending (unsettled) entries reserve their charge; settled ones do not', () => {
  const E = (o) => ({ ...goodPending, ...o });
  const entries = [
    E({ parentId: 'a', order: '1' }),                                                       // pending only -> reserved
    E({ parentId: 'b', order: '2' }), E({ parentId: 'b', order: '2', stage: 'done' }),      // done
    E({ parentId: 'c', order: '3' }), E({ parentId: 'c', order: '3', stage: 'abandoned' }), // abandoned
    { ...goodDone, parentId: 'd', order: '4' }, { ...goodDone, parentId: 'd', order: '4', undone: 't' }, // undone
    E({ parentId: 'e', order: '5' }), E({ parentId: 'e', order: '5', stage: 'abandoned' }), E({ parentId: 'e', order: '5', run: 'r2' }), // pending again
  ];
  assert.deepEqual(reservedParents(entries), [{ parentId: 'a', order: '1' }, { parentId: 'e', order: '5' }]);
  assert.deepEqual(reservedParents([]), []);
});

test('existingChargeForCreate: a same-amount store charge in the window blocks the create', () => {
  const addDays = planLibForSpan.addDays;
  const w = { before: 1, after: 7 };
  const t = (o) => ({ id: 'x', date: '2026-03-12', amount: -1000, ...o });
  const run = (txns, extra = {}) => existingChargeForCreate({ transactions: txns, amount: -1000, date: '2026-03-10', window: w, addDays, ...extra });
  assert.equal(run([t({ id: 'hit' })]).id, 'hit');
  assert.equal(run([t({ amount: -999 })]), null);
  assert.equal(run([t({ date: '2026-03-20' })]), null);               // outside the window
  assert.equal(run([t({ date: '2026-03-09' })]).date, '2026-03-09'); // window edge, before
  assert.equal(run([t({ is_child: true })]), null);
  assert.equal(run([t({ id: 'mine' })], { ignoreIds: new Set(['mine']) }), null);
  assert.equal(run([t({ payee: 'other' })], { isStorePayee: (x) => x.payee === 'store' }), null);
  assert.equal(run([t({ payee: 'store' })], { isStorePayee: (x) => x.payee === 'store' }).payee, 'store');
});

test('queryDatesOf: delivery and piece dates are included (fallback reader and planner helper)', () => {
  const { toISO, chargePieceDates } = planLibForSpan;
  const o = { orderDate: 'Nov 2, 2026', deliveredDate: 'Nov 13, 2026', charges: [{ amount: 500, date: '2026-11-20' }, { amount: 500 }] };
  assert.deepEqual(queryDatesOf(o, { toISO, chargePieceDates }).sort(), ['2026-11-02', '2026-11-13', '2026-11-20']);
  assert.deepEqual(queryDatesOf({ orderDate: 'Nov 2, 2026' }, { toISO, chargePieceDates }), ['2026-11-02']);
  assert.deepEqual(queryDatesOf(o, { toISO, chargePieceDates, orderDates: () => ['X'] }), ['X']);
});

test('checkUnsplit: a payee edited since the dry run is refused', async () => {
  const fine = fakeApi([{ ...charge }]);
  await checkUnsplit(fine, charge);
  const edited = fakeApi([{ ...charge, payee: 'someone-else' }]);
  await assert.rejects(() => checkUnsplit(edited, charge), /changed payee/);
  await assert.rejects(() => checkUnsplit(fakeApi([{ ...charge, payee: null }]), charge), /changed payee/);
});

test('log shape V6: real calendar dates only, unique child ids; legacy stage-less records stay valid', () => {
  assert.ok(isRealDay('2026-02-28') && isRealDay('2028-02-29'));
  for (const d of ['2026-02-31', '2026-13-01', '2026-00-10', '2027-02-29', '2026-04-31', '26-01-01']) assert.equal(isRealDay(d), false, d);
  const dir = tmp('v6');
  const G = JSON.stringify(goodDone);
  const wr = (n, rec) => { const f = path.join(dir, n); fs.writeFileSync(f, `${G}\n${JSON.stringify(rec)}\n${G}\n`); return readLog(f); };
  assert.deepEqual(wr('feb31', { ...goodPending, date: '2026-02-31' }).interior.map((b) => b.line), [2]);
  assert.deepEqual(wr('dup', { ...goodPending, childIds: ['k', 'k'] }).interior.map((b) => b.line), [2]);
  assert.match(wr('dup2', { ...goodPending, childIds: ['k', 'k'] }).bad[0].why, /not unique/);
  assert.equal(wr('okdup', { ...goodPending, childIds: ['k', 'm'] }).bad.length, 0);
  assert.equal(wr('legacy', { run: 'o', order: '9', action: 'split', parentId: 'o' }).bad.length, 0);
  assert.equal(wr('legacy2', { run: 'o', order: '9', action: 'split', parentId: 'o', date: '2026-02-30' }).bad.length, 1);
});
