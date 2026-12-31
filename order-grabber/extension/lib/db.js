// Order storage in chrome.storage.local.
// Layout (unchanged from 0.2, so kept orders still load):
//   "orders.<store>" -> { <key>: order }, key = orderNumber for online, "<channel>:<orderNumber>" otherwise
//   "meta.<store>"   -> { gen, lastGrab, lastAdded, lastSource }
// Everything stays on this computer, in this browser profile.
//
// WRITES: only the background worker calls putOrders / clearStore, and it runs them one at a time
// per store (see background.js). Pages read directly and send writes to the worker.
globalThis.OG_DB = (() => {
  const { reconciles, validateOrder, orderKey } = globalThis.OG_UTIL;
  const key = (store) => `orders.${store}`;
  const metaKey = (store) => `meta.${store}`;
  const getMap = async (store) => (await chrome.storage.local.get(key(store)))[key(store)] ?? {};
  const getOrders = async (store) => Object.values(await getMap(store));
  const getMeta = async (store) => (await chrome.storage.local.get(metaKey(store)))[metaKey(store)] ?? { gen: 0 };

  const getAll = async () => {
    const all = await chrome.storage.local.get(null);
    const out = {};
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith('orders.')) out[k.slice(7)] = Object.values(v);
    }
    return out;
  };

  const same = (a, b) => {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]));
  };

  // Merge rules:
  //   grab   - a freshly fetched order replaces the kept copy (that is how fixes reach old data).
  //   import - only adds orders not kept yet, or replaces a kept copy that does not add up with one
  //            that does. It never replaces a good copy with an older or thinner one.
  // Every order is validated first; invalid ones are rejected with a reason.
  // `gen` (optional): the clear-generation the caller started with. If the store was cleared since,
  // the write is refused so a grab that was running cannot bring cleared orders back.
  // `cancelled` (grabs only): [{ id, channel }] the store now reports as cancelled. A kept copy is
  // removed only if its id AND channel both match (a store receipt never removes an online order)
  // and its own date is inside `range` ({from,to}, the grab's date range; undated = inside).
  // Its separate tip records go with it.
  // `reconciled` (grabs only): [{ id, channel, keep }] for parents read in full in THIS batch: kept
  // tip records of that parent not named in `keep` are removed in the same write.
  const putOrders = async (store, orders, { source = 'grab', gen, cancelled = [], range = {}, reconciled = [] } = {}) => {
    const meta = await getMeta(store);
    if (gen != null && gen !== (meta.gen ?? 0)) {
      return { refused: true, reason: 'the kept orders were cleared after this grab started', added: 0, updated: 0, unchanged: 0, kept: 0, removed: 0, rejected: [], rejectedItems: [], total: 0 };
    }
    const map = await getMap(store);
    // Entries saved by number only move to their channel key; nothing is dropped.
    for (const [k, v] of Object.entries(map)) {
      const want = v.channel && v.orderNumber ? orderKey(v.channel, v.orderNumber) : k;
      if (want !== k && !map[want]) { map[want] = v; delete map[k]; }
    }
    let added = 0; let updated = 0; let unchanged = 0; let kept = 0;
    const rejected = [];
    const rejectedItems = []; // { id, channel, why } for Retry (a separate tip record is listed under its parent order)
    const seen = new Set();
    for (const raw of orders) {
      const v = validateOrder(raw, store);
      if (v.error) {
        rejected.push(v.error);
        const parent = raw?.parentOrderNumber ? String(raw.parentOrderNumber) : '';
        rejectedItems.push({ id: parent || String(raw?.orderNumber ?? ''), channel: String(raw?.channel ?? 'online'), why: `not kept: ${v.error}${parent ? ` (tip record ${raw.orderNumber})` : ''}` });
        continue;
      }
      const o = v.order;
      const id = o.orderNumber;
      let k = orderKey(o.channel, id);
      let prev = map[k] ? k : null;
      // A row or a kept copy without a channel is matched by number, when only one entry can be meant.
      if (!raw.channel || !prev) {
        const loose = Object.keys(map).filter((x) => String(map[x].orderNumber) === id && (!raw.channel || !map[x].channel));
        if (loose.length === 1) {
          prev = loose[0];
          if (!raw.channel && map[prev].channel) { o.channel = map[prev].channel; k = prev; }
        }
      }
      // An explicit online channel may be genuine even if the date and total match a store receipt.
      if (seen.has(k)) continue; // duplicate rows in one batch count once
      seen.add(k);
      const old = prev ? map[prev] : undefined;
      if (!old) { map[k] = o; added++; continue; }
      // Resolve a legacy row once, even when the import policy keeps its existing details.
      // A later row from the other channel must have a separate slot.
      if (source === 'import' && !old.channel && o.channel) {
        old.channel = o.channel;
        if (prev !== k) {
          delete map[prev];
          map[k] = old;
          prev = k;
        }
      }
      // A fresh read carries no charges[]: keep imported ones while the total and payments are unchanged.
      if (old.charges && !o.charges && old.orderTotal === o.orderTotal && old.paymentSplit === o.paymentSplit) o.charges = old.charges;
      if (same(old, o)) { unchanged++; continue; }
      const { charges, ...bare } = o;
      const { charges: previousCharges, ...previousBare } = old;
      const updatesCharges = !!charges && !same(previousCharges, charges) && same(previousBare, bare);
      if (source === 'import' && !updatesCharges && !(!reconciles(old) && reconciles(o))) { kept++; continue; }
      if (prev !== k) delete map[prev];
      map[k] = o;
      updated++;
    }
    let removed = 0;
    if (source === 'grab') {
      const inGrabRange = (o) => {
        const d = globalThis.OG_UTIL.isoDay(o.orderDate);
        return !(d && ((range.from && d < range.from) || (range.to && d > range.to)));
      };
      const drop = (k) => { delete map[k]; removed++; };
      const childKeys = (id, channel) => Object.keys(map).filter((k) => map[k].parentOrderNumber === id && (map[k].channel ?? 'online') === channel);
      for (const c of cancelled) {
        if (!c || typeof c !== 'object') continue; // an id without a channel is never enough
        const id = String(c.id ?? '');
        const key = orderKey(c.channel, id);
        const parent = map[key];
        if (parent && ((parent.channel ?? 'online') !== c.channel || !inGrabRange(parent))) continue;
        if (parent) drop(key);
        if (id && c.channel) for (const k of childKeys(id, c.channel)) if (inGrabRange(map[k])) drop(k);
      }
      for (const r of reconciled) {
        if (!r || typeof r !== 'object' || !r.id || !r.channel || !Array.isArray(r.keep)) continue;
        // Only when the parent and every tip record it names were accepted from this batch.
        if (![r.id, ...r.keep].every((id) => seen.has(orderKey(r.channel, id)))) continue;
        for (const k of childKeys(String(r.id), r.channel)) if (!r.keep.includes(map[k].orderNumber)) drop(k);
      }
    }
    const newMeta = { ...meta, gen: meta.gen ?? 0, lastGrab: new Date().toISOString(), lastAdded: added, lastSource: source };
    // Orders and their meta are committed in one set() call.
    await chrome.storage.local.set({ [key(store)]: map, [metaKey(store)]: newMeta });
    return { added, updated, unchanged, kept, removed, rejected, rejectedItems, total: Object.keys(map).length };
  };

  // Removes the store's orders and bumps its generation, so writes from older grabs are refused.
  const clearStore = async (store) => {
    const meta = await getMeta(store);
    // One set() call: the orders are emptied and gen is bumped together, so there is no moment where
    // the orders are gone but old-generation writes are still accepted (or the reverse).
    await chrome.storage.local.set({ [key(store)]: {}, [metaKey(store)]: { gen: (meta.gen ?? 0) + 1, clearedAt: new Date().toISOString() } });
  };

  return { getOrders, getAll, getMeta, putOrders, clearStore };
})();
