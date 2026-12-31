import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, fakeTimers, READERS, targetOnline, targetStore, costcoReceipt } from './helpers.mjs';

const KEY = 'abcdef0123456789abcdef0123456789abcdef01';
const body = (o, status = 200) => ({ ok: status < 400, status, json: async () => o, text: async () => JSON.stringify(o) });

// Sandbox with content.js on a store page. `api(url)` answers fetches; `readerEntries` is what the
// page hook would hand over for Costco.
function page({ href = 'https://www.target.com/orders', api, readerEntries = null, storeReply, jobReply, dropped, globals = {}, htmlOf = '<html></html>', dumpEntries = null } = {}) {
  const timers = fakeTimers();
  const sent = [];
  const fetched = [];
  const listeners = [];
  const winListeners = [];
  let ctx;
  const chrome = {
    runtime: {
      id: 'ext',
      onMessage: { addListener: (f) => listeners.push(f) },
      sendMessage: async (m) => {
        sent.push(JSON.parse(JSON.stringify(m)));
        if (m.type === 'og-store') return storeReply ? storeReply(m) : { ok: true, added: m.orders.length, updated: 0, unchanged: 0, rejected: [] };
        if (m.type === 'og-job' && jobReply) return jobReply(m);
        return { ok: true, applied: true };
      },
    },
  };
  const window = {
    addEventListener: (t, f) => { if (t === 'message') winListeners.push(f); },
    removeEventListener: (t, f) => { const i = winListeners.indexOf(f); if (i >= 0) winListeners.splice(i, 1); },
    postMessage: (d) => {
      const answer = d.type === 'get-target-key' ? { key: KEY } : d.type === 'reader-data' ? { entries: readerEntries, dropped } : d.type === 'dump' && dumpEntries ? { entries: dumpEntries } : null;
      if (answer && (d.type !== 'reader-data' || readerEntries)) queueMicrotask(() => [...winListeners].forEach((f) => f({ source: window, data: { source: 'order-grabber-main', nonce: d.nonce, ...answer } })));
    },
  };
  ctx = load(['lib/redact.js', ...READERS, 'content.js'], {
    chrome, window, location: { href, origin: new URL(href).origin },
    fetch: async (url) => { fetched.push(url); return api(url, ctx); },
    Date: timers.Date, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    document: { title: 't', documentElement: { outerHTML: htmlOf } },
    ...globals,
  });
  window.postMessage.bind(window);
  ctx.window = window; // content.js compares ev.source with window
  const msg = (m) => new Promise((resolve) => { const async = listeners[0](m, {}, resolve); if (!async && async !== undefined) {} });
  const jobs = () => sent.filter((m) => m.type === 'og-job');
  const stored = () => sent.filter((m) => m.type === 'og-store').flatMap((m) => m.orders);
  const finished = async () => {
    for (let i = 0; i < 20000; i++) {
      const last = jobs().at(-1)?.patch?.state;
      if (last && !['starting', 'running'].includes(last)) return last;
      await new Promise((r) => setImmediate(r));
    }
    throw new Error('grab did not finish');
  };
  return { msg, sent, fetched, jobs, stored, finished, listeners, ctx: () => ctx };
}

// A Target with `online` online orders (10 per page) and the given in-store receipts.
const targetApi = ({ online = 25, stores = ['1111-2222-3333-0001', '1111-2222-3333-0002'], dateOf = () => '2026-11-02T15:00:00Z', detail } = {}) => (url) => {
  const u = new URL(url);
  const ids = Array.from({ length: online }, (_, i) => `9120000${String(i).padStart(5, '0')}`);
  if (u.pathname.endsWith('/orders/history')) {
    const p = Number(u.searchParams.get('page_number'));
    return body({ orders: ids.slice((p - 1) * 10, p * 10).map((order_number) => ({ order_number, order_date: dateOf(order_number) })), total_pages: Math.ceil(online / 10) });
  }
  if (u.pathname.includes('guest_order_aggregations')) return body({ orders: stores.map((store_receipt_id) => ({ store_receipt_id, placed_date: '2026-11-03' })), total_pages: 1 });
  const m = u.pathname.match(/\/orders\/([^/]+)\/store$/);
  if (m) return body(targetStore({ id: m[1] }));
  const id = u.pathname.split('/').pop();
  return detail ? detail(id) : body(targetOnline({ id, date: dateOf(id) }));
};
const grab = (p, extra = {}) => p.msg({ type: 'og-grab', runId: 'run1', gen: 0, known: [], ...extra });
const details = (p) => p.fetched.filter((u) => /post_orders\/v1\/(\d|orders\/[^/]+\/store)/.test(new URL(u).pathname.replace('/post_orders/v1/orders/history', '')));

test('full grab: lists, skips known orders, saves in batches of 10, reports done', async () => {
  const p = page({ api: targetApi() });
  const known = Array.from({ length: 20 }, (_, i) => `9120000${String(i).padStart(5, '0')}`).concat(['store:1111-2222-3333-0001']);
  assert.equal(JSON.stringify(await grab(p, { known })), JSON.stringify({ ok: true, runId: 'run1' }));
  assert.equal(await p.finished(), 'done');
  assert.equal(details(p).length, 6); // 5 online + 1 in store
  assert.equal(p.stored().length, 6);
  const batches = p.sent.filter((m) => m.type === 'og-store');
  assert.ok(batches.every((b) => b.orders.length <= 10 && b.runId === 'run1' && b.gen === 0));
});

