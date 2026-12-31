import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { load, memArea, EXT, READERS, targetOnline } from './helpers.mjs';

const ID = 'testextid';
// Load background.js the way Chrome would (importScripts), with fake chrome APIs.
function worker() {
  const local = memArea();
  const session = memArea();
  const listeners = [];
  const chrome = {
    runtime: { id: ID, onMessage: { addListener: (f) => listeners.push(f) }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } },
    sidePanel: { setPanelBehavior: async () => {} },
    storage: { local, session },
  };
  const ctx = load([], { chrome });
  ctx.importScripts = (...files) => { for (const f of files) vm.runInContext(fs.readFileSync(path.join(EXT, f), 'utf8'), ctx, { filename: f }); };
  vm.runInContext(fs.readFileSync(path.join(EXT, 'background.js'), 'utf8'), ctx, { filename: 'background.js' });
  const send = (msg, sender) => new Promise((resolve) => {
    const async = listeners[0](msg, sender, resolve);
    if (!async) setImmediate(() => resolve(undefined));
  });
  const tab = { id: ID, tab: { id: 7, url: 'https://www.target.com/orders' }, url: 'https://www.target.com/orders' };
  const page = { id: ID, url: `chrome-extension://${ID}/dashboard.html` };
  return { ctx, local, session, send, tab, page };
}
// A worker with a run already reserved and started on tab 7 (what the side panel + page do).
async function started(runId = 'r1') {
  const w = worker();
  await w.send({ type: 'og-reserve', store: 'target', runId, tabId: 7 }, w.page);
  await w.send({ type: 'og-job', store: 'target', runId, patch: { state: 'starting' } }, w.tab);
  return w;
}
const readers = load(READERS);
const order = (id, extra = {}) => ({ ...readers.OG_PROVIDERS.target.normalize(targetOnline({ id })), ...extra });

test('grab replaces, import never replaces a good copy with a worse one', async () => {
  const w = await started();
  let r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [order('900000000001')], gen: 0 }, w.tab);
  assert.equal(r.added, 1);
  const worse = { ...order('900000000001'), orderTotal: '$99.00' }; // does not add up
  r = await w.send({ type: 'og-import', store: 'target', gen: 0, orders: [worse] }, w.page);
  assert.equal(r.kept, 1);
  assert.equal(w.local.data['orders.target']['900000000001'].orderTotal, '$22.08');
  // a grab is authoritative
  r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [{ ...order('900000000001'), paymentSplit: 'Ending in 9999: $22.08' }], gen: 0 }, w.tab);
  assert.equal(r.updated, 1);
  r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [{ ...order('900000000001'), paymentSplit: 'Ending in 9999: $22.08' }], gen: 0 }, w.tab);
  assert.equal(r.unchanged, 1);
});

test('import replaces a stored copy that does not add up with one that does; duplicates count once', async () => {
  const w = await started();
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [{ ...order('900000000002'), orderTotal: '$1.00' }], gen: 0 }, w.tab);
  const r = await w.send({ type: 'og-import', store: 'target', orders: [order('900000000002'), order('900000000002')], gen: 0 }, w.page);
  assert.equal(r.updated, 1);
  assert.equal(w.local.data['orders.target']['900000000002'].orderTotal, '$22.08');
});

test('invalid orders are rejected with a reason and extra fields are dropped', async () => {
  const w = worker();
  const r = await w.send({ type: 'og-import', store: 'target', orders: [{ ...order('900000000003'), orderDate: 'Feb 30, 2026' }, { ...order('900000000004'), junk: 'x' }], gen: 0 }, w.page);
  assert.equal(r.added, 1);
  assert.equal(r.rejected.length, 1);
  assert.equal(w.local.data['orders.target']['900000000004'].junk, undefined);
});

