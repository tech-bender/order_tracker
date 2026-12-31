// sidepanel.js behaviour, run in a vm with a minimal fake DOM and fake chrome APIs. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { EXT } from './helpers.mjs';

const tick = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const TARGET_TAB = { id: 5, url: 'https://www.target.com/orders' };
const COSTCO_TAB = { id: 9, url: 'https://www.costco.com/OrderStatusCmd' };

function setup({ job = null, activeTab = TARGET_TAB, reserve = () => ({ ok: true }), tabSend = () => ({ ok: true }) } = {}) {
  const els = {};
  const mk = (id) => {
    const handlers = {};
    return {
      id, value: '', checked: true, hidden: false, disabled: false, textContent: '', className: '', innerHTML: '', options: [],
      addEventListener(ev, fn) { (handlers[ev] ??= []).push(fn); },
      fire(ev) { for (const fn of handlers[ev] ?? []) fn({}); },
      append() {}, add(o) { this.options.push(o); },
    };
  };
  const document = { getElementById: (id) => (els[id] ??= mk(id)), createElement: () => mk('x'), createTextNode: (t) => t };
  const log = { runtime: [], tab: [], sessionGets: 0 };
  const ls = { activated: [], removed: [], updated: [] };
  const state = { activeTab, job };
  const timers = [];
  const chrome = {
    tabs: {
      query: async () => [state.activeTab],
      sendMessage: async (id, msg) => {
        log.tab.push({ id, msg });
        if (msg.type === 'og-ping') return state.pingReply ?? (id === state.activeTab.id ? { running: state.job?.runId } : { running: state.job?.runId });
        const r = tabSend(id, msg);
        if (r instanceof Error) throw r;
        return r;
      },
      create() {},
      onActivated: { addListener: (f) => ls.activated.push(f) },
      onUpdated: { addListener: (f) => ls.updated.push(f) },
      onRemoved: { addListener: (f) => ls.removed.push(f) },
    },
    windows: { onFocusChanged: { addListener() {} } },
    runtime: {
      getURL: (p) => p,
      sendMessage: async (msg) => { log.runtime.push(msg); const r = msg.type === 'og-reserve' ? reserve(msg) : { ok: true, applied: true }; if (r instanceof Error) throw r; return r; },
    },
    storage: {
      session: { get: async (k) => { log.sessionGets++; return state.job ? { [k]: state.job } : {}; }, set: async () => {} },
      onChanged: { addListener: (f) => { (ls.storage ??= []).push(f); } },
    },
  };
  const ctx = vm.createContext({
    document, chrome, console, Date: class extends Date { constructor(...a) { super(...(a.length ? a : [Date.now() + (state.skew ?? 0)])); } static now() { return Date.now() + (state.skew ?? 0); } }, URL, Option: class { constructor(t, v) { this.text = t; this.value = v; } },
    crypto: { randomUUID: () => 'run-1' }, Blob, Promise,
    setTimeout: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
    clearTimeout: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    OG_DB: { getOrders: async () => [], getMeta: async () => ({ gen: 7 }), getAll: async () => ({}) },
    OG_EXPORT: { FORMATS: {}, save() {} },
  });
  ctx.globalThis = ctx;
  for (const f of ['stores.js', 'providers/util.js', 'sidepanel.js']) vm.runInContext(fs.readFileSync(path.join(EXT, f), 'utf8'), ctx, { filename: f });
  return { els, log, ls, state, ctx, timers };
}
const iso = (agoMs) => new Date(Date.now() - agoMs).toISOString();
const runningJob = (extra = {}) => ({ runId: 'old-run', store: 'target', state: 'running', text: 'Reading page 2', tabId: 5, failed: [], startedAt: iso(0), updatedAt: iso(0), ...extra });

test('Grab is enabled with no job yet (enable line sits above the early return)', async () => {
  const t = setup();
  await tick();
  assert.equal(t.els.grab.disabled, false);
  // source-level guard: the enable line must come before the "no job" early return in renderJob
  const src = fs.readFileSync(path.join(EXT, 'sidepanel.js'), 'utf8');
  assert.ok(src.indexOf("$('grab').disabled =") < src.indexOf('if (!job) {'));
});

test('Grab stays disabled while a run is active', async () => {
  const t = setup({ job: runningJob() });
  await tick();
  assert.equal(t.els.grab.disabled, true);
  assert.equal(t.els.stop.hidden, false);
});

