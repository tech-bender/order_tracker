// Service worker: the ONLY writer of kept orders, the keeper of grab status, and the side-panel opener.
// - Writes for one store run one at a time (a queue), so a grab, an import and a clear can never
//   overwrite each other.
// - Grab status lives in chrome.storage.session ("job.<store>"), so a side panel that was closed
//   and reopened (or a worker that restarted) shows where the grab is.
// - Messages are checked: order data must come from a content script on that store's own site,
//   imports and clears only from this extension's own pages.
importScripts('stores.js', 'providers/util.js', 'lib/db.js');

const setPanel = () => chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
chrome.runtime.onInstalled.addListener(setPanel);
chrome.runtime.onStartup.addListener(setPanel);

const queues = {};
const enqueue = (store, fn) => {
  const next = (queues[store] ?? Promise.resolve()).then(fn, fn);
  queues[store] = next.catch(() => {});
  return next;
};

const knownStore = (id) => globalThis.OG_STORES.some((s) => s.id === id);
// An extension page (side panel, or the dashboard, which opens in a browser tab so sender.tab is set).
// Content scripts carry the web page's URL, so the URL check keeps them out.
const fromExtensionPage = (sender) => sender.id === chrome.runtime.id
  && String(sender.url ?? '').startsWith(`chrome-extension://${chrome.runtime.id}/`)
  && (sender.origin == null || sender.origin === `chrome-extension://${chrome.runtime.id}`);
const fromStoreTab = (sender, store) => sender.id === chrome.runtime.id && sender.tab?.id != null
  && globalThis.ogStoreForUrl(sender.url ?? sender.tab.url ?? '')?.id === store;

const jobKey = (store) => `job.${store}`;
const MAX_LIST = 200;
const ACTIVE = ['starting', 'running'];
const STALE_MS = 3 * 60 * 1000; // a reserved/running job with no update for this long is treated as dead
// A job is "live" while its state is starting/running. Its lease (no update for STALE_MS) matters only
// when ANOTHER run wants the store (og-reserve): the same run and tab can always resume and renew it
// (e.g. after the laptop slept), until a newer reservation replaces the job.
const isLive = (job) => !!job && (!job.state || ACTIVE.includes(job.state));
const leaseValid = (job) => Date.now() - Date.parse(job.updatedAt ?? job.startedAt ?? 0) < STALE_MS;
const isActive = isLive;
const getJob = async (store) => (await chrome.storage.session.get(jobKey(store)))[jobKey(store)];

// The side panel asks for a run BEFORE telling the page to start. One run per store: a second start
// while one is active is refused. Check-and-set happens inside the per-store job queue.
// ALL job and order writes for a store go through ONE queue (enqueue(store, ...)), so "is this runner
// still the owner?" and "commit its batch" can never be separated by a reservation or interrupt.
const reserveJob = (store, runId, tabId) => enqueue(store, async () => {
  const cur = await getJob(store);
  if (isLive(cur) && leaseValid(cur)) throw new Error(`A grab is already running for ${store}`);
  const now = new Date().toISOString();
  await chrome.storage.session.set({ [jobKey(store)]: { runId, store, state: 'starting', text: 'Starting…', tabId, failed: [], startedAt: now, updatedAt: now, leaseMs: STALE_MS } });
  return { runId };
});

// Must be called inside enqueue(store, ...). Applies only to the current, active run, from its own tab.
const updateJobNow = async (store, runId, patch, tabId) => {
  const cur = await getJob(store);
  if (!isActive(cur) || cur.runId !== runId) return false; // other run, ended run, or lease expired
  if (tabId != null && cur.tabId != null && cur.tabId !== tabId) return false;
  const next = { ...cur, ...patch, tabId: cur.tabId ?? patch.tabId, updatedAt: new Date().toISOString() };
  if (patch.failed) next.failed = [...(cur.failed ?? []), ...patch.failed].slice(-MAX_LIST);
  if (patch.state && !ACTIVE.includes(patch.state)) next.endedAt = new Date().toISOString();
  await chrome.storage.session.set({ [jobKey(store)]: next });
  return true;
};
const updateJob = (store, runId, patch, tabId) => enqueue(store, () => updateJobNow(store, runId, patch, tabId));

// Ends the current run from outside (tab closed, Stop could not be delivered, start refused by the
// page). Only the run with this runId is touched.
const interruptJob = (store, runId, state, text) => enqueue(store, async () => {
  const cur = await getJob(store);
  if (!cur || cur.runId !== runId || !ACTIVE.includes(cur.state ?? 'starting')) return { applied: false };
  const now = new Date().toISOString();
  await chrome.storage.session.set({ [jobKey(store)]: { ...cur, state, text, updatedAt: now, endedAt: now } });
  return { applied: true };
});
// A closed or navigated-away store tab ends its job.
if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener(async (tabId) => {
    for (const s of globalThis.OG_STORES) {
      const cur = await getJob(s.id);
      if (cur && cur.tabId === tabId && ACTIVE.includes(cur.state ?? 'starting')) await interruptJob(s.id, cur.runId, 'failed', 'The store tab was closed, so the grab stopped. Orders fetched so far are kept.');
    }
  });
}