test('saves every 10 orders as it goes (not only at the end)', async () => {
  const p = page({ api: targetApi({ online: 25, stores: [] }) });
  await grab(p);
  await p.finished();
  assert.deepEqual(p.sent.filter((m) => m.type === 'og-store').map((b) => b.orders.length), [10, 10, 5]);
});

test('a second grab in the same tab is refused while one runs', async () => {
  const p = page({ api: targetApi() });
  await grab(p);
  const second = await grab(p, { runId: 'run2' });
  assert.match(second.error, /already running/);
  await p.finished();
});

test('Stop: no more requests, orders so far are kept, state "stopped"', async () => {
  let n = 0;
  const p = page({
    api: (url, ctx) => {
      if (/\/post_orders\/v1\/9120/.test(url) && ++n === 3) p.listeners[0]({ type: 'og-stop', runId: 'run1' }, {}, () => {});
      return targetApi({ stores: [] })(url);
    },
  });
  await grab(p);
  assert.equal(await p.finished(), 'stopped');
  assert.equal(details(p).length, 3);
  assert.equal(p.stored().length, 3);
});

test('Stop during a rate-limit wait does not keep retrying', async () => {
  let calls = 0;
  const p = page({
    api: (url) => {
      if (/\/post_orders\/v1\/9120/.test(url)) {
        calls++;
        if (calls === 1) setImmediate(() => p.listeners[0]({ type: 'og-stop', runId: 'run1' }, {}, () => {}));
        return body({}, 429);
      }
      return targetApi({ stores: [] })(url);
    },
  });
  await grab(p);
  assert.equal(await p.finished(), 'stopped');
  assert.equal(calls, 1);
});

test('errors: 404 is not retried and its message has no response text', async () => {
  const p = page({ api: targetApi({ online: 2, stores: [], detail: () => ({ ...body({ secret: 'PRIVATE' }, 404), text: async () => 'PRIVATE PAGE TEXT' }) }) });
  await grab(p);
  await p.finished();
  const failed = p.jobs().flatMap((j) => j.patch.failed ?? []);
  assert.equal(failed.length, 2);
  assert.match(failed[0].why, /HTTP 404/);
  assert.doesNotMatch(JSON.stringify(p.sent), /PRIVATE/);
  assert.equal(details(p).length, 2);
});

test('Target answering with a different order is a failure, not a save', async () => {
  const p = page({ api: targetApi({ online: 1, stores: [], detail: () => body(targetOnline({ id: '999999999999' })) }) });
  await grab(p);
  await p.finished();
  assert.equal(p.stored().length, 0);
  assert.match(p.jobs().flatMap((j) => j.patch.failed ?? [])[0].why, /answered with 999999999999/);
});

test('retry fetches only the failed orders, without listing', async () => {
  const p = page({ api: targetApi() });
  await grab(p, { onlyIds: [{ id: '912000000003', channel: 'online' }, { id: '1111-2222-3333-0002', channel: 'store' }] });
  await p.finished();
  assert.equal(p.fetched.length, 2);
  assert.equal(p.stored().length, 2);
});

test('date range: stops paging once a whole page is older, filters by the order\'s own date', async () => {
  // 30 orders, newest first, one day apart starting 2026-11-30
  const dateOf = (id) => { const i = Number(id.slice(-5)); const d = new Date(Date.UTC(2026, 10, 30 - i)); return d.toISOString(); };
  const p = page({ api: targetApi({ online: 30, stores: [], dateOf }) });
  await grab(p, { from: '2026-11-25', to: '2026-11-28' });
  await p.finished();
  const lists = p.fetched.filter((u) => u.includes('/orders/history'));
  assert.equal(lists.length, 2); // page 2 is all older than the start: stop there
  assert.deepEqual(p.stored().map((o) => o.orderDate), ['Nov 28, 2026', 'Nov 27, 2026', 'Nov 26, 2026', 'Nov 25, 2026']);
});

test('an inverted date range is refused', async () => {
  const p = page({ api: targetApi() });
  assert.match((await grab(p, { from: '2026-12-01', to: '2026-11-01' })).error, /start date is after/);
});

test('clearing kept orders during a grab stops it with the reason', async () => {
  const p = page({ api: targetApi({ online: 25, stores: [] }), storeReply: () => ({ refused: true, reason: 'the kept orders were cleared after this grab started' }) });
  await grab(p);
  assert.equal(await p.finished(), 'failed');
  assert.match(p.jobs().at(-1).patch.text, /cleared/);
  assert.ok(details(p).length <= 10);
});

test('a rejected worker write: nothing is lost silently; every order in the batch is listed as failed with its channel; the grab stops', async () => {
  const p = page({ api: targetApi({ online: 25, stores: [] }), storeReply: () => ({ ok: false, error: 'QUOTA_BYTES quota exceeded' }) });
  await grab(p);
  assert.equal(await p.finished(), 'failed');
  assert.match(p.jobs().at(-1).patch.text, /could not keep orders: QUOTA_BYTES/);
  const failed = p.jobs().flatMap((j) => j.patch.failed ?? []);
  assert.equal(failed.length, 10); // the first batch of 10, all of them
  assert.ok(failed.every((f) => f.channel === 'online' && /^9120000000\d\d$/.test(f.id) && /not saved/.test(f.why)));
  assert.equal(p.sent.filter((m) => m.type === 'og-store').length, 2); // one try plus one retry, then stop
  assert.ok(details(p).length <= 10);
});