test('clear during a grab: later batches from that grab are refused', async () => {
  const w = await started();
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [order('900000000005')], gen: 0 }, w.tab);
  await w.send({ type: 'og-clear', store: 'target' }, w.page);
  const r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [order('900000000006')], gen: 0 }, w.tab);
  assert.equal(r.refused, true);
  assert.deepEqual(w.local.data['orders.target'], {});
  assert.equal(w.local.data['meta.target'].gen, 1);
});

test('concurrent grab batches and an import lose nothing', async () => {
  const w = await started();
  const ids = Array.from({ length: 30 }, (_, i) => `9100000000${String(i).padStart(2, '0')}`);
  await Promise.all([
    ...ids.slice(0, 20).map((id) => w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [order(id)], gen: 0 }, w.tab)),
    w.send({ type: 'og-import', store: 'target', orders: ids.slice(20).map((id) => order(id)), gen: 0 }, w.page),
  ]);
  assert.equal(Object.keys(w.local.data['orders.target']).length, 30);
});

test('messages from the wrong place are refused', async () => {
  const w = worker();
  const wrongSite = { ...w.tab, url: 'https://www.costco.com/myaccount/', tab: { id: 7, url: 'https://www.costco.com/myaccount/' } };
  assert.equal((await w.send({ type: 'og-store', store: 'target', orders: [order('900000000007')] }, wrongSite)).ok, false);
  assert.equal((await w.send({ type: 'og-import', store: 'target', orders: [order('900000000007')] }, w.tab)).ok, false);
  assert.equal((await w.send({ type: 'og-clear', store: 'target' }, w.tab)).ok, false);
  assert.equal((await w.send({ type: 'og-store', store: 'target', orders: [order('900000000007')] }, { ...w.tab, id: 'other-ext' })).ok, false);
  assert.equal(w.local.data['orders.target'], undefined);
});

test('grab status: one run per store; messages from other runs are ignored', async () => {
  const w = worker();
  assert.equal((await w.send({ type: 'og-reserve', store: 'target', runId: 'a', tabId: 7 }, w.page)).ok, true);
  const second = await w.send({ type: 'og-reserve', store: 'target', runId: 'b', tabId: 7 }, w.page);
  assert.deepEqual(JSON.parse(JSON.stringify(second)), { ok: false, error: 'A grab is already running for target' });
  await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { state: 'starting', text: 'Starting…' } }, w.tab);
  await w.send({ type: 'og-job', store: 'target', runId: 'b', patch: { text: 'other run' } }, w.tab);
  await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { failed: [{ id: '1', channel: 'online', why: 'x' }] } }, w.tab);
  await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { state: 'done', text: 'Done.' } }, w.tab);
  const job = w.session.data['job.target'];
  assert.equal(job.runId, 'a');
  assert.equal(job.text, 'Done.');
  assert.equal(job.tabId, 7);
  assert.equal(job.failed.length, 1);
  assert.ok(job.endedAt);
  // once ended, a new run may be reserved; a content-script 'starting' without a reservation does nothing
  await w.send({ type: 'og-job', store: 'target', runId: 'zzz', patch: { state: 'starting' } }, w.tab);
  assert.equal(w.session.data['job.target'].runId, 'a');
  assert.equal((await w.send({ type: 'og-reserve', store: 'target', runId: 'c', tabId: 7 }, w.page)).ok, true);
  assert.equal(w.session.data['job.target'].runId, 'c');
});

test('reservation: only from extension pages; two simultaneous starts, exactly one wins; stores are independent', async () => {
  const w = worker();
  assert.equal((await w.send({ type: 'og-reserve', store: 'target', runId: 'a', tabId: 7 }, w.tab)).ok, false);
  const rs = await Promise.all([1, 2, 3].map((i) => w.send({ type: 'og-reserve', store: 'target', runId: `r${i}`, tabId: 7 }, w.page)));
  assert.equal(rs.filter((r) => r.ok).length, 1);
  assert.ok(rs.filter((r) => !r.ok).every((r) => r.error === 'A grab is already running for target'));
  assert.equal((await w.send({ type: 'og-reserve', store: 'costco', runId: 'x', tabId: 8 }, w.page)).ok, true);
});

