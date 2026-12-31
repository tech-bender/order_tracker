// Split / create / undo helpers. These mirror what Actual's UI does when you split a
// transaction: the parent loses its payee and category, children carry the payee,
// inherit account/date/cleared, and are sorted -1, -2, ...
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
// Locations of the change log and the apply/undo lock. Tests redirect them with these variables.
export const LOG_FILE = process.env.WALMART_ACTUAL_LOG || path.join(ROOT, 'changes-log.jsonl');
export const LOCK_FILE = process.env.WALMART_ACTUAL_LOCK || path.join(ROOT, '.apply.lock');

export function makeChildren(parent, payeeId, splits) {
  return splits.map((s, i) => ({
    id: randomUUID(),
    parent_id: parent.id,
    is_child: true,
    account: parent.account,
    date: parent.date,
    cleared: parent.cleared ?? false,
    reconciled: parent.reconciled ?? false,
    starting_balance_flag: false,
    sort_order: -(i + 1),
    payee: payeeId,
    amount: s.amount,
    category: s.categoryId,
    notes: s.note ?? null,
  }));
}

// What the log remembers about each child, so a later check can compare amounts and categories.
const logChild = (k) => ({ id: k.id, amount: k.amount, category: k.category });

// Staged changes: plan* builds the change with all ids decided up front, so the change log can
// record it as "pending" BEFORE anything is written, and a rerun can tell what happened.
export function planSplitExisting(txn, payeeId, splits) {
  const kids = makeChildren(txn, payeeId, splits);
  return {
    entry: {
      action: 'split', parentId: txn.id, account: txn.account, date: txn.date, amount: txn.amount,
      childIds: kids.map((k) => k.id),
      children: kids.map(logChild),
      before: { payee: txn.payee ?? null, category: txn.category ?? null },
    },
    payload: { updated: [{ id: txn.id, is_parent: true, payee: null, category: null }], added: kids },
  };
}

export function planCreate({ accountId, date, amount, cleared = false }, payeeId, splits) {
  const parent = {
    id: randomUUID(), account: accountId, date, amount,
    payee: null, category: null, notes: null, is_parent: true, cleared,
  };
  const kids = makeChildren(parent, payeeId, splits);
  return {
    entry: { action: 'create', parentId: parent.id, account: accountId, date, amount, childIds: kids.map((k) => k.id), children: kids.map(logChild) },
    payload: { added: [parent, ...kids] },
  };
}

export const send = (api, payload) => api.internal.send('transactions-batch-update', payload);

// Kept for older callers.
export async function splitExisting(api, txn, payeeId, splits) {
  const { entry, payload } = planSplitExisting(txn, payeeId, splits);
  await send(api, payload);
  return entry;
}
export async function createSplit(api, opts, payeeId, splits) {
  const { entry, payload } = planCreate(opts, payeeId, splits);
  await send(api, payload);
  return entry;
}

const readParent = async (api, account, date, id) => (await api.getTransactions(account, date, date)).find((r) => r.id === id);

// Right before splitting: the charge must still exist, unchanged and not split.
export async function checkUnsplit(api, txn) {
  const t = await readParent(api, txn.account, txn.date, txn.id);
  if (!t) throw new Error(`charge ${txn.id} is gone (deleted or its date changed) since the dry run`);
  if (t.is_parent) throw new Error(`charge ${txn.id} was split by someone else since the dry run`);
  if (t.amount !== txn.amount) throw new Error(`charge ${txn.id} changed amount since the dry run (${t.amount} vs ${txn.amount})`);
  if ((t.payee ?? null) !== (txn.payee ?? null)) throw new Error(`charge ${txn.id} changed payee since the dry run (${t.payee ?? 'none'} vs ${txn.payee ?? 'none'})`);
}

// Problems with a parent compared to the split that was written: the same child ids (and no
// others), each with the expected amount and category when known, summing to the parent.
function splitProblems(t, entry, expectedAmount, splits) {
  const problems = [];
  if (!t) return ['parent not found'];
  const subs = t.subtransactions ?? [];
  if (!t.is_parent) problems.push('parent not marked as split');
  if (t.error) problems.push(`split error ${JSON.stringify(t.error)}`);
  if (t.amount !== expectedAmount) problems.push(`parent amount ${t.amount} != ${expectedAmount}`);
  const byId = new Map(subs.map((s) => [s.id, s]));
  if (subs.length !== entry.childIds.length) problems.push(`${subs.length} splits, expected ${entry.childIds.length}`);
  entry.childIds.forEach((id, i) => {
    const s = byId.get(id);
    const want = Array.isArray(splits) ? splits[i] : null;
    if (!s) problems.push(`split ${i + 1} missing`);
    else if (want && (s.amount !== want.amount || s.category !== want.categoryId)) problems.push(`split ${i + 1} is ${s.amount}/${s.category}, expected ${want.amount}/${want.categoryId}`);
  });
  const sum = subs.reduce((a, s) => a + s.amount, 0);
  if (sum !== t.amount) problems.push(`splits sum ${sum} != parent ${t.amount}`);
  return problems;
}