test('a lost acknowledgement after a successful write: the batch is resent, and saving it twice is harmless', async () => {
  let n = 0; const seen = new Map();
  const p = page({
    api: targetApi({ online: 10, stores: [] }),
    storeReply: (m) => {
      for (const o of m.orders) seen.set(o.orderNumber, (seen.get(o.orderNumber) ?? 0) + 1); // "worker" saved it
      if (++n === 1) throw new Error('The message port closed before a response was received.');
      return { ok: true, added: 0, updated: 0, unchanged: m.orders.length, rejected: [] };
    },
  });
  await grab(p);
  assert.equal(await p.finished(), 'done');
  assert.equal(n, 2);
  assert.equal(p.jobs().flatMap((j) => j.patch.failed ?? []).length, 0);
  assert.equal(seen.size, 10);
  const batches = p.sent.filter((m) => m.type === 'og-store');
  assert.deepEqual(batches[0].orders, batches[1].orders); // identical resend
});

test('extension reloaded mid-grab: the grab stops with a clear message and the batch is listed as failed', async () => {
  const p = page({ api: targetApi({ online: 25, stores: [] }), storeReply: () => { throw new Error('Extension context invalidated.'); } });
  await grab(p);
  assert.equal(await p.finished(), 'failed');
  assert.match(p.jobs().at(-1).patch.text, /Extension was reloaded — reload this page and grab again/);
  assert.equal(p.jobs().flatMap((j) => j.patch.failed ?? []).length, 10);
  assert.equal(p.sent.filter((m) => m.type === 'og-store').length, 1); // no pointless second try
});

test('a failed batch can be retried: the same orders go through with onlyIds, no duplicates', async () => {
  const p = page({ api: targetApi({ online: 12, stores: [] }) });
  await grab(p, { onlyIds: [{ id: '912000000003', channel: 'online' }, { id: '912000000003', channel: 'online' }] });
  await p.finished();
  assert.deepEqual(p.stored().map((o) => o.orderNumber), ['912000000003']);
});

test('the date range is sent with each batch so the worker can apply it to removals', async () => {
  const p = page({ api: targetApi({ online: 1, stores: [] }) });
  await grab(p, { from: '2026-11-01', to: '2026-11-30' });
  await p.finished();
  assert.deepEqual(p.sent.find((m) => m.type === 'og-store').range, { from: '2026-11-01', to: '2026-11-30' });
});

test('target list: paging stops at the padded cutoff (start date minus 3 days), not the raw start date', async () => {
  // dates, one per order, newest first. Page 1 = 12-10..12-01, page 2 = 11-30..11-21, page 3 would be older.
  const dateOf = (id) => new Date(Date.UTC(2026, 11, 10 - Number(id.slice(-5)))).toISOString();
  // start 12-03 -> padded cutoff 11-30. Page 1 has dates >= 12-01, so continue; page 2 has 11-30 (== cutoff, not before) so continue; page 3 all < cutoff: stop.
  const p = page({ api: targetApi({ online: 40, stores: [], dateOf }) });
  await grab(p, { from: '2026-12-03', to: '2026-12-10' });
  await p.finished();
  const lists = p.fetched.filter((u) => u.includes('/orders/history'));
  assert.equal(lists.length, 3);
  // an order dated 3 days before the start (list date) is still looked at, and the final filter keeps only the real range
  assert.ok(details(p).some((u) => u.endsWith('912000000008')));
  assert.deepEqual(p.stored().map((o) => o.orderDate).at(-1), 'Dec 3, 2026');
});

test('target list: a page whose rows are all before the raw start date but inside the buffer does not stop the scan', async () => {
  // page 1: 12-04..11-25 (10 rows); start 12-07 -> raw start would stop after page 1? rows 12-04.. are all < 12-07 -> raw logic stops,
  // padded cutoff is 12-04 so row 12-04 is not before it -> must continue to page 2.
  const dateOf = (id) => new Date(Date.UTC(2026, 11, 4 - Number(id.slice(-5)))).toISOString();
  const p = page({ api: targetApi({ online: 20, stores: [], dateOf }) });
  await grab(p, { from: '2026-12-07' });
  await p.finished();
  assert.equal(p.fetched.filter((u) => u.includes('/orders/history')).length, 2);
});

test('target list: a changed HTTP-200 response shape is an error, not an empty list', async () => {
  const p = page({ api: (url) => (new URL(url).pathname.endsWith('/orders/history') ? body({ results: [], totalPages: 1 }) : targetApi({ stores: [] })(url)) });
  await grab(p);
  assert.equal(await p.finished(), 'failed');
  assert.match(p.jobs().at(-1).patch.text, /unexpected shape/);
  assert.equal(p.stored().length, 0);
});

test('target list: a bad page after the first marks the scan INCOMPLETE and says so', async () => {
  const p = page({
    api: (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/orders/history') && u.searchParams.get('page_number') === '2') return body({ oops: true });
      return targetApi({ online: 25, stores: [] })(url);
    },
  });
  await grab(p);
  assert.equal(await p.finished(), 'done');
  const last = p.jobs().at(-1).patch;
  assert.equal(last.incomplete, true);
  assert.match(last.note, /INCOMPLETE/);
  assert.match(p.jobs().flatMap((j) => j.patch.failed ?? [])[0].why, /list may be incomplete/);
  assert.equal(p.stored().length, 10); // page 1 still saved
});

