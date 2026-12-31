// Side panel: follows the active tab, starts and stops grabs, shows grab status, exports kept orders.
// Grab status is read from chrome.storage.session ("job.<store>"), written by the background worker,
// so it survives closing and reopening this panel.
const $ = (id) => document.getElementById(id);
const U = globalThis.OG_UTIL;
const STALE_MS = 3 * 60 * 1000;    // same lease the worker uses (background.js): no update for this long = dead
const STARTING_GRACE_MS = 15 * 1000; // a reservation started less than this ago is not judged by the page ping (measured from startedAt)
const RECENT_DAYS = 21; // orders this new are fetched again: returns, refunds and delivery can still change them

let tab = null;     // active tab
let store = null;   // store profile for that tab, or null
let job = null;     // grab status for that store
let refreshSeq = 0; // only the newest refresh may repaint
let pageReady = false; // the store page in the active tab answers (content script loaded)

const show = (el, text, kind = '') => { el.hidden = !text; el.textContent = text ?? ''; el.className = `status ${kind}`; };
const say = (text, kind) => show($('status'), text, kind);

// ---------- dates ----------
const rangeError = () => {
  const from = $('from').value; const to = $('to').value;
  if ((from && !U.isRealDay(from)) || (to && !U.isRealDay(to))) return 'Enter real dates.';
  if (from && to && from > to) return 'The start date is after the end date.';
  return '';
};
const inRange = (o) => {
  const d = U.isoDay(o.orderDate);
  return (!$('from').value || d >= $('from').value) && (!$('to').value || d <= $('to').value);
};

// ---------- links to history pages ----------
$('links').innerHTML = '';
for (const s of OG_STORES) {
  const li = document.createElement('li');
  const a = document.createElement('a');
  a.href = s.history; a.textContent = s.label; a.target = '_blank'; a.rel = 'noopener';
  li.append(a, document.createTextNode(s.ready ? '' : ' (sample only)'));
  $('links').append(li);
}
for (const [k, f] of Object.entries(OG_EXPORT.FORMATS)) $('format').add(new Option(f.label, k));