test('start uses the tab, store and dates snapshotted at click time, reserving first', async () => {
  const t = setup();
  await tick();
  t.els.from.value = '2026-01-01'; t.els.to.value = '2026-02-01';
  t.els.grab.fire('click');
  // user switches to a Costco tab and edits the dates before the start finishes
  t.state.activeTab = COSTCO_TAB; t.els.from.value = '2020-05-05'; t.els.to.value = '2020-06-06';
  for (const f of t.ls.activated) f();
  await tick();
  const reserve = t.log.runtime.find((m) => m.type === 'og-reserve');
  assert.deepEqual({ ...reserve }, { type: 'og-reserve', store: 'target', runId: 'run-1', tabId: 5 });
  const grab = t.log.tab.find((x) => x.msg.type === 'og-grab');
  assert.equal(grab.id, 5);
  assert.equal(grab.msg.from, '2026-01-01');
  assert.equal(grab.msg.to, '2026-02-01');
  assert.equal(grab.msg.runId, 'run-1');
  assert.equal(grab.msg.gen, 7);
  assert.ok(t.log.runtime.indexOf(reserve) >= 0 && t.log.tab.indexOf(grab) >= 0);
});

test('a refused reservation shows the worker text and nothing is sent to the page', async () => {
  const t = setup({ reserve: () => ({ ok: false, error: 'A grab is already running for target' }) });
  await tick();
  t.els.grab.fire('click');
  await tick();
  assert.equal(t.els.status.textContent, 'A grab is already running for target');
  assert.equal(t.log.tab.some((x) => x.msg.type === 'og-grab'), false);
  assert.equal(t.log.runtime.some((m) => m.type === 'og-interrupt'), false);
});

test('a page that refuses (or cannot be reached) releases the reservation with og-interrupt', async () => {
  for (const tabSend of [() => ({ ok: false, error: 'busy page' }), () => new Error('Receiving end does not exist')]) {
    const t = setup({ tabSend: (id, msg) => (msg.type === 'og-grab' ? tabSend() : { ok: true }) });
    await tick();
    t.els.grab.fire('click');
    await tick();
    const i = t.log.runtime.find((m) => m.type === 'og-interrupt');
    assert.ok(i, 'interrupt sent');
    assert.equal(i.runId, 'run-1');
    assert.equal(i.store, 'target');
    assert.equal(i.state, 'failed');
    assert.match(t.els.status.textContent, /^Could not start: /);
    assert.equal(t.els.grab.disabled, false);
  }
});

test('Stop: a failed send ends the job through the worker and reloads the status', async () => {
  const t = setup({ job: runningJob(), tabSend: (id, msg) => (msg.type === 'og-stop' ? new Error('gone') : { ok: true }) });
  await tick();
  const before = t.log.sessionGets;
  t.els.stop.fire('click');
  await tick();
  const i = t.log.runtime.find((m) => m.type === 'og-interrupt');
  assert.equal(i.runId, 'old-run');
  assert.equal(i.state, 'stopped');
  assert.ok(t.log.sessionGets > before, 'loadJob ran');
});

test('closing or reloading the grab tab reloads the job status', async () => {
  const t = setup({ job: runningJob() });
  await tick();
  let before = t.log.sessionGets;
  for (const f of t.ls.removed) f(5);
  await tick();
  assert.ok(t.log.sessionGets > before, 'onRemoved');
  before = t.log.sessionGets;
  for (const f of t.ls.removed) f(99);
  await tick();
  assert.equal(t.log.sessionGets, before, 'other tabs ignored');
  for (const f of t.ls.updated) f(5, { status: 'loading' });
  await tick();
  assert.ok(t.log.sessionGets > before, 'onUpdated on the job tab');
});

test('an inverted date range shows the range error on every edit and blocks Grab', async () => {
  const t = setup({ job: runningJob({ state: 'done', endedAt: 3, text: 'Done.' }) });
  await tick();
  assert.equal(t.els.status.textContent, 'Done.');
  t.els.from.value = '2026-03-01'; t.els.to.value = '2026-02-01';
  t.els.to.fire('input');
  assert.equal(t.els.status.textContent, 'The start date is after the end date.');
  assert.equal(t.els.grab.disabled, true);
  t.els.from.value = '2026-01-01';
  t.els.from.fire('change');
  assert.equal(t.els.status.textContent, 'Done.');
  assert.equal(t.els.grab.disabled, false);
});