test('Save sample: URL query/fragment, meta content, data-* values and token-shaped values are all gone; structure stays', async () => {
  const html = '<html><head><meta name="csrf" content="META-SECRET"><link href="/s.css?v=LINKQ"></head><body><a href="https://www.target.com/o?code=HREFQ#frag-FRAG">x</a>'
    + '<form action=\'/post?sid=ACTIONQ\'><div data-user="DATA-SECRET" data-x=1 id="keep">Order 123</div></form><img src="/i.png?t=SRCQ" srcset="/a.png?q=SETQ 1x, /b.png?q=SETQ2 2x"></body></html>';
  const p = page({ api: targetApi(), htmlOf: html, href: 'https://www.target.com/orders?token=URLQ#access_token=FRAGTOK' });
  p.ctx().OG_VERSION = 'x';
  const r = await p.msg({ type: 'og-sample' });
  const text = JSON.stringify(r);
  assert.doesNotMatch(text, /URLQ|FRAGTOK|META-SECRET|LINKQ|HREFQ|FRAG\b|ACTIONQ|DATA-SECRET|SRCQ|SETQ/);
  assert.equal(r.url, 'https://www.target.com/orders');
  assert.match(r.html, /Order 123/);
  assert.match(r.html, /<meta name="csrf" content="\[removed\]">/);
  assert.match(r.html, /href="https:\/\/www\.target\.com\/o"/);
  assert.match(r.html, /data-user="\[removed\]"/);
  assert.match(r.html, /id="keep"/);
  assert.match(r.html, /srcset="\/a\.png 1x, \/b\.png 2x"/);
});

test('Save sample: the final object goes through the redactor (secret-keyed value in captured data is replaced)', async () => {
  const p = page({ api: targetApi(), dumpEntries: [{ url: 'https://x.example/a', body: { access_token: 'ZZZ-SECRET', ok: 1 } }] });
  const r = await p.msg({ type: 'og-sample' });
  assert.equal(JSON.stringify(r).includes('ZZZ-SECRET'), false);
  assert.equal(r.api[0].body.ok, 1);
});

test('Save sample keeps the page HTML but drops script bodies and value= attributes', async () => {
  const html = '<html><body><script>var t="SECRET-TOKEN"</script><script src="/a.js"></script><input type="hidden" name="csrf" value="HIDDEN-1"><input value=\'HIDDEN-2\'><input value=HIDDEN3><p>Order 123</p></body></html>';
  const p = page({ api: targetApi(), htmlOf: html });
  const r = await p.msg({ type: 'og-sample' });
  assert.match(r.html, /Order 123/);
  assert.match(r.html, /<script src="\/a.js"><\/script>/);
  assert.doesNotMatch(r.html, /SECRET-TOKEN|HIDDEN/);
});

test('extension reloaded: a visible banner is put on the page', async () => {
  const added = [];
  const el = () => ({ setAttribute() {}, style: {}, textContent: '' });
  const p = page({ api: targetApi({ online: 25, stores: [] }), storeReply: () => { throw new Error('Extension context invalidated.'); },
    globals: { document: { title: 't', documentElement: { outerHTML: '' }, createElement: el, body: { appendChild: (e) => added.push(e) } } } });
  await grab(p);
  await p.finished();
  assert.equal(added.length, 1);
  assert.match(added[0].textContent, /Extension was reloaded — reload this page and grab again/);
});

test('worker validation rejections are listed for Retry with id and channel', async () => {
  const p = page({ api: targetApi({ online: 2, stores: [] }), storeReply: () => ({ ok: true, added: 0, updated: 0, unchanged: 0, rejected: ['bad'], rejectedItems: [{ id: '912000000001', channel: 'online', why: 'not kept: item quantity is not a number' }] }) });
  await grab(p);
  assert.equal(await p.finished(), 'done');
  assert.deepEqual(p.jobs().flatMap((j) => j.patch.failed ?? []), [{ id: '912000000001', channel: 'online', why: 'not kept: item quantity is not a number' }]);
});

test('a refused batch because the run lost its slot stops the grab with the reason', async () => {
  const p = page({ api: targetApi({ online: 25, stores: [] }), storeReply: () => ({ ok: false, lost: true, error: 'This grab no longer owns the store (x)' }) });
  await grab(p);
  assert.equal(await p.finished(), 'failed');
  assert.match(p.jobs().at(-1).patch.text, /no longer owns the store/);
  assert.equal(p.sent.filter((m) => m.type === 'og-store').length, 1); // no retry, no more fetching
  assert.ok(details(p).length <= 10);
  assert.equal(p.jobs().flatMap((j) => j.patch.failed ?? []).length, 0);
});

test('a separately charged tip record: a failed save lists the PARENT id for Retry, tip id in why', async () => {
  const p = page({ api: targetApi({ online: 1, stores: [] }), storeReply: () => ({ ok: false, error: 'boom' }) });
  const T = p.ctx().OG_PROVIDERS.target;
  const orig = T.normalizeAll;
  T.normalizeAll = (d) => { const o = orig(d); return [...o, { ...o[0], orderNumber: '912999999999', parentOrderNumber: o[0].orderNumber, items: [], tip: 200 }]; };
  await grab(p);
  await p.finished();
  const failed = p.jobs().flatMap((j) => j.patch.failed ?? []);
  assert.equal(failed.length, 2);
  assert.ok(failed.every((f) => f.id === '912000000000' && f.channel === 'online'));
  assert.ok(failed.some((f) => /tip record 912999999999/.test(f.why)));
});