test('interrupt applies only to the current run; a dead reservation goes stale; ended runs stay ended', async () => {
  const w = worker();
  await w.send({ type: 'og-reserve', store: 'target', runId: 'a', tabId: 7 }, w.page);
  assert.equal((await w.send({ type: 'og-interrupt', store: 'target', runId: 'old', state: 'failed', text: 'x' }, w.page)).applied, false);
  assert.equal(w.session.data['job.target'].state, 'starting');
  assert.equal((await w.send({ type: 'og-interrupt', store: 'target', runId: 'a', state: 'failed', text: 'tab closed' }, w.page)).applied, true);
  assert.equal(w.session.data['job.target'].state, 'failed');
  await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { state: 'done', text: 'late' } }, w.tab);
  assert.equal(w.session.data['job.target'].state, 'failed');
  // stale reservation (no update for > 3 minutes) does not block a new start
  await w.send({ type: 'og-reserve', store: 'target', runId: 'b', tabId: 7 }, w.page);
  w.session.data['job.target'].updatedAt = new Date(Date.now() - 4 * 60 * 1000).toISOString();
  assert.equal((await w.send({ type: 'og-reserve', store: 'target', runId: 'c', tabId: 7 }, w.page)).ok, true);
});

test('control: without the worker queue, parallel writes DO lose orders (so the test above means something)', async () => {
  const w = worker();
  const ids = Array.from({ length: 10 }, (_, i) => `9200000000${String(i).padStart(2, '0')}`);
  await Promise.all(ids.map((id) => w.ctx.OG_DB.putOrders('target', [order(id)], { source: 'grab' })));
  assert.ok(Object.keys(w.local.data['orders.target']).length < 10);
});

test('a grab removes kept orders the store now reports as cancelled (id AND channel, inside the date range); imports cannot', async () => {
  const w = await started();
  const online = (id, extra) => order(id, extra);
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [online('900000000011'), online('900000000012'), online('900000000013')], gen: 0 }, w.tab);
  // same id but the wrong channel: nothing removed
  let r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [], cancelled: [{ id: '900000000011', channel: 'store' }], gen: 0 }, w.tab);
  assert.equal(r.removed, 0);
  // legacy plain strings (no channel) never remove
  r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [], cancelled: ['900000000011'], gen: 0 }, w.tab);
  assert.equal(r.removed, 0);
  // outside the grab's date range: kept (the sample orders are dated Nov 2026)
  r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [], cancelled: [{ id: '900000000013', channel: 'online' }], range: { from: '2027-01-01', to: '' }, gen: 0 }, w.tab);
  assert.equal(r.removed, 0);
  r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [], cancelled: [{ id: '900000000011', channel: 'online' }], gen: 0 }, w.tab);
  assert.equal(r.removed, 1);
  assert.deepEqual(Object.keys(w.local.data['orders.target']).sort(), ['900000000012', '900000000013']);
  r = await w.send({ type: 'og-import', store: 'target', orders: [], gen: 0 }, w.page);
  assert.equal(r.removed ?? 0, 0);
});

test('clear: orders emptied and gen bumped in ONE storage write', async () => {
  const w = await started();
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [order('900000000021')], gen: 0 }, w.tab);
  let sets = 0; let removes = 0;
  const set = w.local.set; const remove = w.local.remove;
  w.local.set = (o) => { sets++; return set.call(w.local, o); };
  w.local.remove = (k) => { removes++; return remove.call(w.local, k); };
  assert.equal((await w.send({ type: 'og-clear', store: 'target' }, w.page)).ok, true);
  assert.equal(sets, 1);
  assert.equal(removes, 0);
  assert.deepEqual(w.local.data['orders.target'], {});
  assert.equal(w.local.data['meta.target'].gen, 1);
});