test('an incomplete scan shows the INCOMPLETE note and keeps Grab available', async () => {
  const t = setup({ job: runningJob({ state: 'done', endedAt: 3, incomplete: true, text: 'Done, but the scan was incomplete.', note: 'INCOMPLETE: page 3 failed' }) });
  await tick();
  assert.match(t.els.status.textContent, /INCOMPLETE: page 3 failed/);
  assert.match(t.els.status.textContent, /Grab/);
  assert.equal(t.els.status.className, 'status warn');
  assert.equal(t.els.grab.disabled, false);
});

test('the Save sample text states only what the code does and makes no anonymising claim', () => {
  const html = fs.readFileSync(path.join(EXT, 'sidepanel.html'), 'utf8');
  for (const w of ['sign-in and token responses are skipped', '[redacted]', 'URL query strings and fragments are removed', 'script code', 'form field values', 'meta content', 'data-*',
    'names, addresses, items and amounts', 'personal purchase data', 'sent nowhere']) assert.ok(html.includes(w), w);
  assert.equal(/anonymi|safe to share/i.test(html), false);
});

test('a fresh "starting" job is not interrupted by a concurrent refresh, and the page update still shows', async () => {
  const t = setup({ job: runningJob({ state: 'starting', text: 'Starting…', startedAt: iso(2000), updatedAt: iso(2000) }) });
  t.state.pingReply = { running: null }; // the page has not acknowledged yet
  await tick();
  assert.equal(t.log.runtime.some((m) => m.type === 'og-interrupt'), false);
  assert.equal(t.els.status.textContent, 'Starting…');
  assert.equal(t.els.stop.hidden, false);
  // the page's later update arrives and is shown
  t.state.job = runningJob({ state: 'running', text: 'Reading page 1', updatedAt: iso(0) });
  t.state.pingReply = { running: 'old-run' };
  for (const f of t.ls.removed) f(5);
  await tick();
  assert.equal(t.els.status.textContent, 'Reading page 1');
});

test('a job past the 3-minute lease is shown as no recent activity, not ended, and Grab is enabled', async () => {
  const t = setup({ job: runningJob({ updatedAt: iso(4 * 60 * 1000), startedAt: iso(5 * 60 * 1000) }) });
  await tick();
  assert.match(t.els.status.textContent, /No recent activity/);
  assert.equal(t.els.grab.disabled, false);
  assert.equal(t.log.runtime.some((m) => m.type === 'og-interrupt'), false);
  // updates resuming repaint the real status and block Grab again
  t.state.job = runningJob({ text: 'Reading page 4', updatedAt: iso(0) });
  for (const f of t.ls.removed) f(5);
  await tick();
  assert.equal(t.els.status.textContent, 'Reading page 4');
  assert.equal(t.els.grab.disabled, true);
});

test('a "starting" job older than 15 s whose tab has no live run is still interrupted', async () => {
  const t = setup({ job: runningJob({ state: 'starting', startedAt: iso(30000), updatedAt: iso(30000) }) });
  t.state.pingReply = { running: null };
  await tick();
  const i = t.log.runtime.find((m) => m.type === 'og-interrupt');
  assert.ok(i);
  assert.match(t.els.status.textContent, /Interrupted/);
  assert.equal(t.els.grab.disabled, false);
});

test('start grace is measured from startedAt, not updatedAt', async () => {
  const t = setup({ job: runningJob({ state: 'starting', startedAt: iso(60000), updatedAt: iso(1000) }) });
  t.state.pingReply = { running: null };
  await tick();
  assert.match(t.els.status.textContent, /Interrupted/);
});

test('page reload mid-grab: Stop (nothing running there) leaves the dead job', async () => {
  const t = setup({ job: runningJob(), tabSend: (id, msg) => (msg.type === 'og-stop' ? { ok: true, stopping: false } : { ok: true }) });
  await tick();
  t.state.pingReply = { running: null };
  t.els.stop.fire('click');
  await tick();
  assert.ok(t.log.runtime.find((m) => m.type === 'og-interrupt' && m.runId === 'old-run'));
  assert.match(t.els.status.textContent, /Interrupted/);
  assert.equal(t.els.stop.hidden, true);
  assert.equal(t.els.grab.disabled, false);
});