test('classify: a free $0 order is counted, not saved, not removed and not a failure; unreadable is a failure', async () => {
  const p = page({ api: targetApi({ online: 2, stores: [] }) });
  const T = p.ctx().OG_PROVIDERS.target;
  T.normalizeAll = () => [];
  T.classify = (d, id) => (id.endsWith('0') ? 'free' : 'unreadable');
  await grab(p);
  await p.finished();
  assert.equal(p.stored().length, 0);
  assert.equal(p.sent.filter((m) => m.type === 'og-store').flatMap((m) => m.cancelled ?? []).length, 0);
  assert.match(p.jobs().at(-1).patch.note, /1 free order\(s\) with nothing paid/);
  assert.equal(p.jobs().flatMap((j) => j.patch.failed ?? []).length, 1);
});

test('target list without total_pages: a full page keeps paging until a short page', async () => {
  const ids = Array.from({ length: 14 }, (_, i) => `9120000${String(i).padStart(5, '0')}`);
  const p = page({ api: (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/orders/history')) { const pg = Number(u.searchParams.get('page_number')); return body({ orders: ids.slice((pg - 1) * 10, pg * 10).map((order_number) => ({ order_number, order_date: '2026-11-02' })) }); }
    return targetApi({ online: 14, stores: [] })(url);
  } });
  await grab(p);
  assert.equal(await p.finished(), 'done');
  assert.equal(p.fetched.filter((u) => u.includes('/orders/history')).length, 2);
  assert.equal(p.stored().length, 14);
});

test('target list without total_pages: a repeated page stops the scan, marked incomplete, rows kept', async () => {
  const same = Array.from({ length: 10 }, (_, i) => ({ order_number: `9120000${String(i).padStart(5, '0')}`, order_date: '2026-11-02' }));
  const p = page({ api: (url) => (new URL(url).pathname.endsWith('/orders/history') ? body({ orders: same }) : targetApi({ online: 10, stores: [] })(url)) });
  await grab(p);
  assert.equal(await p.finished(), 'done');
  assert.equal(p.fetched.filter((u) => u.includes('/orders/history')).length, 2);
  assert.equal(p.jobs().at(-1).patch.incomplete, true);
  assert.equal(p.stored().length, 10);
});

test('target list without total_pages: stops after 100 pages, incomplete', async () => {
  let n = 0;
  const p = page({ api: (url) => {
    if (new URL(url).pathname.endsWith('/orders/history')) { const k = ++n; return body({ orders: Array.from({ length: 10 }, (_, i) => ({ order_number: `8${String(k).padStart(3, '0')}${String(i).padStart(8, '0')}`, order_date: '2026-11-02' })) }); }
    return body({}, 404);
  } });
  await grab(p);
  await p.finished();
  assert.equal(n, 100);
  assert.equal(p.jobs().at(-1).patch.incomplete, true);
});

test('in-store list failing keeps the online list\'s work (incomplete, not discarded)', async () => {
  const p = page({ api: (url) => (new URL(url).pathname.includes('guest_order_aggregations') ? body({ nope: 1 }) : targetApi({ online: 3, stores: [] })(url)) });
  await grab(p);
  assert.equal(await p.finished(), 'done');
  assert.equal(p.stored().length, 3);
  assert.equal(p.jobs().at(-1).patch.incomplete, true);
});

test('the page moves the job to "running" with its first progress message, once', async () => {
  const p = page({ api: targetApi({ online: 2, stores: [] }) });
  await grab(p);
  await p.finished();
  const states = p.jobs().map((j) => j.patch.state).filter(Boolean);
  assert.deepEqual(states, ['starting', 'running', 'done']);
  const firstProgress = p.jobs().find((j) => j.patch.text && j.patch.text !== 'Starting…');
  assert.equal(firstProgress.patch.state, 'running');
});

test('declared total_pages is followed to the end, even past 100 pages', async () => {
  const p = page({ api: (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/orders/history')) { const pg = Number(u.searchParams.get('page_number')); return body({ total_pages: 101, orders: pg <= 101 ? [{ order_number: `7${String(pg).padStart(11, '0')}`, order_date: '2026-11-02' }] : [] }); }
    if (u.pathname.includes('guest_order_aggregations')) return body({ orders: [], total_pages: 1 });
    return body({}, 404);
  } });
  await grab(p);
  await p.finished();
  assert.equal(p.fetched.filter((u) => u.includes('/orders/history')).length, 101);
  assert.notEqual(p.jobs().at(-1).patch.incomplete, true);
});

test('no page count and a short last page: the note says coverage was inferred (not INCOMPLETE)', async () => {
  const ids = Array.from({ length: 14 }, (_, i) => `9120000${String(i).padStart(5, '0')}`);
  const p = page({ api: (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/orders/history')) { const pg = Number(u.searchParams.get('page_number')); return body({ orders: ids.slice((pg - 1) * 10, pg * 10).map((order_number) => ({ order_number, order_date: '2026-11-02' })) }); }
    return targetApi({ online: 14, stores: [] })(url);
  } });
  await grab(p);
  await p.finished();
  const last = p.jobs().at(-1).patch;
  assert.match(last.note, /coverage inferred \(no page count from Target\)/);
  assert.doesNotMatch(last.note, /INCOMPLETE/);
  assert.equal(last.incomplete, false);
});