test('clear between import batches: the next batch is refused as stale and nothing comes back', async () => {
  const w = worker();
  let r = await w.send({ type: 'og-import', store: 'target', gen: 0, orders: [order('900000000031')] }, w.page);
  assert.equal(r.added, 1);
  await w.send({ type: 'og-clear', store: 'target' }, w.page);
  r = await w.send({ type: 'og-import', store: 'target', gen: 0, orders: [order('900000000032')] }, w.page);
  assert.deepEqual(JSON.parse(JSON.stringify(r)), { ok: false, stale: true, error: 'Orders were cleared during import; import stopped' });
  assert.deepEqual(w.local.data['orders.target'], {});
  // a new import that starts after the clear uses the new gen
  r = await w.send({ type: 'og-import', store: 'target', gen: 1, orders: [order('900000000032')] }, w.page);
  assert.equal(r.added, 1);
  // a batch with no gen is refused
  assert.equal((await w.send({ type: 'og-import', store: 'target', orders: [order('900000000033')] }, w.page)).ok, false);
});

test('worker write failure surfaces as ok:false and leaves stored data untouched', async () => {
  const w = await started();
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [order('900000000041')], gen: 0 }, w.tab);
  const set = w.local.set;
  w.local.set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  const r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [order('900000000042')], gen: 0 }, w.tab);
  assert.equal(r.ok, false);
  assert.match(r.error, /quota/);
  w.local.set = set;
  assert.deepEqual(Object.keys(w.local.data['orders.target']), ['900000000041']);
});

// ---------- round 2: stale writers, lease, dashboard sender ----------
test('a stale batch after a new run starts is refused (round-1 code accepted it)', async () => {
  const w = await started('a');
  await w.send({ type: 'og-interrupt', store: 'target', runId: 'a', state: 'failed', text: 'x' }, w.page);
  await w.send({ type: 'og-reserve', store: 'target', runId: 'b', tabId: 7 }, w.page);
  const r = await w.send({ type: 'og-store', runId: 'a', store: 'target', orders: [order('900000000051')], gen: 0 }, w.tab);
  assert.equal(r.ok, false);
  assert.equal(r.lost, true);
  assert.equal(w.local.data['orders.target'], undefined);
  // the new run's own batch is accepted once it started
  await w.send({ type: 'og-job', store: 'target', runId: 'b', patch: { state: 'starting' } }, w.tab);
  assert.equal((await w.send({ type: 'og-store', runId: 'b', store: 'target', orders: [order('900000000052')], gen: 0 }, w.tab)).added, 1);
});

test('a batch from another tab, an unreserved run, or an ended run is refused', async () => {
  const w = await started('a');
  const other = { ...w.tab, tab: { id: 99, url: 'https://www.target.com/orders' } };
  assert.equal((await w.send({ type: 'og-store', runId: 'a', store: 'target', orders: [order('900000000053')], gen: 0 }, other)).lost, true);
  assert.equal((await w.send({ type: 'og-store', runId: 'nope', store: 'target', orders: [order('900000000053')], gen: 0 }, w.tab)).lost, true);
  await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { state: 'done' } }, w.tab);
  assert.equal((await w.send({ type: 'og-store', runId: 'a', store: 'target', orders: [order('900000000053')], gen: 0 }, w.tab)).lost, true);
  assert.equal(w.local.data['orders.target'], undefined);
});

test('delayed start: the old run\'s late "starting" cannot take over a newer reservation', async () => {
  const w = worker();
  await w.send({ type: 'og-reserve', store: 'target', runId: 'a', tabId: 7 }, w.page);
  w.session.data['job.target'].updatedAt = new Date(Date.now() - 4 * 60 * 1000).toISOString();
  await w.send({ type: 'og-reserve', store: 'target', runId: 'b', tabId: 8 }, w.page);
  await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { state: 'starting', text: 'late' } }, w.tab);
  assert.equal(w.session.data['job.target'].runId, 'b');
  assert.equal(w.session.data['job.target'].tabId, 8);
  assert.equal((await w.send({ type: 'og-store', runId: 'a', store: 'target', orders: [order('900000000054')], gen: 0 }, w.tab)).lost, true);
});