// ---------- grab status ----------
const renderJob = () => {
  const live = !!job && !job.endedAt;
  const running = live && !job.stale; // a past-lease job does not block a new Grab
  armLease();
  $('stop').hidden = !live;
  const failed = job?.failed ?? [];
  const retryable = failed.filter((f) => f.id && !/page \d+$/.test(f.id));
  // Costco receipts cannot be fetched one by one: no Retry button there, a plain instruction instead.
  const noRetry = store?.id === 'costco';
  $('retry').hidden = running || !retryable.length || !store?.ready || noRetry;
  show($('retryHint'), !running && retryable.length && noRetry ? 'Reload the receipts page, then press Grab; kept receipts are skipped.' : '', 'muted');
  $('retry').textContent = `Retry ${retryable.length} failed`;
  // Grab is enabled from here, before any early return (a first-ever grab has no status yet).
  const rangeProblem = rangeError();
  $('grab').disabled = !!running || !store?.ready || !pageReady || !!rangeProblem;
  if (rangeProblem) { say(rangeProblem, 'error'); return; } // a bad range hides the job text until it is fixed
  if (!job) { say(''); $('failedBox').hidden = true; return; }
  const counts = (job.added || job.updated || job.unchanged || job.removed)
    ? `\n${job.added ?? 0} new, ${job.updated ?? 0} updated, ${job.unchanged ?? 0} unchanged${job.removed ? `, ${job.removed} removed (cancelled or no longer charged)` : ''}.` : '';
  const kind = job.state === 'failed' ? 'error' : (failed.length || job.incomplete) ? 'warn' : job.endedAt ? 'ok' : '';
  // An incomplete scan always says so, and Grab stays available to scan the list again.
  const note = job.note || (job.incomplete ? 'INCOMPLETE: the order list was not fully read.' : '');
  const again = job.incomplete && job.endedAt && !noRetry ? '\nPress Grab to scan again. Orders already kept are not lost.' : '';
  say(`${job.text ?? ''}${counts}${note ? `\n${note}` : ''}${again}`, kind);
  $('failedBox').hidden = !failed.length;
  $('failedSummary').textContent = `${failed.length} problem(s)`;
  $('failedList').innerHTML = '';
  for (const f of failed) {
    const li = document.createElement('li');
    li.textContent = `${f.id ? `${f.id}: ` : ''}${f.why}`;
    $('failedList').append(li);
  }
};
const sameRun = (a, b) => !!a && !!b && a.runId === b.runId && a.tabId === b.tabId;
// Repaint when the lease runs out, so an open and untouched panel notices a job that went silent.
let leaseTimer = null;
const armLease = () => {
  clearTimeout(leaseTimer); leaseTimer = null;
  if (!job || job.endedAt || job.stale) return;
  const due = Date.parse(job.updatedAt ?? job.startedAt ?? 0) + STALE_MS;
  leaseTimer = setTimeout(() => { leaseTimer = null; loadJob(); }, Math.max(0, due - Date.now()) + 500);
};
// Bumped by every job read and every job storage event: the newest one wins, an older slow read is dropped.
let jobGen = 0;
const loadJob = async () => {
  const mine = store; // the active tab can change while this waits
  const gen = ++jobGen;
  const stored = store ? (await chrome.storage.session.get(`job.${store.id}`))[`job.${store.id}`] ?? null : null;
  if (store !== mine || gen !== jobGen) return;
  job = stored;
  if (job && !job.endedAt) {
    const snap = job; // every later await re-checks that this is still the current job
    const stale = () => store !== mine || gen !== jobGen || !sameRun(job, snap);
    const sinceUpdate = Date.now() - Date.parse(snap.updatedAt ?? snap.startedAt ?? 0);
    const sinceStart = Date.now() - Date.parse(snap.startedAt ?? snap.updatedAt ?? 0);
    if (sinceUpdate >= STALE_MS) {
      // Past the lease: no report for 3 minutes. It may be dead or only paused (the same page can still resume and renew it),
      // so it is not marked ended; Grab is allowed (a new reservation takes the store over) and the status says so.
      job = { ...snap, stale: true, text: 'No recent activity: this grab may have stopped (or the computer slept). Press Grab to start a new one; this one shows progress again if it resumes. Orders saved so far are kept.' };
    } else if (!(snap.state === 'starting' && sinceStart < STARTING_GRACE_MS)) {
      // (A job "starting" moments ago is the reservation waiting for the page to acknowledge: leave it alone.)
      let alive = false;
      try { alive = (await chrome.tabs.sendMessage(snap.tabId, { type: 'og-ping' }))?.running === snap.runId; } catch { alive = false; }
      if (stale()) return; // a newer job or store took over while the ping was out: do not touch it
      if (!alive) {
        const text = 'Interrupted: the store page was closed or reloaded. Orders saved before that are kept; grab again to continue.';
        // The worker only applies this if the run is still the current one.
        await chrome.runtime.sendMessage({ type: 'og-interrupt', store: snap.store ?? mine.id, runId: snap.runId, state: 'stopped', text }).catch(() => {});
        if (stale()) return;
        job = { ...snap, state: 'interrupted', endedAt: new Date().toISOString(), text };
      }
    }
  }
  renderJob();
};
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && store && changes[`job.${store.id}`]) { jobGen++; job = changes[`job.${store.id}`].newValue ?? null; renderJob(); }
  if (area === 'local' && Object.keys(changes).some((k) => k.startsWith('orders.') || k.startsWith('meta.'))) { showStored(); fillExportStores(); }
});