test('a page that repeats an EARLIER (not adjacent) page stops the scan as INCOMPLETE', async () => {
  const mk = (k) => Array.from({ length: 10 }, (_, i) => ({ order_number: `9${k}0000${String(i).padStart(6, '0')}`, order_date: '2026-11-02' }));
  const pages = { 1: mk(1), 2: mk(2), 3: mk(1) };
  const p = page({ api: (url) => (new URL(url).pathname.endsWith('/orders/history') ? body({ orders: pages[new URL(url).searchParams.get('page_number')] ?? mk(9) }) : targetApi({ online: 20, stores: [] })(url)) });
  await grab(p);
  await p.finished();
  assert.equal(p.fetched.filter((u) => u.includes('/orders/history')).length, 3);
  assert.equal(p.jobs().at(-1).patch.incomplete, true);
});

test('Save sample: url(...) inside style attributes loses its query and fragment', async () => {
  const html = '<div style="background:url(\'/a.png?tok=STYLEQ#f1\') no-repeat"></div><div style=\'background-image:url("https://cdn.example/b.png?sig=STYLEQ2")\'></div><i style="color:red"></i>';
  const p = page({ api: targetApi(), htmlOf: html });
  const r = await p.msg({ type: 'og-sample' });
  assert.doesNotMatch(r.html, /STYLEQ|f1/);
  assert.match(r.html, /url\(\/a\.png\) no-repeat/);
  assert.match(r.html, /url\(https:\/\/cdn\.example\/b\.png\)/);
  assert.match(r.html, /style="color:red"/);
});

test('og-resume: alive runner answers alive:true and sends a running update; no runner or another run id answers alive:false', async () => {
  const p = page({ api: targetApi({ online: 25, stores: [] }) });
  const ask = (m, sender = {}) => new Promise((resolve) => { p.listeners[0](m, sender, resolve); });
  assert.deepEqual(JSON.parse(JSON.stringify(await ask({ type: 'og-resume', runId: 'run1' }))), { ok: true, alive: false }); // nothing running yet
  await grab(p);
  const before = p.jobs().length;
  assert.deepEqual(JSON.parse(JSON.stringify(await ask({ type: 'og-resume', runId: 'other' }))), { ok: true, alive: false });
  assert.equal(p.jobs().length, before);
  assert.deepEqual(JSON.parse(JSON.stringify(await ask({ type: 'og-resume', runId: 'run1' }))), { ok: true, alive: true, runId: 'run1', applied: true });
  const last = p.jobs().at(-1);
  assert.equal(last.patch.state, 'running');
  assert.equal(last.runId, 'run1');
  await p.finished();
  assert.equal((await ask({ type: 'og-resume', runId: 'run1' })).alive, false); // finished
});

test('og-resume: the renewal is awaited; a refused renewal (another tab took over) answers alive:false and stops the runner', async () => {
  let taken = false;
  const p = page({ api: targetApi({ online: 25, stores: [] }), jobReply: (m) => (taken && m.patch.state === 'running' ? { ok: true, applied: false } : { ok: true, applied: true }) });
  const ask = (m) => new Promise((resolve) => { p.listeners[0](m, {}, resolve); });
  await grab(p);
  const ok = JSON.parse(JSON.stringify(await ask({ type: 'og-resume', runId: 'run1' })));
  assert.deepEqual(ok, { ok: true, alive: true, runId: 'run1', applied: true });
  taken = true; // another tab reserves the store between the panel's read and this renewal
  assert.deepEqual(JSON.parse(JSON.stringify(await ask({ type: 'og-resume', runId: 'run1' }))), { ok: true, alive: false });
  assert.equal(await p.finished(), 'stopped');
  assert.ok(p.fetched.filter((u) => /post_orders\/v1\/9120/.test(u)).length <= 10);
});

test('a stopping same-tab runner answers alive:false; a new grab is refused only until it has really stopped', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  let n = 0;
  const p = page({ api: async (url) => { if (/\/post_orders\/v1\/9120/.test(url) && ++n === 2) await gate; return targetApi({ online: 25, stores: [] })(url); } });
  const ask = (m) => new Promise((resolve) => { p.listeners[0](m, {}, resolve); });
  await grab(p);
  while (n < 2) await new Promise((r) => setImmediate(r));
  await ask({ type: 'og-stop', runId: 'run1' });
  assert.equal((await ask({ type: 'og-resume', runId: 'run1' })).alive, false);
  assert.match((await grab(p, { runId: 'run2' })).error, /still stopping/);
  release();
  assert.equal(await p.finished(), 'stopped');
  const again = await grab(p, { runId: 'run2' });
  assert.equal(again.ok, true);
  assert.equal(again.runId, 'run2');
});

test('costco: the job moves to "running" when reading starts', async () => {
  const entry = { url: 'https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql', body: JSON.stringify({ data: { receiptsWithCounts: { receipts: [costcoReceipt()] } } }) };
  const p = page({ href: 'https://www.costco.com/myaccount/', api: () => body({}), readerEntries: [entry] });
  await grab(p);
  assert.equal(await p.finished(), 'done');
  assert.deepEqual(p.jobs().map((j) => j.patch.state).filter(Boolean), ['starting', 'running', 'done']);
});

test('costco: no receipts loaded is an error, not "0 orders"', async () => {
  const p = page({ href: 'https://www.costco.com/myaccount/', api: () => body({}), readerEntries: [] });
  await grab(p);
  assert.equal(await p.finished(), 'failed');
  assert.match(p.jobs().at(-1).patch.text, /No Costco receipts loaded yet/);
});