test('lease: expiry frees the store only for a NEW reservation; the same run resumes and renews (e.g. after sleep)', async () => {
  const w = await started('a');
  w.session.data['job.target'].updatedAt = new Date(Date.now() - 4 * 60 * 1000).toISOString();
  // same run, same tab, nobody else reserved: accepted, lease renewed, job still active
  assert.equal((await w.send({ type: 'og-store', runId: 'a', store: 'target', orders: [order('900000000055')], gen: 0 }, w.tab)).added, 1);
  assert.ok(Date.now() - Date.parse(w.session.data['job.target'].updatedAt) < 5000);
  assert.equal(w.session.data['job.target'].state, 'starting');
  // a status update after another long silence renews too
  w.session.data['job.target'].updatedAt = new Date(Date.now() - 4 * 60 * 1000).toISOString();
  await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { text: 'back' } }, w.tab);
  assert.equal(w.session.data['job.target'].text, 'back');
  // expired AND another run wants the store: it gets it, and the old runner is refused
  w.session.data['job.target'].updatedAt = new Date(Date.now() - 4 * 60 * 1000).toISOString();
  assert.equal((await w.send({ type: 'og-reserve', store: 'target', runId: 'b', tabId: 7 }, w.page)).ok, true);
  const late = await w.send({ type: 'og-store', runId: 'a', store: 'target', orders: [order('900000000056')], gen: 0 }, w.tab);
  assert.equal(late.lost, true);
  assert.deepEqual(Object.keys(w.local.data['orders.target']), ['900000000055']);
  // a live (unexpired) lease still blocks a second start
  assert.equal((await w.send({ type: 'og-reserve', store: 'target', runId: 'c', tabId: 7 }, w.page)).ok, false);
});

test('a commit that crosses the lease deadline succeeds and the job stays active with its counters', async () => {
  const w = await started('a');
  const set = w.local.set;
  w.local.set = async (o) => { // the deadline passes while the write is in flight
    if ('orders.target' in o) w.session.data['job.target'].updatedAt = new Date(Date.now() - 4 * 60 * 1000).toISOString();
    return set.call(w.local, o);
  };
  const r = await w.send({ type: 'og-store', runId: 'a', store: 'target', orders: [order('900000000058')], gen: 0 }, w.tab);
  assert.equal(r.added, 1);
  const job = w.session.data['job.target'];
  assert.equal(job.state, 'starting');
  assert.equal(job.added, 1);
  assert.ok(Date.now() - Date.parse(job.updatedAt) < 5000);
});

test('check and commit are in one queue: a reservation cannot slip between them', async () => {
  const w = await started('a');
  // interrupt + new reservation race a batch from run a: the batch either lands before them or is refused, never after
  const [r1] = await Promise.all([
    w.send({ type: 'og-store', runId: 'a', store: 'target', orders: [order('900000000057')], gen: 0 }, w.tab),
    w.send({ type: 'og-interrupt', store: 'target', runId: 'a', state: 'failed', text: 'x' }, w.page),
    w.send({ type: 'og-reserve', store: 'target', runId: 'b', tabId: 8 }, w.page),
  ]);
  assert.equal(r1.ok, true); // queued first, so it was still the owner
  assert.equal(w.session.data['job.target'].runId, 'b');
});

test('dashboard in a browser tab: Import/Clear accepted; content script, foreign id and foreign origin refused', async () => {
  const w = worker();
  const dash = { id: ID, url: `chrome-extension://${ID}/dashboard.html`, origin: `chrome-extension://${ID}`, tab: { id: 12, url: `chrome-extension://${ID}/dashboard.html` } };
  assert.equal((await w.send({ type: 'og-import', store: 'target', gen: 0, orders: [order('900000000061')] }, dash)).added, 1);
  assert.equal((await w.send({ type: 'og-clear', store: 'target' }, dash)).ok, true);
  assert.equal((await w.send({ type: 'og-clear', store: 'target' }, w.tab)).ok, false); // content script: same id, https url, has tab
  assert.equal((await w.send({ type: 'og-clear', store: 'target' }, { ...dash, id: 'other' })).ok, false);
  assert.equal((await w.send({ type: 'og-clear', store: 'target' }, { ...dash, origin: 'https://evil.example' })).ok, false);
});