// ---------- kept orders ----------
const showStored = async () => {
  if (!store) { $('stored').textContent = ''; return; }
  const orders = await OG_DB.getOrders(store.id);
  const meta = await OG_DB.getMeta(store.id);
  const bad = orders.filter((o) => !U.reconciles(o)).length;
  $('stored').textContent = orders.length
    ? `${orders.length} ${store.label} orders kept` + (meta?.lastGrab ? `, last updated ${new Date(meta.lastGrab).toLocaleString()}` : '')
      + (bad ? `. ${bad} don't add up and will be fetched again.` : '.')
    : `No ${store.label} orders kept yet.`;
};
const fillExportStores = async () => {
  const all = await OG_DB.getAll();
  const keep = $('exportStore').value;
  $('exportStore').innerHTML = '';
  for (const s of OG_STORES) {
    const n = all[s.id]?.length ?? 0;
    if (n) $('exportStore').add(new Option(`${s.label} (${n})`, s.id));
  }
  const want = keep || store?.id;
  if ([...$('exportStore').options].some((o) => o.value === want)) $('exportStore').value = want;
  $('export').disabled = !$('exportStore').options.length;
};

// ---------- active tab ----------
const refresh = async () => {
  const seq = ++refreshSeq;
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  const s = t?.url ? globalThis.ogStoreForUrl(t.url) : null;
  let loaded = false;
  if (s) { try { await chrome.tabs.sendMessage(t.id, { type: 'og-ping' }); loaded = true; } catch { loaded = false; } }
  if (seq !== refreshSeq) return; // a newer refresh started while this one waited
  tab = t; store = s; pageReady = loaded;
  $('sample').disabled = !loaded;
  $('coverage').hidden = !store;
  if (store) $('coverage').textContent = `Reads: ${store.coverage}.`;
  if (!store) $('site').textContent = 'Open one of the order history pages below.';
  else if (!loaded) $('site').textContent = `${store.label}: open your orders page and reload it so Order Grabber can read it.`;
  else $('site').textContent = store.ready ? `Active site: ${store.label}${store.preview ? ' (preview reader)' : ''}` : `Active site: ${store.label} (reader not built yet; you can save a sample)`;
  $('grab').textContent = store ? `Grab ${store.label} orders` : 'Grab orders';
  await Promise.all([showStored(), fillExportStores(), loadJob()]);
};
chrome.tabs.onActivated.addListener(refresh);
chrome.tabs.onUpdated.addListener((id, info) => {
  if (id === tab?.id && (info.status === 'complete' || info.url)) refresh();
  else if (job && !job.endedAt && id === job.tabId) loadJob(); // the grab's page reloaded or moved on
});
// The grab's tab was closed: settle the status instead of leaving "Stopping…" or a running job on screen.
chrome.tabs.onRemoved.addListener((id) => { if (job && !job.endedAt && id === job.tabId) loadJob(); });
chrome.windows.onFocusChanged.addListener(refresh);
for (const id of ['from', 'to']) for (const ev of ['input', 'change']) $(id).addEventListener(ev, renderJob);