// Splits as logged (older log entries have none: then only ids and the sum are checked).
const loggedSplits = (entry) => (Array.isArray(entry.children) && entry.children.length === entry.childIds.length
  ? entry.children.map((c) => ({ amount: c.amount, categoryId: c.category })) : null);

// Re-read the transaction and confirm it is exactly the split that was written.
export async function verifySplit(api, entry, expectedAmount, splits) {
  const t = await readParent(api, entry.account, entry.date, entry.parentId);
  const problems = splitProblems(t, entry, expectedAmount, splits);
  if (problems.length) throw new Error(`verify ${entry.parentId}: ${problems.join('; ')}`);
}

// Is the logged parent, or one of its logged children, anywhere in the budget (any account, any date)?
// Throws if the lookup cannot be completed (accounts not listable, any account not readable):
// an incomplete search must never be read as "absent".
async function existsElsewhere(api, entry) {
  if (typeof api.getAccounts !== 'function') throw new Error('cannot list accounts');
  const accounts = [...new Set([entry.account, ...(await api.getAccounts()).map((a) => a.id)])];
  const ids = new Set([entry.parentId, ...(entry.childIds ?? [])]);
  for (const a of accounts) {
    for (const r of await api.getTransactions(a, '1970-01-01', '2999-12-31')) {
      if (ids.has(r.id) || (r.subtransactions ?? []).some((c) => ids.has(c.id))) return true;
    }
  }
  return false;
}

// For a change logged as pending with no outcome: what does the budget show now?
//   'done'        - the split/creation is there with the logged child ids, amounts and categories
//   'not-applied' - nothing was written
//   'unclear'     - something else; needs a person to look
export async function pendingOutcome(api, entry) {
  let t;
  try { t = await readParent(api, entry.account, entry.date, entry.parentId); } catch { return 'unclear'; } // cannot even look: never guess
  if (entry.action === 'create') {
    // Not on the logged date: absent only if it is nowhere else either. A parent (or any of the
    // logged children) found on another date or account means it moved: someone has to look.
    if (!t) {
      try { return (await existsElsewhere(api, entry)) ? 'unclear' : 'not-applied'; } catch { return 'unclear'; }
    }
  } else {
    if (!t) return 'unclear';
    if (!t.is_parent) return 'not-applied';
  }
  return splitProblems(t, entry, entry.amount, loggedSplits(entry)).length ? 'unclear' : 'done';
}

// Checks every unsettled pending entry against the budget and prints what it found. With
// apply, records 'done' / 'abandoned' outcomes. Returns the set of order numbers whose pending
// change is 'unclear': those orders must not be applied.
export async function settlePending(api, pending, { apply, append, say = () => {} }) {
  const unclearOrders = new Set();
  if (!pending.length) return unclearOrders;
  say(`\n${pending.length} change(s) from an interrupted --apply:`);
  for (const e of pending) {
    const outcome = await pendingOutcome(api, e);
    say(`  #${e.order} ${e.action} ${e.date}: ${outcome}`);
    if (outcome === 'unclear') unclearOrders.add(String(e.order));
    if (apply && outcome === 'done') append({ ...e, stage: 'done', recovered: new Date().toISOString() });
    if (apply && outcome === 'not-applied') append({ ...e, stage: 'abandoned', recovered: new Date().toISOString() });
  }
  if (!apply) say('  (an --apply run records these; "unclear" ones need a look in Actual before applying again)');
  if (unclearOrders.size) say(`  BLOCKED for --apply: order(s) ${[...unclearOrders].join(', ')} have an unclear interrupted change; check them in Actual first.`);
  return unclearOrders;
}

export class UndoRefused extends Error {}