test('costco: only the receipts endpoint is read; partial receipts are counted, not saved', async () => {
  const entry = (url, receipts) => ({ url, body: JSON.stringify({ data: { receiptsWithCounts: { receipts } } }) });
  const p = page({
    href: 'https://www.costco.com/myaccount/', api: () => body({}),
    readerEntries: [
      entry('https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql', [costcoReceipt(), costcoReceipt({ transactionNumber: 9, transactionDate: null })]),
      entry('https://evil.example/ebusiness/order/v1/orders/graphql', [costcoReceipt({ transactionNumber: 666 })]),
    ],
  });
  await grab(p);
  assert.equal(await p.finished(), 'done');
  assert.deepEqual(p.stored().map((o) => o.orderNumber), ['1-2-3-2026-10-30']);
  assert.match(p.jobs().at(-1).patch.note, /1 complete receipt.*1 listed without details/);
});

test('an order Target now reports as cancelled ($0) is sent for removal', async () => {
  const p = page({ api: targetApi({ online: 2, stores: [], detail: (id) => { const d = targetOnline({ id, summary: { grand_total: 0, total_taxes: 0 } }); d.packages[0].order_lines.forEach((l) => { l.cancellation = { cancel_reason_code: 'X' }; }); return body(d); } }) });
  await grab(p);
  await p.finished();
  assert.deepEqual(p.sent.filter((m) => m.type === 'og-store').flatMap((m) => m.cancelled), [{ id: '912000000000', channel: 'online' }, { id: '912000000001', channel: 'online' }]);
});

test('a tip record from normalizeAll is saved as its own order; identity check uses the first record only', async () => {
  const p = page({ api: targetApi({ online: 1, stores: [] }) });
  await p.ctx().OG_PROVIDERS.target; // loaded
  const T = p.ctx().OG_PROVIDERS.target;
  const orig = T.normalizeAll;
  T.normalizeAll = (d) => { const o = orig(d); return [...o, { ...o[0], orderNumber: '912999999999', items: [], tip: 200 }]; };
  await grab(p);
  assert.equal(await p.finished(), 'done');
  assert.deepEqual(p.stored().map((o) => o.orderNumber), ['912000000000', '912999999999']);
  // a first record that is not the one asked for is still an error
  const q = page({ api: targetApi({ online: 1, stores: [] }) });
  q.ctx().OG_PROVIDERS.target.normalizeAll = () => [{ orderNumber: '1' }];
  await grab(q);
  await q.finished();
  assert.equal(q.stored().length, 0);
  assert.match(q.jobs().flatMap((j) => j.patch.failed ?? [])[0].why, /answered with 1/);
});

test('an unreadable answer is a failure and never removes a kept order', async () => {
  const p = page({ api: targetApi({ online: 3, stores: [], detail: (id) => body(id.endsWith('0') ? { order_number: id, packages: 'odd' } : id.endsWith('1') ? targetOnline({ id: '999999999999', summary: { grand_total: 0, total_taxes: 0 } }) : {}) }) });
  await grab(p);
  await p.finished();
  assert.equal(p.sent.filter((m) => m.type === 'og-store').flatMap((m) => m.cancelled ?? []).length, 0);
  assert.equal(p.jobs().flatMap((j) => j.patch.failed ?? []).length, 3);
});