// ---------- grab / stop / retry ----------
const startGrab = async (onlyIds) => {
  // Snapshot everything the run depends on before the first await: the user may switch tabs or edit dates meanwhile.
  const t = tab; const st = store; const j0 = job;
  if (!st?.ready || !t) return;
  const here = () => tab === t && store === st; // the panel still shows the tab/store that was clicked
  const from = $('from').value; const to = $('to').value; const onlyNew = $('onlyNew').checked;
  const e = rangeError();
  if (e) { say(e, 'error'); return; }
  $('grab').disabled = true;
  const release = (text) => chrome.runtime.sendMessage({ type: 'og-interrupt', store: st.id, runId, state: 'failed', text }).catch(() => {});
  let runId = null;
  try {
    // Same tab, live job past its lease: it may only be paused. Ask the page; if its runner is alive, resume it
    // (same run ID, lease renewed by the page) instead of reserving a new run.
    if (j0 && !j0.endedAt && j0.tabId === t.id && Date.now() - Date.parse(j0.updatedAt ?? j0.startedAt ?? 0) >= STALE_MS) {
      // Resumed only when the page confirms the same run AND says the lease renewal was applied.
      let resumed = false;
      try {
        const r = await chrome.tabs.sendMessage(t.id, { type: 'og-resume', runId: j0.runId });
        resumed = !!(r?.ok && r.alive === true && r.applied === true && r.runId === j0.runId);
      } catch { resumed = false; }
      if (!here()) return; // the panel moved to another tab/store while the page answered: this reply is stale
      if (resumed) { await loadJob(); return; }
    }
    const kept = await OG_DB.getOrders(st.id);
    const recent = U.daysAgo(RECENT_DAYS);
    const known = onlyIds || !onlyNew ? []
      : kept.filter((o) => U.reconciles(o) && U.isoDay(o.orderDate) < recent && !st.refetch?.(o)).map((o) => U.orderKey(o.channel, o.orderNumber));
    const { gen } = await OG_DB.getMeta(st.id);
    const id = crypto.randomUUID();
    // Reserve the store's single run slot first; the worker refuses a second grab for the same store.
    const res = await chrome.runtime.sendMessage({ type: 'og-reserve', store: st.id, runId: id, tabId: t.id });
    if (!res?.ok) { if (here()) { renderJob(); say(res?.error ?? 'Could not start: the extension did not accept the grab.', 'error'); } return; }
    runId = id;
    const r = await chrome.tabs.sendMessage(t.id, { type: 'og-grab', runId, gen, known, from, to, onlyIds });
    if (!r?.ok) throw new Error(r?.error ?? 'no reply from the page');
  } catch (err) {
    if (runId) await release(`Could not start: ${err.message}`); // free the reservation
    if (here()) {
      renderJob(); // sets the Grab button from the real state
      say(`Could not start: ${err.message}`, 'error');
    }
  }
};
$('grab').addEventListener('click', () => startGrab(null));
$('retry').addEventListener('click', () => startGrab((job?.failed ?? []).filter((f) => f.id && !/page \d+$/.test(f.id)).map((f) => ({ id: f.id, channel: f.channel }))));
$('stop').addEventListener('click', async () => {
  // Stop goes to the tab running the grab, which may not be the tab shown now.
  const j = job;
  if (!j?.tabId || j.endedAt) return;
  const still = () => sameRun(job, j);
  say('Stopping… orders fetched so far are kept.');
  let gone = false;
  try {
    const r = await chrome.tabs.sendMessage(j.tabId, { type: 'og-stop', runId: j.runId });
    gone = !r || r.ok === false || r.stopping === false; // the page has no such run (reloaded page, or a run that ended)
  } catch { gone = true; }
  if (!gone || !still()) return;
  // Nothing there to stop: end the job through the worker (it checks the run ID), then repaint from the real state.
  await chrome.runtime.sendMessage({ type: 'og-interrupt', store: j.store ?? store?.id, runId: j.runId, state: 'stopped', text: 'Stopped: the store page is no longer running this grab. Orders saved before that are kept.' }).catch(() => {});
  if (still()) await loadJob();
});

// ---------- export ----------
$('export').addEventListener('click', async () => {
  const s = OG_STORES.find((x) => x.id === $('exportStore').value);
  if (!s) return;
  const e = rangeError();
  if (e) { show($('exportStatus'), e, 'error'); return; }
  const channel = $('channel').value;
  const orders = (await OG_DB.getOrders(s.id)).filter(inRange).filter((o) => !channel || (o.channel ?? 'online') === channel);
  if (!orders.length) { show($('exportStatus'), 'No kept orders match.', 'warn'); return; }
  try {
    const name = OG_EXPORT.save(orders, $('format').value, s.label.replace(/\W+/g, ''));
    show($('exportStatus'), `Download started: ${name} (${orders.length} orders).`, 'ok');
  } catch (err) {
    show($('exportStatus'), `Export failed: ${err.message}`, 'error');
  }
});

// ---------- sample ----------
$('sample').addEventListener('click', async () => {
  try {
    const sample = await chrome.tabs.sendMessage(tab.id, { type: 'og-sample' });
    if (!sample || sample.error) throw new Error(sample?.error ?? 'no reply from the page');
    const name = `OrderGrabber_sample_${store.id}_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`;
    const url = URL.createObjectURL(new Blob([JSON.stringify(sample, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    say(sample.apiCaptureActive ? `Download started: ${name} (${sample.api.length} data requests).` : `Download started: ${name} (page only; reload the page and save again to include its data requests).`, 'ok');
  } catch (err) {
    say(`Could not save a sample: ${err.message}`, 'error');
  }
});

$('dashboard').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') }));

refresh();