test('validation rejections come back with id, channel and reason; a tip record is listed under its parent', async () => {
  const w = await started();
  const bad = { ...order('900000000071'), orderDate: 'Feb 30, 2026' };
  const tip = { ...order('900000000072'), parentOrderNumber: '900000000070', orderDate: 'Feb 30, 2026' };
  const r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', orders: [bad, tip], gen: 0 }, w.tab);
  assert.equal(r.rejectedItems.length, 2);
  assert.equal(r.rejectedItems[0].id, '900000000071');
  assert.equal(r.rejectedItems[0].channel, 'online');
  assert.equal(r.rejectedItems[1].id, '900000000070');
  assert.match(r.rejectedItems[1].why, /tip record 900000000072/);
});

test('resume of a past-lease but alive run: its running update renews the lease, keeps the run id and does not replace the job', async () => {
  const w = await started('a');
  w.session.data['job.target'].updatedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const startedAt = w.session.data['job.target'].startedAt;
  await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { state: 'running' } }, w.tab);
  const job = w.session.data['job.target'];
  assert.equal(job.runId, 'a');
  assert.equal(job.state, 'running');
  assert.equal(job.startedAt, startedAt);
  assert.equal(job.tabId, 7);
  assert.ok(Date.now() - Date.parse(job.updatedAt) < 5000);
  // and a second start is refused again, because the lease is live
  assert.equal((await w.send({ type: 'og-reserve', store: 'target', runId: 'b', tabId: 7 }, w.page)).ok, false);
  // its batches are accepted
  assert.equal((await w.send({ type: 'og-store', runId: 'a', store: 'target', orders: [order('900000000081')], gen: 0 }, w.tab)).added, 1);
});

test('og-job reply says whether the update applied (current run: true; replaced run, ended job, other tab: false)', async () => {
  const w = await started('a');
  let r = await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { state: 'running' } }, w.tab);
  assert.equal(r.ok, true);
  assert.equal(r.applied, true);
  assert.equal((await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { text: 'x' } }, { ...w.tab, tab: { id: 99, url: w.tab.url } })).applied, false);
  await w.send({ type: 'og-interrupt', store: 'target', runId: 'a', state: 'failed', text: 'x' }, w.page);
  assert.equal((await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { state: 'running' } }, w.tab)).applied, false); // ended
  await w.send({ type: 'og-reserve', store: 'target', runId: 'b', tabId: 8 }, w.page);
  r = await w.send({ type: 'og-job', store: 'target', runId: 'a', patch: { state: 'running' } }, w.tab);
  assert.equal(r.applied, false); // replaced
  assert.equal(w.session.data['job.target'].runId, 'b');
});

// ---------- tip records, channel identity, charges[] ----------
const tipDetail = (id, tip, { number = `T${id}`, paid = 'separate' } = {}) => {
  const base = targetOnline({ id });
  if (!tip) return base;
  const amount = paid === 'same' ? 22.08 + tip : paid === 'separate' ? 22.08 : 1;
  return { ...base, tip_order: { tip_amount: tip, tip_order_number: number }, payments: [{ payment_type: 'VISA', card_number: '1111', amount }] };
};
const T = () => readers.OG_PROVIDERS.target;
// What content.js sends after reading one detail.
const refresh = (w, d, extra = {}) => {
  const keep = T().tipChildren(d);
  return w.send({ type: 'og-store', runId: 'r1', store: 'target', gen: 0, orders: T().normalizeAll(d), reconciled: keep ? [{ id: d.order_number, channel: 'online', keep }] : [], ...extra }, w.tab);
};
const kept = (w) => Object.keys(w.local.data['orders.target']).sort();
const P = '900000000071';