test('a late ping reply for an old run does not touch a newer job', async () => {
  const t = setup({ job: runningJob() });
  await tick();
  let release;
  const gate = new Promise((r) => { release = r; });
  t.ctx.chrome.tabs.sendMessage = async (id, msg) => { if (msg.type === 'og-ping') { await gate; return { running: null }; } return { ok: true }; };
  const before = t.log.runtime.length;
  for (const f of t.ls.removed) f(5); // loadJob for old-run; its ping is held
  await tick();
  t.state.job = runningJob({ runId: 'new-run', text: 'Reading page 1', updatedAt: iso(0) });
  for (const f of t.ls.storage) f({ 'job.target': { newValue: t.state.job } }, 'session');
  await tick();
  release();
  await tick();
  assert.equal(t.log.runtime.length, before, 'no interrupt sent');
  assert.equal(t.els.status.textContent, 'Reading page 1');
});

test('the lease-expiry timer makes Grab available for a silent job', async () => {
  const t = setup({ job: runningJob({ updatedAt: iso(60000), startedAt: iso(60000) }) });
  await tick();
  assert.equal(t.els.grab.disabled, true);
  assert.equal(t.timers.length, 1);
  assert.ok(t.timers[0].ms > 100000 && t.timers[0].ms < 130000, String(t.timers[0].ms));
  t.state.skew = 125000; // clock moves past the lease
  const h = t.timers.pop(); h.fn();
  await tick();
  assert.match(t.els.status.textContent, /No recent activity/);
  assert.equal(t.els.grab.disabled, false);
});

test('Costco shows a reload instruction instead of a Retry button; Target keeps Retry', async () => {
  const failedJob = { state: 'done', endedAt: iso(0), text: 'Done', failed: [{ id: '111', channel: 'warehouse', why: 'x' }] };
  const c = setup({ activeTab: COSTCO_TAB, job: runningJob({ ...failedJob, store: 'costco', tabId: 9 }) });
  await tick();
  assert.equal(c.els.retry.hidden, true);
  assert.equal(c.els.retryHint.textContent, 'Reload the receipts page, then press Grab; kept receipts are skipped.');
  const t = setup({ job: runningJob(failedJob) });
  await tick();
  assert.equal(t.els.retry.hidden, false);
  assert.equal(t.els.retryHint.hidden, true);
});

test('a coverage-inferred note is shown as an ordinary note, not INCOMPLETE', async () => {
  const t = setup({ job: runningJob({ state: 'done', endedAt: iso(0), text: 'Done.', note: 'coverage inferred (no page count from Target)' }) });
  await tick();
  assert.match(t.els.status.textContent, /coverage inferred/);
  assert.doesNotMatch(t.els.status.textContent, /INCOMPLETE|scan again/);
  assert.equal(t.els.status.className, 'status ok');
});

// ---------- round 4 ----------
const gatedGet = (t, firstValue) => {
  let release; const gate = new Promise((r) => { release = r; });
  const orig = t.ctx.chrome.storage.session.get; let n = 0;
  t.ctx.chrome.storage.session.get = async (k) => { if (n++ === 0) { await gate; return { [k]: firstValue }; } return orig(k); };
  return release;
};

test('a slow storage read does not overwrite a newer storage event', async () => {
  const t = setup({ job: runningJob() });
  await tick();
  const release = gatedGet(t, { ...runningJob(), state: 'done', endedAt: iso(0), text: 'OLD' });
  for (const f of t.ls.removed) f(5); // starts a slow read
  await tick();
  for (const f of t.ls.storage) f({ 'job.target': { newValue: runningJob({ text: 'NEW', updatedAt: iso(0) }) } }, 'session');
  release(); await tick();
  assert.equal(t.els.status.textContent, 'NEW');
  assert.equal(t.timers.length, 1, 'only the newer job armed a lease timer');
});

test('a slow storage read does not overwrite a newer refresh', async () => {
  const t = setup({ job: runningJob() });
  await tick();
  const release = gatedGet(t, { ...runningJob(), state: 'done', endedAt: iso(0), text: 'OLD' });
  for (const f of t.ls.removed) f(5);
  await tick();
  t.state.job = runningJob({ text: 'NEW', updatedAt: iso(0) });
  for (const f of t.ls.activated) f(); // newer refresh reads the current job
  await tick();
  assert.equal(t.els.status.textContent, 'NEW');
  release(); await tick();
  assert.equal(t.els.status.textContent, 'NEW');
});