const reply = (p, send) => {
  p.then((r) => send({ ok: true, ...r }), (e) => send({ ok: false, error: String(e?.message ?? e), ...(e?.stale ? { stale: true } : {}), ...(e?.lost ? { lost: true } : {}) }));
  return true;
};

chrome.runtime.onMessage.addListener((msg, sender, send) => {
  const store = msg?.store;
  if (!knownStore(store)) return false;

  // A batch of orders from a running grab (sent every few orders, so little is lost if the page goes away).
  if (msg.type === 'og-store') {
    if (!fromStoreTab(sender, store) || !Array.isArray(msg.orders)) { send({ ok: false, error: 'refused: not from the store page' }); return false; }
    return reply(enqueue(store, async () => {
      // Commit only for the run that owns the store right now: same run, same tab, still active.
      const job = await getJob(store);
      if (typeof msg.runId !== 'string' || !isActive(job) || job.runId !== msg.runId || job.tabId !== sender.tab.id) {
        throw Object.assign(new Error('This grab no longer owns the store (it ended, timed out, or a newer run started). Stopped; nothing from this batch was saved.'), { lost: true });
      }
      const cancelled = Array.isArray(msg.cancelled)
        ? msg.cancelled.slice(0, 500).filter((c) => c && typeof c === 'object').map((c) => ({ id: String(c.id ?? ''), channel: String(c.channel ?? '') }))
        : [];
      const reconciled = Array.isArray(msg.reconciled)
        ? msg.reconciled.slice(0, 500).filter((r) => r && typeof r === 'object' && Array.isArray(r.keep) && r.keep.length <= 5)
          .map((r) => ({ id: String(r.id ?? ''), channel: String(r.channel ?? ''), keep: r.keep.map((x) => String(x)) }))
        : [];
      const range = { from: String(msg.range?.from ?? ''), to: String(msg.range?.to ?? '') };
      const r = await globalThis.OG_DB.putOrders(store, msg.orders.slice(0, 500), { source: 'grab', gen: msg.gen, cancelled, range, reconciled });
      if (!r.refused) {
        await updateJobNow(store, msg.runId, {
          added: (job.added ?? 0) + r.added,
          updated: (job.updated ?? 0) + r.updated,
          unchanged: (job.unchanged ?? 0) + r.unchanged,
          removed: (job.removed ?? 0) + r.removed,
        }, sender.tab.id);
      }
      return r;
    }), send);
  }

  // Grab status from the content script running the grab.
  if (msg.type === 'og-job') {
    if (!fromStoreTab(sender, store) || typeof msg.runId !== 'string') return false;
    const patch = { ...msg.patch };
    if (patch.state === 'starting') patch.tabId = sender.tab.id;
    if (patch.state && !['starting', 'running', 'done', 'stopped', 'failed'].includes(patch.state)) return false;
    if (Array.isArray(patch.failed)) patch.failed = patch.failed.slice(0, MAX_LIST).map((f) => ({ id: String(f.id ?? '').slice(0, 80), channel: String(f.channel ?? ''), why: String(f.why ?? '').slice(0, 300) }));
    // `applied` tells the page whether this update took effect (false: another run owns the store, or this run ended).
    return reply(updateJob(store, msg.runId, patch, sender.tab.id).then((applied) => ({ applied: !!applied })), send);
  }

  // Import of saved files, from the dashboard.
  if (msg.type === 'og-import') {
    if (!fromExtensionPage(sender) || !Array.isArray(msg.orders)) { send({ ok: false, error: 'refused' }); return false; }
    // The import carries the gen it started with; if the store was cleared since, stop it.
    if (typeof msg.gen !== 'number') { send({ ok: false, error: 'refused: import batch without gen' }); return false; }
    return reply(enqueue(store, async () => {
      const r = await globalThis.OG_DB.putOrders(store, msg.orders, { source: 'import', gen: msg.gen });
      if (r.refused) throw Object.assign(new Error('Orders were cleared during import; import stopped'), { stale: true });
      return r;
    }), send);
  }

  // Reserve the one run for this store (side panel, before it tells the page to start).
  if (msg.type === 'og-reserve') {
    if (!fromExtensionPage(sender) || typeof msg.runId !== 'string' || !msg.runId) { send({ ok: false, error: 'refused' }); return false; }
    return reply(reserveJob(store, msg.runId, Number.isInteger(msg.tabId) ? msg.tabId : null), send);
  }

  // End the current run from the side panel (page refused the start, tab gone, Stop not delivered).
  if (msg.type === 'og-interrupt') {
    if (!fromExtensionPage(sender) || typeof msg.runId !== 'string') { send({ ok: false, error: 'refused' }); return false; }
    const state = msg.state === 'stopped' ? 'stopped' : 'failed';
    return reply(interruptJob(store, msg.runId, state, String(msg.text ?? 'The grab was interrupted.').slice(0, 300)), send);
  }

  // Clear a store's kept orders, from the dashboard (after the person confirms).
  if (msg.type === 'og-clear') {
    if (!fromExtensionPage(sender)) { send({ ok: false, error: 'refused' }); return false; }
    return reply(enqueue(store, () => globalThis.OG_DB.clearStore(store)), send);
  }
  return false;
});