test('a full parent read removes or replaces its stale tip record; an unclear one does not', async () => {
  const w = await started();
  await refresh(w, tipDetail(P, 3));
  assert.deepEqual(kept(w), [P, `T${P}`]);
  await refresh(w, tipDetail(P, 3, { paid: 'unmatched' }));
  assert.deepEqual(kept(w), [P, `T${P}`]);
  await refresh(w, { ...tipDetail(P, 0), payments: [] });
  assert.deepEqual(kept(w), [P, `T${P}`]);
  await refresh(w, tipDetail(P, 4, { number: 'T2NEW' }));
  assert.deepEqual(kept(w), [P, 'T2NEW']);
  const r = await refresh(w, tipDetail(P, 4, { paid: 'same' }));
  assert.equal(r.removed, 1);
  assert.deepEqual(kept(w), [P]);
});

test('reconcile needs the parent accepted in the same batch; imports never remove', async () => {
  const w = await started();
  await refresh(w, tipDetail(P, 3));
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', gen: 0, orders: [], reconciled: [{ id: P, channel: 'online', keep: [] }] }, w.tab);
  await refresh(w, tipDetail(P, 0), { orders: [{ ...order(P), orderDate: 'junk' }] });
  await w.send({ type: 'og-import', store: 'target', gen: 0, orders: [order(P)], reconciled: [{ id: P, channel: 'online', keep: [] }] }, w.page);
  assert.deepEqual(kept(w), [P, `T${P}`]);
});

test('a cancelled parent takes its tip record with it', async () => {
  const w = await started();
  await refresh(w, tipDetail(P, 3));
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', gen: 0, orders: [], cancelled: [{ id: P, channel: 'store' }] }, w.tab);
  assert.equal(kept(w).length, 2);
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', gen: 0, orders: [], cancelled: [{ id: P, channel: 'online' }] }, w.tab);
  assert.deepEqual(kept(w), []);
});

test('the same number in two channels is two orders; legacy and channel-less data is preserved', async () => {
  const w = await started();
  const online = order(P);
  const store = { ...order(P), channel: 'store' };
  w.local.data['orders.target'] = { [P]: store }; // old layout: a store receipt under its bare number
  let r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', gen: 0, orders: [online] }, w.tab);
  assert.equal(r.added, 1);
  assert.deepEqual(kept(w), [P, `store:${P}`]);
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', gen: 0, orders: [], cancelled: [{ id: P, channel: 'store' }] }, w.tab);
  assert.deepEqual(kept(w), [P]);
  // an import row without a channel matches the only kept copy of that number
  w.local.data['orders.target'] = { [`store:${P}`]: store };
  const { channel, ...bare } = store;
  r = await w.send({ type: 'og-import', store: 'target', gen: 0, orders: [bare] }, w.page);
  assert.equal(r.added, 0);
  assert.deepEqual(kept(w), [`store:${P}`]);
  // a kept copy without a channel is not duplicated by a store receipt
  w.local.data['orders.target'] = { [P]: bare };
  r = await w.send({ type: 'og-store', runId: 'r1', store: 'target', gen: 0, orders: [store] }, w.tab);
  assert.equal(r.updated, 1);
  assert.deepEqual(kept(w), [`store:${P}`]);
});

test('charges[] survives import, export and a later grab, and reads the same in the importer', async () => {
  const { parseCharges } = await import('../../walmart-actual/lib/plan.mjs');
  const charges = [1080, '$10.80', { amount: -500, last4: '1111', date: '2026-11-03' }, { amount: '$5.80', card: 'Ending in 2222', date: 'Nov 4, 2026', account: 'Card B', extra: 'x' }];
  const w = await started();
  await w.send({ type: 'og-import', store: 'target', gen: 0, orders: [order(P)] }, w.page);
  const r = await w.send({ type: 'og-import', store: 'target', gen: 0, orders: [{ ...order(P), charges }] }, w.page);
  assert.equal(r.updated, 1); // adds charges to an otherwise identical kept copy
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', gen: 0, orders: [order(P)] }, w.tab);
  const saved = w.local.data['orders.target'][P];
  const exported = JSON.parse(load(['providers/util.js', 'lib/export.js']).OG_EXPORT.toJSON([saved]))[0];
  const plain = (v) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(parseCharges(exported)), plain(parseCharges({ charges })));
  assert.deepEqual(plain(readers.OG_UTIL.validateOrder(exported, 'target').order.charges), plain(saved.charges));
});