test('a start error after the user switched tab does not paint on the other tab', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const t = setup({ reserve: () => gate.then(() => ({ ok: false, error: 'A grab is already running for target' })) });
  await tick();
  t.els.grab.fire('click');
  await tick();
  t.state.activeTab = COSTCO_TAB;
  for (const f of t.ls.activated) f();
  await tick();
  release(); await tick();
  assert.doesNotMatch(t.els.status.textContent, /already running/);
});

const pastLease = (extra = {}) => runningJob({ updatedAt: iso(4 * 60 * 1000), startedAt: iso(5 * 60 * 1000), ...extra });

test('Grab on the same tab with a paused but alive job resumes it: no new reservation, run ID kept', async () => {
  const t = setup({ job: pastLease(), tabSend: (id, msg) => (msg.type === 'og-resume' ? { ok: true, alive: true, applied: true, runId: 'old-run' } : { ok: true }) });
  await tick();
  const before = t.log.sessionGets;
  t.els.grab.fire('click'); await tick();
  const r = t.log.tab.find((x) => x.msg.type === 'og-resume');
  assert.deepEqual({ id: r.id, runId: r.msg.runId }, { id: 5, runId: 'old-run' });
  assert.equal(t.log.runtime.some((m) => m.type === 'og-reserve'), false);
  assert.equal(t.log.tab.some((x) => x.msg.type === 'og-grab'), false);
  assert.ok(t.log.sessionGets > before, 'job reloaded');
});

test('Grab on the same tab with a dead job replaces the reservation', async () => {
  for (const reply of [{ ok: true, alive: false }, new Error('no receiver')]) {
    const t = setup({ job: pastLease(), tabSend: (id, msg) => (msg.type === 'og-resume' ? reply : { ok: true }) });
    await tick();
    t.els.grab.fire('click'); await tick();
    assert.ok(t.log.tab.some((x) => x.msg.type === 'og-resume'));
    assert.ok(t.log.runtime.some((m) => m.type === 'og-reserve' && m.runId === 'run-1'));
    assert.ok(t.log.tab.some((x) => x.msg.type === 'og-grab'));
  }
});

test('Grab with a past-lease job on a different tab reserves as before, without asking that page', async () => {
  const t = setup({ job: pastLease({ tabId: 9 }) });
  await tick();
  t.els.grab.fire('click'); await tick();
  assert.equal(t.log.tab.some((x) => x.msg.type === 'og-resume'), false);
  assert.ok(t.log.runtime.some((m) => m.type === 'og-reserve'));
});

test('og-resume counts only with alive, applied and the same run ID; anything else reserves', async () => {
  for (const reply of [
    { ok: true, alive: true, runId: 'old-run' },                      // applied missing
    { ok: true, alive: true, applied: false, runId: 'old-run' },
    { ok: true, alive: true, applied: true, runId: 'other-run' },
    { ok: true, alive: true, applied: true },                          // no run ID
    { ok: false, error: 'refused' },
  ]) {
    const t = setup({ job: pastLease(), tabSend: (id, msg) => (msg.type === 'og-resume' ? reply : { ok: true }) });
    await tick();
    t.els.grab.fire('click'); await tick();
    assert.ok(t.log.runtime.some((m) => m.type === 'og-reserve'), JSON.stringify(reply));
    assert.ok(t.log.tab.some((x) => x.msg.type === 'og-grab'), JSON.stringify(reply));
  }
});

test('a resume reply that arrives after a tab switch does nothing', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const t = setup({ job: pastLease(), tabSend: (id, msg) => (msg.type === 'og-resume' ? gate.then(() => ({ ok: true, alive: true, applied: true, runId: 'old-run' })) : { ok: true }) });
  await tick();
  t.els.grab.fire('click'); await tick();
  t.state.job = null; t.state.activeTab = COSTCO_TAB;
  for (const f of t.ls.activated) f();
  await tick();
  const gets = t.log.sessionGets; const runtime = t.log.runtime.length;
  release(); await tick();
  assert.equal(t.log.sessionGets, gets, 'no reload');
  assert.equal(t.log.runtime.length, runtime, 'no reserve');
  assert.equal(t.els.status.textContent, '');
});