// ---------- Amazon grab loop ----------
// The HTML parser is tested in Chromium (amazon.test.mjs); here pages are JSON stand-ins and the
// reader is a stub, so only the loop is under test: years, paging, known-stop, digital, sign-in.
const amazonPage = ({ years, signInAt = null, known = [], breakPage = null }) => {
  let Y0 = null; // the first year requested is "this year"
  const res = (url, payload) => ({ ok: true, status: 200, url, text: async () => JSON.stringify(payload) });
  const p = page({
    href: 'https://www.amazon.com/your-orders/orders',
    api: (url) => {
      const u = new URL(url);
      if (u.pathname === '/your-orders/orders') {
        const y = Number(u.searchParams.get('timeFilter').slice(5));
        if (Y0 == null) Y0 = y;
        const pages = years[Y0 - y] ?? [];
        const pg = Number(u.searchParams.get('page'));
        if (pg === breakPage) return { ok: false, status: 404, url, text: async () => '' };
        return res(url, { offered: years.map((_, i) => Y0 - i), list: { orders: pages[pg] ?? [], hasNext: pg < pages.length - 1 } });
      }
      const id = u.searchParams.get('orderID');
      if (id === signInAt) return { ok: true, status: 200, url: 'https://www.amazon.com/ap/signin?x=1', text: async () => '' };
      return res(url, { order: { store: 'amazon', orderNumber: id, orderDate: 'Dec 1, 2026', orderTotal: '$1.00', items: [{ usItemId: 'B0', productName: 'x', quantity: 1, price: '$1.00' }] } });
    },
    globals: {
      DOMParser: class { parseFromString(s) { const d = JSON.parse(s); return { ...d, querySelectorAll: () => (d.offered ?? []).map((y) => ({ getAttribute: (n) => (n === 'value' ? `year-${y}` : null) })) }; } },
    },
  });
  return p;
};
const stubAmazon = (ctx) => {
  ctx.OG_PROVIDERS.amazon = {
    parseList: (doc) => doc.list,
    parseDetails: (doc, id) => { if (doc.order.orderNumber !== id) throw new Error('different order'); return doc.order; },
    listUrl: (y, pg) => `https://www.amazon.com/your-orders/orders?timeFilter=year-${y}&page=${pg}`,
    detailsUrl: (id) => `https://www.amazon.com/your-orders/order-details?orderID=${id}`,
  };
};
const ids = (prefix, n) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}-0000000-${String(i).padStart(7, '0')}`, date: 'Dec 1, 2026', total: 100 }));

test('amazon: walks years newest first, pages within a year, skips digital orders, fetches details', async () => {
  const p = amazonPage({ years: [[ids('111', 10), [...ids('112', 2), { id: 'D01-0000000-0000001', date: 'Dec 1, 2026', total: 499 }]], [ids('113', 5)], []] });
  stubAmazon(p.ctx());
  await grab(p);
  assert.equal(await p.finished(), 'done');
  assert.equal(p.stored().length, 17);
  const lists = p.fetched.filter((u) => u.includes('/your-orders/orders'));
  assert.equal(lists.length, 4); // year 0 pages 1-2, year -1, year -2 (empty)
  assert.equal(p.fetched.some((u) => u.includes('D01-')), false);
  assert.match(p.jobs().at(-1).patch.note, /17 orders listed, 17 fetched; 1 digital order\(s\) skipped/);
});

test('amazon: pages of orders already kept do not end the listing; older new orders are still found', async () => {
  const kept = [...ids('111', 10), ...ids('112', 10)];
  const p = amazonPage({ years: [[ids('111', 10), ids('112', 10), ids('114', 2)], [ids('113', 5)]] });
  stubAmazon(p.ctx());
  await grab(p, { known: kept.map((o) => o.id) });
  assert.equal(await p.finished(), 'done');
  assert.equal(p.stored().length, 7);
  assert.equal(p.jobs().at(-1).patch.incomplete, false);
});

test('amazon: a list page that fails, repeats or cannot be read marks the scan incomplete', async () => {
  const cases = {
    fails: { years: [[ids('111', 2), ids('112', 2)]], breakPage: 1 },
    'fails on page 1 with a date range': { years: [[ids('111', 2), ids('112', 2)]], breakPage: 1, range: { from: '2026-11-01' } },
    repeats: { years: [[ids('111', 2), ids('111', 2), ids('112', 2)]] },
    empty: { years: [[ids('111', 2), [], ids('112', 2)]] },
  };
  for (const [name, c] of Object.entries(cases)) {
    const p = amazonPage(c);
    stubAmazon(p.ctx());
    await grab(p, c.range);
    assert.equal(await p.finished(), 'done', name);
    assert.equal(p.jobs().at(-1).patch.incomplete, true, name);
    assert.match(p.jobs().at(-1).patch.note, /INCOMPLETE/, name);
  }
});

test('amazon: a sign-in page stops the grab with a clear reason; orders before it are kept', async () => {
  const list = ids('111', 5);
  const p = amazonPage({ years: [[list]], signInAt: list[3].id });
  stubAmazon(p.ctx());
  await grab(p);
  assert.equal(await p.finished(), 'failed');
  assert.match(p.jobs().at(-1).patch.text, /sign in again/);
  assert.equal(p.stored().length, 3);
  assert.equal(p.fetched.some((u) => u.includes(list[4].id)), false);
});

// ---------- Costco: discarded responses ----------
test('costco: responses discarded or cut off before they were read make the scan incomplete', async () => {
  const entry = { url: 'https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql', body: JSON.stringify({ data: { receiptsWithCounts: { receipts: [costcoReceipt()] } } }) };
  for (const [dropped, entries, incomplete] of [[0, [entry], false], [3, [entry], true], [0, [entry, { ...entry, body: '', truncated: true }], true], ['9', [entry], false]]) {
    const p = page({ href: 'https://www.costco.com/myaccount', readerEntries: entries, dropped });
    await grab(p);
    assert.equal(await p.finished(), 'done');
    assert.equal(p.jobs().at(-1).patch.incomplete, incomplete, String(dropped));
    assert.equal(p.stored().length, 1);
    if (incomplete) assert.match(p.jobs().at(-1).patch.note, /INCOMPLETE/);
  }
});

// ---------- Target: a parent and its tip record ----------
test('target: parent, tip record and the reconcile instruction travel in one batch', async () => {
  const tipped = (id) => body({ ...targetOnline({ id }), tip_order: { tip_amount: 3, tip_order_number: `T${id}` } });
  const p = page({ api: targetApi({ online: 12, stores: [], detail: tipped }) });
  await grab(p);
  assert.equal(await p.finished(), 'done');
  const batches = p.sent.filter((m) => m.type === 'og-store');
  assert.equal(batches.flatMap((b) => b.orders).length, 24);
  for (const b of batches) {
    assert.ok(b.orders.length <= 10);
    for (const r of b.reconciled) for (const id of [r.id, ...r.keep]) assert.ok(b.orders.some((o) => o.orderNumber === id), id);
  }
  assert.equal(batches.flatMap((b) => b.reconciled).length, 12);
});

test('target: if saving fails just before a parent and its tip are queued, they are listed for Retry too', async () => {
  const last = '912000000009';
  const detail = (id) => body(id === last ? { ...targetOnline({ id }), tip_order: { tip_amount: 3, tip_order_number: `T${id}` } } : targetOnline({ id }));
  const p = page({ api: targetApi({ online: 10, stores: [], detail }), storeReply: () => ({ ok: false, error: 'QUOTA_BYTES quota exceeded' }) });
  await grab(p);
  assert.equal(await p.finished(), 'failed');
  const failed = p.jobs().flatMap((j) => j.patch.failed ?? []);
  assert.equal(new Set(failed.map((f) => f.id)).size, 10);
  assert.ok(failed.some((f) => f.id === last));
});