test('an import can correct just the documented charges without replacing other receipt fields', async () => {
  const w = worker();
  const put = (charges) => w.send({ type: 'og-import', store: 'target', gen: 0, orders: [{ ...order(P), charges }] }, w.page);
  await put([2208]);
  assert.equal((await put([1104, 1104])).updated, 1);
  await put(undefined);
  assert.deepEqual(Array.from(w.local.data['orders.target'][P].charges, (c) => c.amount), [1104, 1104]);
});

test('a channel-less correction inherits the stored channel and updates charges', async () => {
  const w = worker();
  const send = (row) => w.send({ type: 'og-import', store: 'target', gen: 0, orders: [row] }, w.page);
  const { channel, ...bare } = order(P);
  await send({ ...bare, channel: 'store', charges: [2208] });
  const result = await send({ ...bare, charges: [1200, 1008] });
  assert.equal(result.updated, 1);
  assert.deepEqual(kept(w), [`store:${P}`]);
  assert.deepEqual(Array.from(w.local.data['orders.target'][`store:${P}`].charges, (c) => c.amount), [1200, 1008]);
});

test('explicit channels resolve a legacy import once in either arrival order', async () => {
  for (const channels of [['store', 'online'], ['online', 'store']]) {
    for (const together of [true, false]) {
      const w = worker();
      const put = (orders) => w.send({ type: 'og-import', store: 'target', gen: 0, orders }, w.page);
      const { channel, ...bare } = order(P);
      await put([bare]);
      const rows = channels.map((value) => ({ ...bare, channel: value }));
      if (together) await put(rows);
      else for (const row of rows) await put([row]);
      assert.deepEqual(kept(w), [P, `store:${P}`]);
      const map = w.local.data['orders.target'];
      assert.equal(map[P].channel, 'online');
      assert.equal(map[`store:${P}`].channel, 'store');
    }
  }
});

test('unreadable charges[] rejects the order instead of dropping them', async () => {
  const w = worker();
  for (const charges of ['x', [0], [{ amount: 'abc' }], [{ amount: 5, date: '2026-02-31' }], [{ amount: 5, card: '12' }], [{}], [1.5]]) {
    const r = await w.send({ type: 'og-import', store: 'target', gen: 0, orders: [{ ...order(P), charges }] }, w.page);
    assert.equal(r.rejected.length, 1, JSON.stringify(charges));
  }
  assert.equal(w.local.data['orders.target']?.[P], undefined);
});

test('a channel-less receipt can be identified later, but an explicit online order stays separate', async () => {
  const receipt = { ...order(P), channel: 'store' };
  const { channel, ...bare } = receipt;
  const w = await started();
  await w.send({ type: 'og-import', store: 'target', gen: 0, orders: [bare] }, w.page);
  assert.equal(w.local.data['orders.target'][P].channel, undefined);
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', gen: 0, orders: [receipt] }, w.tab);
  assert.deepEqual(kept(w), [`store:${P}`]);
  w.local.data['orders.target'] = { [P]: { ...receipt, channel: 'online' } };
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', gen: 0, orders: [receipt] }, w.tab);
  assert.deepEqual(kept(w), [P, `store:${P}`]);
  w.local.data['orders.target'] = { [P]: { ...receipt, channel: 'online', orderTotal: '$99.00' } };
  await w.send({ type: 'og-store', runId: 'r1', store: 'target', gen: 0, orders: [receipt] }, w.tab);
  assert.deepEqual(kept(w), [P, `store:${P}`]);
});