export async function undoEntry(api, e) {
  if (e.action !== 'split' && e.action !== 'create') throw new Error(`unknown action ${e.action}`);
  // The parent must still carry exactly the children that were logged; otherwise someone has
  // edited it since and a blind undo would destroy or orphan their work.
  if (!present(e.account) || !present(e.date) || typeof e.amount !== 'number' || !Array.isArray(e.childIds) || (e.action === 'split' && !e.before)) {
    throw new UndoRefused(`not undone, ${e.parentId}: its log entry lacks the account/date/amount/children needed to check it`);
  }
  const t = await readParent(api, e.account, e.date, e.parentId);
  const problems = splitProblems(t, e, e.amount, loggedSplits(e));
  if (problems.length) throw new UndoRefused(`not undone, ${e.parentId} no longer matches the log: ${problems.join('; ')}`);
  if (e.action === 'split') {
    await api.internal.send('transactions-batch-update', {
      deleted: e.childIds.map((id) => ({ id })),
      updated: [{ id: e.parentId, is_parent: false, payee: e.before.payee, category: e.before.category }],
    });
  } else {
    await api.internal.send('transactions-batch-update', {
      deleted: [...e.childIds, e.parentId].map((id) => ({ id })),
    });
  }
}

// ---------- change log ----------
// Reads the log. A line that is not valid JSON (e.g. the last line torn by a crash mid-write) is
// reported in `bad` and ignored; the file is never rewritten.
export const isRealDay = (d) => {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = new Date(`${d}T12:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
};
const ACTIONS = new Set(['split', 'create']);
const present = (v) => v !== undefined && v !== null && v !== '';
// Why a parsed record is not usable, or null. Required fields come from what the readers use:
// every change needs parentId, order and action (ownership, undo listing, latest-wins);
// a pending change also needs what pendingOutcome reads (account, date, amount, childIds).
// Entries from before stages existed (no stage) are checked as finished changes.
export function entryProblem(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'not a record';
  if (e.stage !== undefined && !['pending', 'done', 'abandoned'].includes(e.stage)) return `unknown stage ${JSON.stringify(e.stage)}`;
  for (const f of ['parentId', 'order']) if (!present(e[f])) return `missing ${f}`;
  if (!ACTIONS.has(e.action)) return 'missing or unknown action';
  if (typeof e.parentId !== 'string') return 'parentId is not text';
  if (e.stage === 'pending') {
    for (const f of ['account', 'date']) if (!present(e[f])) return `missing ${f}`;
    if (e.amount === undefined) return 'missing amount';
    if (!Array.isArray(e.childIds)) return 'missing childIds';
  }
  // Types of the fields that exist (older finished entries may lack some of them).
  if (e.account !== undefined && !(typeof e.account === 'string' && e.account)) return 'account is not a non-empty text';
  if (e.date !== undefined && !isRealDay(e.date)) return 'date is not a real YYYY-MM-DD date';
  if (e.amount !== undefined && !Number.isInteger(e.amount)) return 'amount is not a whole number';
  if (e.childIds !== undefined && !(Array.isArray(e.childIds) && e.childIds.every((c) => typeof c === 'string' && c))) return 'childIds are not non-empty text';
  if (Array.isArray(e.childIds) && new Set(e.childIds).size !== e.childIds.length) return 'childIds are not unique';
  return null;
}
const isAckNote = (e) => e && typeof e === 'object' && e.stage === 'note' && Number.isInteger(e.acknowledgesTornLine);

// Parses the file into per-line results. A line is bad if it is not JSON or not a usable record.
function scanLog(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const out = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    let e;
    try { e = JSON.parse(line); } catch { out.push({ line: i + 1, bad: 'not valid JSON', text: line.slice(0, 80) }); return; }
    if (isAckNote(e)) {
      // Valid only for the record right before it, and only if that record is bad.
      const prev = out.at(-1);
      if (prev?.bad && prev.line === e.acknowledgesTornLine) out.push({ line: i + 1, note: e });
      else out.push({ line: i + 1, bad: 'acknowledgement note does not follow the unreadable line it names', text: line.slice(0, 80) });
      return;
    }
    const why = entryProblem(e);
    out.push(why ? { line: i + 1, bad: why, text: line.slice(0, 80) } : { line: i + 1, entry: e });
  });
  return { out, endsWithNewline: fs.readFileSync(file, 'utf8').endsWith('\n') };
}

// Reads the log. A bad line (not JSON, or JSON without the fields its stage needs) is reported in
// `bad` and ignored; the file is never rewritten. `interior` = bad lines other than the final
// record and not acknowledged by a later note: those may have hidden a change and block --apply.
export function readLog(file = LOG_FILE) {
  if (!fs.existsSync(file)) return { entries: [], bad: [], interior: [] };
  const { out } = scanLog(file);
  const acks = new Set(out.filter((r) => r.note).map((r) => r.note.acknowledgesTornLine));
  const last = out.length ? out.at(-1).line : -1;
  const bad = out.filter((r) => r.bad).map(({ line, bad: why, text }) => ({ line, why, text }));
  const interior = bad.filter((b) => b.line !== last && !acks.has(b.line));
  return { entries: out.filter((r) => r.entry).map((r) => r.entry), bad, interior };
}

export const describeBadLines = (bad, file = LOG_FILE) => (bad.length
  ? `Warning: ${bad.length} unreadable line(s) in ${file} were ignored (line ${bad.map((b) => b.line).join(', ')}); a torn last line means a write was cut off.`
  : '');

export const describeInterior = (interior, file = LOG_FILE) => `unreadable line(s) in the MIDDLE of ${file} (line ${interior.map((b) => `${b.line}: ${b.why}`).join(', ')}); repair the log by hand before applying or undoing`;

// Append only. If an earlier write was cut off (no trailing newline), start a fresh line first.
export function appendLog(entry, file = LOG_FILE) {
  let prefix = '';
  if (fs.existsSync(file)) {
    const { out, endsWithNewline } = scanLog(file);
    const last = out.at(-1);
    if (!endsWithNewline) prefix = '\n';
    // A bad FINAL record (torn, or unusable shape) is acknowledged by a note before this entry
    // lands after it, whether or not it ends with a newline; otherwise it would turn into an
    // unexplained interior line and block every later run. (Chosen over refusing the append.)
    if (last?.bad) prefix += JSON.stringify({ stage: 'note', acknowledgesTornLine: last.line, ts: new Date().toISOString() }) + '\n';
  }
  fs.appendFileSync(file, prefix + JSON.stringify(entry) + '\n');
}

// The latest entry per parentId wins (done -> owned, undone/abandoned -> not). Returns Map parentId -> entry.
export function latestByParent(entries) {
  const m = new Map();
  for (const e of entries) if (e.parentId != null) m.set(e.parentId, e);
  return m;
}
// Entries whose latest state is "pending": an interrupted --apply that nothing settled yet.
export const unsettledPending = (entries) => [...latestByParent(entries).values()].filter((e) => e.stage === 'pending' && !e.undone);

// Explicit user decision about an unclear pending change: after typing "yes", append an
// 'abandoned' entry (the log is never rewritten). `ask(promptText)` returns the typed answer.
export async function abandonEntry({ file = LOG_FILE, parentId, ask, say = () => {} }) {
  const { entries, interior } = readLog(file);
  if (interior.length) throw new Error(describeInterior(interior, file));
  const e = latestByParent(entries).get(parentId);
  if (!e) throw new Error(`no entry for ${parentId} in the log`);
  if (e.stage !== 'pending' || e.undone) throw new Error(`nothing to abandon: the latest entry for ${parentId} is ${e.undone ? 'undone' : e.stage ?? 'done'}, not pending`);
  say(`Unsettled change: order #${e.order} ${e.action} ${e.date} ${(e.amount / 100).toFixed(2)} (account ${e.account}, parent ${parentId}, run ${e.run}, ${e.childIds?.length ?? '?'} children)`);
  const answer = String(await ask('Mark it ABANDONED (the budget is left as it is; this change stops being tracked)? Type yes to confirm: ')).trim();
  if (answer !== 'yes') { say('Not confirmed; nothing changed.'); return false; }
  const ts = new Date().toISOString();
  appendLog({ ...e, stage: 'abandoned', reason: 'abandoned by user', run: ts, abandonedRun: e.run, ts }, file);
  say(`Recorded: ${parentId} abandoned.`);
  return true;
}

// Order-identity check just before a create: has this order already been created, in this run
// or according to the log (latest entry per parent wins: done and not undone/abandoned)?
// Returns { skip, reason }. Pure, so it can be tested without Actual.
export function shouldSkipCreate({ orderId, store, createdThisRun = new Set(), logEntries = [] }) {
  const id = String(orderId);
  if (createdThisRun.has(id)) return { skip: true, reason: `order ${id} was already created earlier in this run` };
  for (const e of latestByParent(logEntries).values()) {
    if (String(e.order) !== id || e.undone) continue;
    if (store !== undefined && (e.store ?? 'walmart') !== store) continue;
    if (e.stage && e.stage !== 'done') continue;
    return { skip: true, reason: `order ${id} is already logged as ${e.action === 'create' ? 'created' : 'split'} (parent ${e.parentId}, run ${e.run})` };
  }
  return { skip: false, reason: '' };
}

// ---------- date span queried from Actual ----------
// {from, to} to query: every order date and every charge-piece date, widened by the window.
// `addDays(iso, n)` is passed in (from lib/plan.mjs) to keep this pure.
export function querySpan({ orderDates, pieceDates = [], window: w, addDays }) {
  const all = [...orderDates, ...pieceDates].sort();
  if (!all.length) return null;
  return { from: addDays(all[0], -w.before), to: addDays(all.at(-1), w.after) };
}

// Charges (parent ids) named by a pending (or unclear) log entry stay reserved until it is
// settled: nobody may split them and the entry's order is not planned again. Latest entry wins;
// done/undone/abandoned are settled.
export function reservedParents(entries) {
  return unsettledPending(entries).map((e) => ({ parentId: e.parentId, order: String(e.order) }));
}

// Re-check right before a create: is there already a charge of the same amount in the window of any
// of the order's dates, either from this store (any account) or in the account the create would go to
// (ANY payee, blank included)? `ignoreIds`: charges that belong to other orders. Returns it or null.
export function existingChargeForCreate({ transactions, amount, date, dates = [date], accountId, window: w, addDays, isStorePayee = () => true, ignoreIds = new Set() }) {
  const spans = dates.filter(Boolean).map((d) => [addDays(d, -w.before), addDays(d, w.after)]);
  return transactions.find((t) => !t.is_child && !ignoreIds.has(t.id) && t.amount === amount
    && spans.some(([from, to]) => t.date >= from && t.date <= to)
    && ((accountId != null && t.account === accountId) || isStorePayee(t))) ?? null;
}

// Every date of an order the CLI must query Actual for: order date, delivery date, documented
// piece dates. Uses the planner's own `orderDates` when it has one.
export function queryDatesOf(order, { toISO, chargePieceDates, orderDates }) {
  if (orderDates) return orderDates(order);
  return [toISO(order?.orderDate), toISO(order?.deliveredDate), ...chargePieceDates(order)].filter(Boolean);
}

// ---------- apply/undo lock ----------
// One --apply or undo at a time. Returns a release function. A lock left by a crashed process is
// reported (with the pid and whether it is still alive) but never removed automatically.
export function acquireLock(file = LOCK_FILE) {
  let fd;
  try { fd = fs.openSync(file, 'wx'); } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    let info = '';
    try {
      const txt = fs.readFileSync(file, 'utf8').trim();
      const pid = Number(txt.split(' ')[0]);
      let alive = false;
      if (pid) { try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; } }
      info = ` Held by pid ${pid || '?'} (${alive ? 'still running' : 'not running - a crashed run left it'}), since ${txt.split(' ')[1] ?? '?'}.`;
    } catch { /* unreadable lock file */ }
    throw new Error(`another --apply or undo seems to be running (${file} exists).${info} If none is, delete that file and try again.`);
  }
  const mine = `${process.pid} ${new Date().toISOString()}\n`;
  fs.writeSync(fd, mine);
  fs.closeSync(fd);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { if (fs.readFileSync(file, 'utf8') === mine) fs.rmSync(file, { force: true }); } catch { /* already gone */ }
  };
  process.once('exit', release);
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { release(); process.exit(130); });
  return release;
}

// ---------- orders file ----------
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function describeOrdersFile(file, orders, dates) {
  const mt = fs.statSync(file).mtime;
  return `Orders file: ${file}\n  modified ${mt.toISOString()}, ${orders.length} order(s), ${dates.length ? `${dates[0]} to ${dates.at(-1)}` : 'no usable dates'}`;
}
// Newer exports of the same store: "<name> (N).json" in ~/Downloads or next to the file, or the
// plain name in ~/Downloads when that is a different file.
export function newerExports(file, home = os.homedir()) {
  const base = path.basename(file, '.json');
  const re = new RegExp(`^${escRe(base)} \\(\\d+\\)\\.json$`);
  const mt = fs.statSync(file).mtimeMs;
  const out = [];
  for (const dir of new Set([path.join(home, 'Downloads'), path.dirname(path.resolve(file))])) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const full = path.join(dir, n);
      if ((re.test(n) || n === `${base}.json`) && path.resolve(full) !== path.resolve(file)) {
        try { if (fs.statSync(full).mtimeMs > mt) out.push(full); } catch { /* vanished */ }
      }
    }
  }
  return out;
}
