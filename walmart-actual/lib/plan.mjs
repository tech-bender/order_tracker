// Pure planning: store orders + existing Actual transactions -> what to do with each order.
// No I/O and no Actual API calls here, so every rule can be tested with made-up data.
//
// Matching rules (safety first: when in doubt, BLOCK and say why):
//   - An order paid by a card whose last 4 digits map to an Actual account only matches charges
//     in that account.
//   - Best candidate = exact split total first, then closest date. Two equally good candidates
//     (same amount, same distance) => blocked as ambiguous.
//   - Orders without card digits (in-store receipts, missing payment info) need exactly ONE
//     exact-cent charge inside a narrower window, and are never matched to combinations.
//   - Two orders that pick the same charge => both blocked.
//   - A charge this script already split for another order (changes-log.jsonl) is never offered
//     to a different order.
//   - Combinations of 2..maxPieces charges: all from one account, exactly one combination, and a
//     charge used by two orders' combinations blocks both.

export const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
export const toCents = (s) => {
  if (s == null || String(s).trim() === '') return 0;
  const n = Number(String(s).replace(/[$,\s]/g, ''));
  if (Number.isNaN(n)) throw new Error(`bad amount ${JSON.stringify(s)}`);
  return Math.round(n * 100);
};
export const toISO = (s) => {
  const m = String(s ?? '').match(/([A-Z][a-z]{2}) (\d{1,2}), (\d{4})/);
  if (!m || !MONTHS[m[1]]) return null;
  const iso = `${m[3]}-${String(MONTHS[m[1]]).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  const d = new Date(`${iso}T12:00:00Z`);
  return d.toISOString().slice(0, 10) === iso ? iso : null;
};
export const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export const dayDiff = (a, b) => Math.round((new Date(`${a}T12:00:00Z`) - new Date(`${b}T12:00:00Z`)) / 86400000);
const fmt = (n) => (n / 100).toFixed(2);

// Documented charges on an order (order.charges[]). Accepted keys per entry:
//   amount  integer cents or "$x.xx" (required)      date  "YYYY-MM-DD" or "Mon D, YYYY" (optional)
//   card | last4  card last-4, "Ending in NNNN" also read (optional)      account  Actual account name (optional)
// A bare number is read as cents. Returns { present, pieces, error }: present = a non-empty list (or any
// other non-null value, which is an error); pieces = [{ amount, date, card, account, acct }] when every
// entry is readable, else null. Nothing is invented: unknown keys are ignored.
export function parseCharges(order) {
  const raw = order?.charges;
  if (raw == null || (Array.isArray(raw) && raw.length === 0)) return { present: false, pieces: null, error: null };
  if (!Array.isArray(raw)) return { present: true, pieces: null, error: 'the order\'s charges[] is not a list' };
  try {
    const pieces = raw.map((c) => {
      const o2 = c && typeof c === 'object' ? c : { amount: c };
      const amount = Math.abs(typeof o2.amount === 'number' ? o2.amount : toCents(o2.amount));
      const date = o2.date ? (/^\d{4}-\d{2}-\d{2}$/.test(o2.date) ? o2.date : toISO(o2.date)) : null;
      const cardRaw = o2.card ?? o2.last4;
      const card = cardRaw == null ? null : (String(cardRaw).match(/(\d{4})\D*$/)?.[1] ?? null);
      if (!Number.isInteger(amount) || amount <= 0 || (o2.date && !date) || (cardRaw != null && !card)) throw new Error('unreadable charge');
      return { amount, date, card, account: o2.account == null ? null : String(o2.account), acct: null };
    });
    return { present: true, pieces, error: null };
  } catch { return { present: true, pieces: null, error: 'the order\'s charges[] list is not readable' }; }
}
// Dates (YYYY-MM-DD) of every documented charge of a readable list, else []. For the CLI's date query.
export const chargePieceDates = (order) => {
  const { pieces } = parseCharges(order);
  return pieces ? [...new Set(pieces.map((c) => c.date).filter(Boolean))] : [];
};

// Every date that matters for an order, as YYYY-MM-DD, for the CLI's date query: the order date, the
// delivery date (`deliveredDate`) and the dates of a readable charges[] list. Unreadable ones are left out.
export const orderDates = (order) => [...new Set([toISO(order?.orderDate), toISO(order?.deliveredDate), ...chargePieceDates(order)].filter(Boolean))];

// Default tender kinds. A store profile may add its own (checked first).
//   card   - a card charge (digits may be missing)
//   credit - a non-card payment shown as a positive credit line (store cash, gift card)
//   cash   - paid in cash: there is no card charge to split
const DEFAULT_TENDERS = [
  { re: /^cash$/i, kind: 'cash' },
  { re: /^(visa|mastercard|master card|amex|american express|discover|debit|debit card|credit|credit card|redcard|target circle card)$/i, kind: 'card' },
];

// Changes this script made, from changes-log.jsonl: Map parentId -> { store, order }.
// `entries` are the parsed log lines in FILE ORDER. Per parentId the LATEST entry wins:
//   - a finished entry (stage "done", or an older entry with no stage) => owned;
//   - an undone entry (undo appends a copy of the entry with `undone` set) => not owned;
//   - a pending/abandoned entry => not owned (unfinished).
// So "done, undone, done again" is owned and "done, undone" is not. undo.mjs must use this too.
export function ownershipFromLog(entries) {
  const latest = new Map();
  for (const e of entries ?? []) if (e && e.parentId != null) latest.set(e.parentId, e);
  const own = new Map();
  for (const [parentId, e] of latest) {
    if (e.undone) continue;
    if (e.stage && e.stage !== 'done') continue;
    own.set(parentId, { store: e.store ?? 'walmart', order: String(e.order) });
  }
  return own;
}
export const ownership = ownershipFromLog;

export function makePlanner({ store, cat, cardAccounts = {}, window = { before: 1, after: 7 }, noCardWindow = { before: 0, after: 3 }, maxPieces = 3, reservedParentIds: baseReserved = [] }) {
  const CARVE_RANK = { fee: 0, tip: 1, tax: 2, item: 3 };
  const tenders = [...(store.tenders ?? []), ...(store.credits ?? []).map((c) => ({ ...c, kind: 'credit' })), ...DEFAULT_TENDERS];
  const inWin = (t, orderDate, w) => { const d = dayDiff(t.date, orderDate); return d >= -w.before && d <= w.after; };

  function parsePayments(splitStr) {
    const out = { cards: [], credits: [], creditTotal: 0, cash: 0, other: [] };
    for (const part of String(splitStr ?? '').split(';').map((p) => p.trim()).filter(Boolean)) {
      const m = part.match(/^(.*):\s*(-?\$[\d,.]+)$/);
      if (!m) { out.other.push(part); continue; }
      const label = m[1].trim();
      const amount = toCents(m[2]);
      const digits = label.match(/Ending in (\d{4})/i);
      if (digits) { out.cards.push({ last4: digits[1], amount }); continue; }
      const t = tenders.find((x) => x.re.test(label));
      if (!t) { out.other.push(part); continue; }
      if (t.kind === 'card') out.cards.push({ last4: null, amount, label });
      else if (t.kind === 'cash') out.cash += amount;
      else if (t.kind === 'credit') {
        const c = out.credits.find((x) => x.note === t.note) ?? out.credits[out.credits.push({ note: t.note, category: t.category, review: t.review, amount: 0 }) - 1];
        c.amount += amount;
      }
    }
    out.creditTotal = out.credits.reduce((a, c) => a + c.amount, 0);
    return out;
  }

  // Splits in the same shape as the hand-entered ones: tax, tip, fees, then one line per item.
  // Amounts are integer cents, negative = spending.
  function buildSplits(order, itemMap, override) {
    const splits = [];
    const problems = [];
    const review = [];
    const tax = toCents(order.tax);
    const tip = toCents(order.tip);
    if (tax) splits.push({ kind: 'tax', category: cat.tax, note: null, amount: -tax });
    if (tip) splits.push({ kind: 'tip', category: cat.tip, note: null, amount: -tip });
    for (const [note, field] of store.fees) {
      const fee = toCents(order[field]);
      if (fee) splits.push({ kind: 'fee', category: cat.fees, note, amount: -fee });
    }
    for (const l of override?.extraLines ?? []) {
      splits.push({ kind: 'fee', category: l.category ?? cat.fees, note: l.note, amount: toCents(l.amount) });
    }
    if (toCents(order.donations)) problems.push(`donation ${order.donations} has no category yet`);
    for (const item of order.items) {
      const itemId = item[store.itemKey];
      const m = itemMap[itemId];
      const qty = Number(item.quantity) || 1;
      if (!m || typeof m !== 'object') {
        problems.push(`unmapped item ${itemId}: ${String(item.productName ?? '').slice(0, 60)}`);
        continue;
      }
      if (m.review) review.push(`${m.note} -> ${m.category}`);
      splits.push({ kind: 'item', category: m.category, note: qty > 1 ? `${m.note} x${qty}` : m.note, amount: -toCents(item.price) });
    }
    const pay = parsePayments(order.paymentSplit);
    for (const c of pay.credits) {
      if (c.amount) splits.push({ kind: 'credit', category: c.category, note: c.note, amount: c.amount });
      if (c.amount && c.review) review.push(`${c.note} counted as a credit line (${c.category})`);
    }
    // Store-side discounts from the export (e.g. Target promotions): positive, like credits.
    const disc = toCents(order.discounts);
    if (disc) splits.push({ kind: 'credit', category: cat.discounts, note: 'Discount', amount: disc });
    if (pay.other.length) problems.push(`unrecognized payment: ${pay.other.join('; ')}`);
    if (pay.cash) problems.push(`paid ${fmt(pay.cash)} in cash: there is no card charge to split`);
    const sum = splits.reduce((a, s) => a + s.amount, 0);
    return { splits, sum, problems, review, pay };
  }

  // Every combination of 2..maxPieces charges that adds up exactly to target.
  function chargeCombos(charges, target) {
    const out = [];
    const walk = (start, picked, sum) => {
      if (picked.length >= 2 && sum === target) out.push([...picked]);
      if (picked.length === maxPieces) return;
      for (let i = start; i < charges.length; i++) {
        picked.push(charges[i]);
        walk(i + 1, picked, sum + charges[i].amount);
        picked.pop();
      }
    };
    walk(0, [], 0);
    return out;
  }

  // One-to-one: every documented charge gets its own bank charge of exactly that amount that
  // satisfies ok(t, doc) (its own date window, account). Returns each distinct set of bank charges.
  function chargeAssignments(charges, docs, ok) {
    if (docs.length > maxPieces) return [];
    const out = new Map();
    const walk = (i, used) => {
      if (i === docs.length) { out.set(used.map((t) => t.id).sort().join('|'), [...used]); return; }
      for (const t of charges) {
        if (used.includes(t) || !ok(t, docs[i])) continue;
        used.push(t); walk(i + 1, used); used.pop();
      }
    };
    walk(0, []);
    return [...out.values()];
  }

  // Spread an order's lines over the charges it was paid with (see README in orders2actual.mjs).
  function allocate(splits, charges) {
    const byAmount = [...charges].sort((a, b) => b.amount - a.amount);
    const lines = splits.map((s, i) => ({ ...s, i, left: s.amount }));
    const carve = lines.filter((l) => l.amount < 0).sort((a, b) => CARVE_RANK[a.kind] - CARVE_RANK[b.kind] || a.i - b.i);
    const piece = (l, amount) => ({
      kind: l.kind, category: l.category, categoryId: l.categoryId, amount,
      note: amount === l.amount ? l.note : `${l.note ?? l.category} (part)`,
    });
    const parts = [];
    for (const txn of byAmount.slice(0, -1)) {
      let need = txn.amount;
      const out = [];
      for (const l of carve) {
        if (need === 0) break;
        if (l.left === 0) continue;
        const take = Math.max(l.left, need); // both negative: the smaller bite
        out.push(piece(l, take));
        l.left -= take;
        need -= take;
      }
      if (need !== 0) return null;
      parts.push({ txn, splits: out });
    }
    const main = byAmount.at(-1);
    const rest = lines.filter((l) => l.left !== 0).map((l) => piece(l, l.left));
    if (rest.reduce((a, s) => a + s.amount, 0) !== main.amount) return null;
    parts.push({ txn: main, splits: rest });
    return parts;
  }

  // Check an order before anything else looks at it.
  function preflight(order) {
    const problems = [];
    if (!order || typeof order !== 'object') return ['not an order'];
    if (!String(order.orderNumber ?? '').trim()) problems.push('no order number');
    if (!toISO(order.orderDate)) problems.push(`order date ${JSON.stringify(order.orderDate)} is not a real date`);
    if (!Array.isArray(order.items)) problems.push('no item list');
    if (order.refund === true) problems.push('refund/return receipts are not handled yet');
    try { if (toCents(order.orderTotal) < 0) problems.push('negative total (refund): not handled yet'); } catch (e) { problems.push(e.message); }
    if (order.check) problems.push(`the export flags this order: ${order.check}`);
    return problems;
  }

  // Which card charges an order could have produced, from its total and tenders only (never its lines).
  //   set  = Set of exact charge amounts (cents, positive) when total and tenders agree; may be empty
  //          (a $0.00 order with no payments owns no charge; cash/credit-only owns none).
  //   set null + max = amount unknown: it can contest only charges up to max (total + tip), or any
  //          size (Infinity) when no total can be read. Cash on a strict store counts as unknown.
  // docs: parsed charges[] pieces (their amounts count), 'bad' for an invalid list, or null.
  function amountsOf(order, pay, docs) {
    let total = null;
    try { const raw = String(order?.orderTotal ?? '').trim(); total = raw === '' ? null : toCents(raw); } catch { total = null; }
    let tip = 0;
    try { tip = Math.max(toCents(order?.tip), 0); } catch { tip = 0; }
    const cardTotal = pay.cards.reduce((a, c) => a + c.amount, 0);
    const paySum = cardTotal + pay.creditTotal + pay.cash;
    const tenderInfo = pay.cards.length + pay.credits.length + (pay.cash ? 1 : 0) > 0;
    if (total === 0) return paySum > 0 ? { set: null, max: paySum } : { set: new Set(), max: 0 };
    if (total == null || total < 0) return { set: null, max: Infinity };
    const known = docs !== 'bad' && !pay.other.length && (!tenderInfo || paySum === total) && !(store.strictMatching && pay.cash);
    if (!known) return { set: null, max: total + tip };
    const set = new Set();
    for (const c of Array.isArray(docs) ? docs : []) set.add(c.amount);
    if (pay.cards.length) { for (const c of pay.cards) set.add(c.amount); set.add(cardTotal); }
    else if (!tenderInfo) set.add(total - pay.creditTotal); // no tender info: a receipt
    return { set, max: null };
  }

  // orders: export rows. existing: Actual transactions of this store's payee in the date range.
  // allTxns: every transaction in that range, whatever its payee (used only by the create guard).
  // accounts: [{id, name}]. log: changes-log.jsonl entries. label(t): text for a transaction.
  function planOrders({ orders, itemMap, overrides = {}, existing, allTxns = existing, accounts, catByName, log = [], reservedParentIds = [], storePayee, label = (t) => `${t.date} ${fmt(t.amount)}` }) {
    const acctByName = Object.fromEntries(accounts.map((a) => [a.name, a]));
    const own = ownership(log);
    const ownerOf = (t) => own.get(t.id);
    const mine = (t, order) => { const o = ownerOf(t); return !!o && o.store === store.id && o.order === String(order.orderNumber); };
    const ownedByOther = (t, order) => { const o = ownerOf(t); return !!o && !(o.store === store.id && o.order === String(order.orderNumber)); };
    // Charges named by a pending or unclear log entry are reserved until it is settled: nobody may
    // split them. Entries are parent IDs, or { parentId, order } (that order is then blocked too).
    const reserved = new Set();
    const reservedOrders = new Map();
    for (const r of [...reservedParentIds, ...baseReserved]) {
      const id = typeof r === 'object' && r ? r.parentId : r;
      if (id != null) reserved.add(String(id));
      if (typeof r === 'object' && r && r.order != null) reservedOrders.set(String(r.order), String(id));
    }
    const takenByOther = (t, order) => ownedByOther(t, order) || reserved.has(String(t.id));

    // An order's dates: the order date and, when present, the delivery date (`deliveredDate`, as the
    // readers and exports write it). A charge is "in window" if it is inside the window of either.
    const inPW = (t, p, w) => (p.dates ?? [p.orderDate]).some((d) => d && inWin(t, d, w));
    const distP = (t, p) => Math.min(...(p.dates ?? [p.orderDate]).filter(Boolean).map((d) => Math.abs(dayDiff(t.date, d))));

    // Duplicate rows for one order ID: identical rows collapse to one (noted); differing rows block both.
    const rows = [];
    const firstRow = new Map();
    const dupCount = new Map();
    const dupDiffers = new Set();
    for (const o of orders) {
      const id = String(o?.orderNumber ?? '').trim();
      if (!id) { rows.push(o); continue; }
      if (firstRow.has(id)) {
        if (JSON.stringify(firstRow.get(id)) === JSON.stringify(o)) { dupCount.set(id, (dupCount.get(id) ?? 0) + 1); continue; }
        dupDiffers.add(id);
      } else firstRow.set(id, o);
      rows.push(o);
    }
    // An order the planner rejects early still has an amount when its total and payment text can be
    // read: it then contests charges like any blocked order. Only true refunds, and orders with no
    // readable date (no window), stay out.
    const invalidPlan = (order, problems) => {
      const o = order && typeof order === 'object' ? order : {};
      const orderDate = toISO(o.orderDate) ?? '';
      let pay;
      try { pay = parsePayments(o.paymentSplit); } catch { pay = parsePayments(''); }
      let total = null;
      try { const raw = String(o.orderTotal ?? '').trim(); total = raw === '' ? null : toCents(raw); } catch { total = null; }
      const excluded = !orderDate || o.refund === true || (total != null && total < 0);
      const { set, max } = excluded ? { set: new Set(), max: 0 } : amountsOf(o, pay, null);
      const withDigits = pay.cards.filter((c) => c.last4);
      const mapped = withDigits.map((c) => acctByName[cardAccounts[c.last4]]?.id);
      const cardTotal = pay.cards.reduce((a, c) => a + c.amount, 0);
      let holdNet = null;
      if (set && total > 0) holdNet = pay.cards.length === 1 ? pay.cards[0].amount : (!pay.cards.length && !pay.credits.length && !pay.cash ? total - pay.creditTotal : null);
      return {
        order: order ?? {}, orderDate, dates: [...new Set([orderDate, toISO(o.deliveredDate)].filter(Boolean))], splits: [], sum: 0, problems, review: [], pay, cardTotal, matches: [], warnings: [], status: 'blocked', invalid: true,
        excluded, guardAmounts: set, guardMax: max, holdNet, financial: !excluded && holdNet != null, noMatch: true,
        allowed: withDigits.length && mapped.every(Boolean) ? new Set(mapped) : null, noDigits: withDigits.length === 0,
      };
    };
    const plans = rows.map((order) => {
      const pre = preflight(order);
      if (pre.length) return invalidPlan(order, pre);
      const orderDate = toISO(order.orderDate);
      let b;
      try { b = buildSplits(order, itemMap, overrides[order.orderNumber]); } catch (e) {
        return invalidPlan(order, [e.message]);
      }
      for (const s of b.splits) {
        s.categoryId = catByName[s.category]?.id;
        if (!s.categoryId) b.problems.push(`category "${s.category}" not in Actual`);
      }
      const cardTotal = b.pay.cards.reduce((a, c) => a + c.amount, 0);
      const withDigits = b.pay.cards.filter((c) => c.last4);
      const mapped = withDigits.map((c) => acctByName[cardAccounts[c.last4]]?.id);
      // A card we cannot map to an Actual account blocks the order: no guessing across accounts.
      const unmapped = [...new Set(withDigits.filter((c, i) => !mapped[i]).map((c) => c.last4))];
      for (const d of unmapped) b.problems.push(`no account mapped for card ${d}`);
      const allowed = withDigits.length && !unmapped.length ? new Set(mapped) : null;
      const noDigits = withDigits.length === 0;
      let noMatch = unmapped.length > 0;
      let financial = unmapped.length > 0;   // blocked for a money reason: its best charge becomes a conflict (below)
      let verifiedNet = null;
      let holdNet = null;
      let docCharges = null;
      // Verify the order is self-consistent. Strict stores (store.strictMatching) block on failure
      // and then search only for the verified net card charge; other stores only use this to decide
      // which charge to hold back when the order is blocked for an unmapped card.
      const v = [];
      const raw = String(order.orderTotal ?? '').trim();
      const total = raw === '' ? null : toCents(raw);
      let net = null;
      if (total == null || total <= 0) v.push('order total is missing or zero: nothing to verify a charge against');
      else {
        net = total - b.pay.creditTotal;
        if (-b.sum !== net) v.push(`line splits total ${fmt(-b.sum)} but the order total less credits is ${fmt(net)}`);
        const tendered = cardTotal + b.pay.creditTotal + b.pay.cash;
        if (b.pay.cards.length + b.pay.credits.length + (b.pay.cash ? 1 : 0) > 0 && tendered !== total) {
          v.push(`payments add up to ${fmt(tendered)} but the order total is ${fmt(total)}`);
        }
        if (b.pay.cash || b.pay.other.length) v.push('payments cannot be verified (cash or an unrecognized tender)');
      }
      // Documented charges (order.charges[], any non-empty list): parsed by parseCharges, one
      // validation for every path. Sum, account and contradiction checks follow here.
      const docMsgs = [];
      const parsed = parseCharges(order);
      if (parsed.present) {
        docCharges = parsed.pieces;
        if (parsed.error) docMsgs.push(parsed.error);
        if (docCharges && net == null) { docCharges = null; docMsgs.push('charges[] is present but the order total is missing'); }
        if (docCharges) {
          const docSum = docCharges.reduce((a, c) => a + c.amount, 0);
          if (docSum !== net) { docMsgs.push(`the documented charges add up to ${fmt(docSum)} but the net charge is ${fmt(net)}`); docCharges = null; }
        }
        if (docCharges) {
          const bad = [];
          for (const c of docCharges) {
            const byCard = c.card ? (acctByName[cardAccounts[c.card]]?.id ?? null) : null;
            const byName = c.account ? (acctByName[c.account]?.id ?? null) : null;
            if (c.card && !byCard) bad.push(`no account mapped for card ${c.card}`);
            if (c.account && !byName) bad.push(`account "${c.account}" named by a documented charge is not in Actual`);
            if (byCard && byName && byCard !== byName) bad.push(`a documented charge names card ${c.card} (account ${cardAccounts[c.card]}) and account ${c.account}: they contradict each other`);
            c.acct = byCard && byName && byCard !== byName ? null : (byCard ?? byName);
          }
          // The receipt's own tender evidence wins: a piece may not name a card or account the receipt was not paid with.
          if (withDigits.length) {
            const rCards = [...new Set(withDigits.map((c) => c.last4))];
            const rAccts = new Set(mapped.filter(Boolean));
            for (const c of docCharges) {
              if (c.card && !rCards.includes(c.card)) bad.push(`documented charge names card ${c.card} but the receipt was paid with card ${rCards.join(', ')}`);
              else if (!c.card && c.acct && !rAccts.has(c.acct)) bad.push(`documented charge names account ${c.account} but the receipt was paid with card ${rCards.join(', ')}`);
            }
            if (docCharges.length && docCharges.every((c) => c.card) && !bad.length) {
              for (const tc of withDigits) {
                const sum = docCharges.filter((c) => c.card === tc.last4).reduce((a, c) => a + c.amount, 0);
                if (sum !== withDigits.filter((x) => x.last4 === tc.last4).reduce((a, x) => a + x.amount, 0)) bad.push(`documented charges on card ${tc.last4} add up to ${fmt(sum)} but the receipt paid ${fmt(tc.amount)} with it`);
              }
            }
          }
          for (const m of new Set(bad)) docMsgs.push(m);
          for (const c of docCharges) if (c.card && !c.acct && !unmapped.includes(c.card)) unmapped.push(c.card);
        }
      }
      v.push(...docMsgs);
      // The AMOUNT is known when the total and the tenders agree, even if the lines do not add up
      // (an unmapped item). "Lines verified" (v empty) is a separate condition for being split.
      const tenderInfo = b.pay.cards.length + b.pay.credits.length + (b.pay.cash ? 1 : 0) > 0;
      const tenderOk = total != null && total > 0 && !b.pay.other.length && (!tenderInfo || cardTotal + b.pay.creditTotal + b.pay.cash === total);
      if (tenderOk && !docMsgs.length && !docCharges) {
        if (b.pay.cards.length === 1) holdNet = b.pay.cards[0].amount;
        else if (!tenderInfo) holdNet = total - b.pay.creditTotal;
      }
      // store.verifyBeforeMatch: net, lines and tenders must agree before a charge is auto-matched.
      // Unlike strictMatching it keeps combinations of charges. Lines are only compared when they are
      // complete (an unmapped item or a donation already blocks the order). An unverified order may
      // still be recognised as already split, never split or created.
      const complete = !toCents(order.donations) && order.items.every((i) => typeof itemMap[i[store.itemKey]] === 'object' && itemMap[i[store.itemKey]]);
      const lineGap = complete && net != null && -b.sum !== net;
      const unverified = !!store.verifyBeforeMatch && (!tenderOk || lineGap);
      if (unverified) financial = true;
      if (store.strictMatching && v.length) { b.problems.push(...v); noMatch = true; financial = true; }
      else if (unverified) b.problems.push(...v);
      if (!(store.strictMatching && v.length) && docMsgs.length) {
        if (!unverified) b.problems.push(...docMsgs); // else already pushed with v
        noMatch = true; financial = true;
      }
      if (unmapped.length && !noMatch) noMatch = true;
      if (store.strictMatching && !v.length) verifiedNet = net;
      // Which charge amounts this order could have produced (cents, positive); null = cannot be told
      // (unrecognized tender, no usable total, or a strict store that could not verify it).
      const { set: guardAmounts, max: guardMax } = amountsOf(order, b.pay, docMsgs.length ? 'bad' : docCharges);
      // Lines and total disagree: either amount could be the real charge.
      if (unverified && lineGap && guardAmounts && b.sum < 0) guardAmounts.add(-b.sum);
      // A separate tip record whose card is unknown is never auto-matched.
      let noHold = false;
      if (order.parentOrderNumber && noDigits) {
        b.problems.push('tip charged separately; card unknown — split by hand');
        noMatch = true; noHold = true; financial = false;
      }
      return { order, orderDate, dates: [...new Set([orderDate, toISO(order.deliveredDate)].filter(Boolean))], ...b, cardTotal, rowDuplicates: dupCount.get(String(order.orderNumber ?? '').trim()) ?? 0, allowed, noDigits, noMatch, financial, noHold, holdNet, guardAmounts, guardMax, docCharges, documented: !!docCharges && !noMatch && !unverified, unverified, verifiedNet, unmappedCards: unmapped, mappedCards: [...new Set(withDigits.map((c) => c.last4))], warnings: [], matches: [] };
    });

    for (const p of plans) {
      const pid = reservedOrders.get(String(p.order?.orderNumber ?? '').trim());
      if (pid != null) { p.problems.push(`a pending or unclear log entry exists for this order (parent ${pid}); settle it before planning this order again`); p.noMatch = true; p.noHold = true; }
    }
    // Orders blocked for a money reason get no charge. The charge that would have been their best
    // match stays visible to everyone as a CONFLICT: any other order that would take it is blocked
    // too (never matched, never "create"), because we cannot tell whose charge it is.
    const conflicts = new Map(); // charge id -> blocked plans whose best match it is
    for (const p of plans) {
      if (p.excluded || !p.financial || p.noHold) continue;
      if (p.holdNet == null) { p.problems.push('no best-match charge could be named: the amount could not be verified'); continue; }
      const w = p.noDigits ? noCardWindow : window;
      const c = existing.filter((t) => t.amount === -p.holdNet && inPW(t, p, w) && !takenByOther(t, p.order))
        .map((t) => ({ t, d: distP(t, p) }));
      if (!c.length) continue;
      const best = Math.min(...c.map((x) => x.d));
      for (const x of c.filter((y) => y.d === best)) {
        conflicts.set(x.t.id, [...(conflicts.get(x.t.id) ?? []), p]);
        p.problems.push(`charge ${label(x.t)} is its best match, but it is not matched while this order is blocked`);
      }
    }
    const conflictReason = (t, o) => {
      const others = (conflicts.get(t.id) ?? []).filter((q) => q.order !== o);
      return others.length ? `charge ${label(t)} is also the best match for blocked order ${others.map((q) => q.order.orderNumber).join(', ')}; can't tell which` : null;
    }

    // Pass 1: one charge per order.
    for (const p of plans) {
      if (p.invalid || p.noMatch || p.documented) continue; // documented orders match only piece by piece (pass 2)
      const o = p.order;
      const targets = p.verifiedNet != null
        ? new Set([-p.verifiedNet])
        : new Set([p.sum, p.cardTotal ? -p.cardTotal : null, -(toCents(o.orderTotal) - p.pay.creditTotal)].filter((x) => x != null));
      const w = p.noDigits ? noCardWindow : window;
      const cands = existing
        .filter((t) => targets.has(t.amount) && inPW(t, p, w) && (!p.allowed || p.allowed.has(t.account)) && !takenByOther(t, o) && (!p.unverified || t.is_parent))
        .map((t) => ({ t, rank: [mine(t, o) ? 0 : 1, t.amount === p.sum ? 0 : 1, distP(t, p)] }))
        .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2]);
      if (!cands.length) continue;
      if (mine(cands[0].t, o)) { p.pick = cands[0].t; continue; } // already split for this very order
      if (p.noDigits) {
        if (cands.length > 1) {
          p.problems.push(`no card digits and ${cands.length} charges could be this order (${cands.map((c) => label(c.t)).join(', ')}); can't tell which`);
          continue;
        }
      } else if (cands.length > 1 && cands[1].rank.every((v, i) => v === cands[0].rank[i])) {
        const tied = cands.filter((c) => c.rank.every((v, i) => v === cands[0].rank[i]));
        p.problems.push(`${tied.length} equally likely charges (${tied.map((c) => label(c.t)).join(', ')}); can't tell which`);
        continue;
      }
      const clash = conflictReason(cands[0].t, o);
      if (clash) { p.problems.push(clash); continue; }
      p.pick = cands[0].t;
    }
    // Two orders picking one charge: block both.
    const pickers = new Map();
    for (const p of plans) if (p.pick) pickers.set(p.pick.id, [...(pickers.get(p.pick.id) ?? []), p]);
    for (const [, ps] of pickers) {
      if (ps.length < 2) continue;
      for (const p of ps) {
        p.problems.push(`charge ${label(p.pick)} also matches order(s) ${ps.filter((x) => x !== p).map((x) => x.order.orderNumber).join(', ')}; can't tell which`);
        p.pick = null;
      }
    }
    const claimed = new Set();
    for (const p of plans) if (p.pick) { p.matches = [p.pick]; claimed.add(p.pick.id); }

    // Pass 2: orders charged in pieces. Only orders with card digits, one account per combination,
    // exactly one combination, and no charge shared between two orders' combinations.
    const comboOf = new Map();
    const noTell = (x) => x.problems.some((m) => m.includes("can't tell which"));
    // Documented multi-charge orders: only piece by piece, each piece in its own date window.
    for (const p of plans.filter((x) => x.documented && !x.invalid && !x.matches.length && !noTell(x))) {
      const pieceAcct = p.docCharges.some((c) => c.acct);
      if (p.noDigits && !pieceAcct) { p.problems.push('documented charges name no card or account to match against'); continue; }
      const pool = existing.filter((t) => !claimed.has(t.id) && t.amount < 0 && !takenByOther(t, p.order));
      const ok = (t, c) => -t.amount === c.amount && (c.date ? inWin(t, c.date, window) : inPW(t, p, window))
        && (c.acct ? t.account === c.acct : (!p.allowed || p.allowed.has(t.account)));
      const poolAll = existing.filter((t) => t.amount < 0 && !takenByOther(t, p.order));
      const missing = p.docCharges.filter((c) => !poolAll.some((t) => ok(t, c)));
      const taken = p.docCharges.filter((c) => !pool.some((t) => ok(t, c)) && poolAll.some((t) => ok(t, c)));
      if (!missing.length && taken.length) {
        const by = (c) => plans.find((q) => q !== p && q.matches.some((t) => ok(t, c)))?.order.orderNumber ?? 'another order';
        p.problems.push(`documented charge(s) ${taken.map((c) => `${fmt(c.amount)} (matched to order ${by(c)})`).join('; ')} also fit another order; can't tell which`);
        continue;
      }
      if (missing.length) {
        p.problems.push(`documented charge(s) not found in Actual: ${missing.map((c) => `${fmt(c.amount)} around ${c.date ?? p.orderDate}`).join('; ')}`);
        continue;
      }
      let combos;
      if (pieceAcct) combos = chargeAssignments(pool, p.docCharges, ok);
      else {
        const byAcct = {};
        for (const t of pool) (byAcct[t.account] ??= []).push(t);
        combos = Object.values(byAcct).flatMap((ts) => chargeAssignments(ts, p.docCharges, ok));
      }
      if (combos.length === 1) comboOf.set(p, combos[0]);
      else if (!combos.length) p.problems.push('each documented charge exists, but not as a one-to-one set in one account');
      else p.problems.push(`${combos.length} different sets of ${store.label} charges fit the documented charges; can't tell which`);
    }
    for (const p of plans.filter((x) => !x.invalid && !x.documented && !x.noMatch && !x.unverified && !x.matches.length && !x.noDigits
      && !store.strictMatching && !noTell(x))) {
      const pool = existing.filter((t) => !claimed.has(t.id) && t.amount < 0 && inPW(t, p, window)
        && (!p.allowed || p.allowed.has(t.account)) && !takenByOther(t, p.order));
      const byAcct = {};
      for (const t of pool) (byAcct[t.account] ??= []).push(t);
      const combos = Object.values(byAcct).flatMap((ts) => chargeCombos(ts, p.sum));
      if (combos.length === 1) comboOf.set(p, combos[0]);
      else if (combos.length > 1) p.problems.push(`${combos.length} different combinations of ${store.label} charges add up to ${fmt(p.sum)}; can't tell which`);
    }
    for (const [p, ts] of [...comboOf]) {
      const clash = ts.map((t) => conflictReason(t, p.order)).find(Boolean);
      if (clash) { p.problems.push(clash); comboOf.delete(p); }
    }
    const comboUse = new Map();
    for (const [p, ts] of comboOf) for (const t of ts) comboUse.set(t.id, [...(comboUse.get(t.id) ?? []), p]);
    for (const [p, ts] of comboOf) {
      const shared = ts.filter((t) => comboUse.get(t.id).length > 1);
      if (shared.length) {
        p.problems.push(`its charges ${shared.map(label).join(', ')} also fit another order; can't tell which`);
        continue;
      }
      p.matches = [...ts].sort((a, b) => a.date.localeCompare(b.date));
      for (const t of ts) claimed.add(t.id);
    }

    // Warning only (never changes a match): other same-payee charges nobody claimed, inside the
    // window of an order that did get matched. Lives in p.warnings, not in problems or the CSV.
    for (const p of plans) {
      if (!p.matches.length) continue;
      const w = p.noDigits ? noCardWindow : window;
      const n = existing.filter((t) => t.amount < 0 && !claimed.has(t.id) && !ownerOf(t) && inPW(t, p, w)).length;
      if (n) p.warnings.push(`${n} other unclaimed ${store.label} charge(s) in this order's date window; check the match is the right one`);
    }

    // Decide each order's status.
    for (const p of plans) {
      if (p.invalid) continue;
      const o = p.order;
      const parents = p.matches.filter((t) => t.is_parent);
      const ours = parents.filter((t) => mine(t, o));
      if (p.matches.length && parents.length === p.matches.length) {
        p.status = 'already-split';
        if (ours.length < parents.length) p.note = 'split earlier, not by this script';
        continue;
      }
      if (p.matches.length) {
        if (parents.length > ours.length) p.problems.push('some of the charges are already split (not by this script for this order)');
        if (p.matches.length === 1) {
          const t = p.matches[0];
          if (t.amount !== p.sum) p.problems.push(`splits total ${fmt(p.sum)} but the transaction is ${fmt(t.amount)}`);
          else p.parts = [{ txn: t, splits: p.splits }];
        } else {
          p.parts = allocate(p.splits, p.matches);
          if (!p.parts) p.problems.push('could not spread the lines over the charges');
        }
        // Resume: parts this script already split for this order are done.
        if (p.parts) for (const part of p.parts) part.done = !!part.txn.is_parent && mine(part.txn, o);
        p.status = p.problems.length ? 'blocked' : 'split-existing';
        continue;
      }
      if (p.documented && !p.matches.length && !p.problems.length) p.problems.push('documented charges are not resolved');
      const cardAcct = p.pay.cards.length === 1 && p.pay.cards[0].last4 ? acctByName[cardAccounts[p.pay.cards[0].last4]] : undefined;
      p.target = p.cardTotal ? -p.cardTotal : -(toCents(o.orderTotal) - p.pay.creditTotal);
      p.account = cardAcct;
      p.date = toISO(o.deliveredDate) ?? p.orderDate;
      if (!cardAcct) {
        const digits = p.pay.cards.filter((c) => c.last4).map((c) => c.last4);
        if (!p.unmappedCards.length) {
          if (p.mappedCards.length > 1) p.problems.push(`paid with more than one card (${p.mappedCards.join(', ')})`);
          else p.problems.push(digits.length ? `no account mapped for card(s) ${digits.join(', ')}` : 'no card info in export');
        }
      }
      if (!storePayee) p.problems.push(`payee "${store.payeeName}" is not in Actual (needed to create a transaction)`);
      const credits = p.pay.credits.map((c) => `-${c.note}`).join('');
      if (p.target !== p.sum && !p.noMatch) p.problems.push(`items+tax+tip+fees${credits} = ${fmt(p.sum)} but ${store.label} charged ${fmt(p.target)} (gap ${fmt(p.target - p.sum)})`);
      p.status = p.problems.length ? 'blocked' : 'create';
    }
    // ---------- Final safety pass ----------
    // Re-checks the finished plans over the FULL charge pool (claimed or not) and EVERY order, so the
    // invariants hold whichever path an earlier pass took. When in doubt, block.
    for (const p of plans) {
      if (p.rowDuplicates) p.warnings.push(`${p.rowDuplicates} identical duplicate row(s) for this order ID were ignored`);
      if (dupDiffers.has(String(p.order?.orderNumber ?? '').trim())) {
        p.problems.push('this order ID appears more than once with different data; can\'t tell which row is right');
        if (!p.invalid) p.status = 'blocked';
      }
    }
    const isSplit = (q) => (q.status === 'split-existing' || q.status === 'already-split') && q.matches.length > 0;
    const winOf = (q) => (q.noDigits ? noCardWindow : window);
    const couldBe = (q, amt) => (q.guardAmounts ? q.guardAmounts.has(amt) : amt <= (q.guardMax ?? Infinity));
    const sameId = (a, b) => { const id = String(a.order?.orderNumber ?? '').trim(); return id !== '' && id === String(b.order?.orderNumber ?? '').trim(); };
    // 2. A charge about to be split onto an order must not also be plausibly another order's charge.
    for (let round = 0; round < plans.length + 1; round++) {
      const toBlock = [];
      for (const p of plans) {
        if (p.status !== 'split-existing') continue;
        for (const c of p.matches) {
          if (mine(c, p.order)) continue; // already split for this very order: verified ownership
          const q = plans.find((x) => x !== p && !x.excluded && !sameId(x, p) && !isSplit(x)
            && couldBe(x, -c.amount)
            && inPW(c, x, winOf(x)) && (!x.allowed || x.allowed.has(c.account)));
          if (q) { toBlock.push([p, `charge ${label(c)} could also belong to order ${q.order.orderNumber}; can't tell which`]); break; }
        }
      }
      // Swapped charges: orders of one amount whose single charges could be handed out in another
      // way (every order fits another's charge) have no unique assignment: block the whole group.
      const singles = plans.filter((x) => x.status === 'split-existing' && x.matches.length === 1 && !mine(x.matches[0], x.order));
      const fits = (x, c) => -c.amount === -x.matches[0].amount && inPW(c, x, winOf(x)) && (!x.allowed || x.allowed.has(c.account));
      const seen = new Set();
      for (const a of singles) {
        if (seen.has(a)) continue;
        const group = [a], queue = [a];
        while (queue.length) {
          const x = queue.pop();
          for (const y of singles) if (!group.includes(y) && (fits(x, y.matches[0]) || fits(y, x.matches[0])) && x.matches[0].amount === y.matches[0].amount) { group.push(y); queue.push(y); }
        }
        group.forEach((x) => seen.add(x));
        if (group.length < 2) continue;
        // count perfect assignments of the group's orders to the group's charges (stop at 2)
        let count = 0;
        const usedC = new Set();
        const walk = (i) => {
          if (count > 1) return;
          if (i === group.length) { count++; return; }
          for (const y of group) {
            if (usedC.has(y.matches[0].id) || !fits(group[i], y.matches[0])) continue;
            usedC.add(y.matches[0].id); walk(i + 1); usedC.delete(y.matches[0].id);
          }
        };
        walk(0);
        if (count > 1) for (const x of group) toBlock.push([x, `charges could be swapped between orders ${group.map((y) => y.order.orderNumber).join(', ')}; can't tell which`]);
      }
      if (!toBlock.length) break;
      for (const [p, msg] of toBlock) { if (p.status === 'split-existing') { p.problems.push(msg); p.status = 'blocked'; } }
    }
    // 3. Create only if the charge is nowhere in Actual, no other order that is not split onto its own
    // charge could be the same one (same amount, or amount unknown), and the order ID is unique.
    const reach = window.before + window.after;
    const creating = plans.filter((p) => p.status === 'create');
    for (const p of creating) {
      const exists = existing.find((t) => t.amount === p.target && !ownedByOther(t, p.order) && inPW(t, p, window));
      if (exists) p.problems.push(reserved.has(String(exists.id))
        ? `charge ${label(exists)} is reserved by a pending or unclear log entry; not creating until that entry is settled`
        : `charge ${label(exists)} has this order's amount but was not matched to it; not creating a possible duplicate`);
      // Same account and amount under any other payee (blank or unrecognized) is also a possible duplicate.
      const other = !exists && p.account && allTxns.find((t) => !t.is_child && t.account === p.account.id && t.amount === p.target && !ownedByOther(t, p.order) && inPW(t, p, window));
      if (other) p.problems.push(`charge ${label(other)} in that account has this order's amount under another or blank payee; not creating a possible duplicate`);
      for (const q of plans) {
        if (q === p || q.excluded || sameId(q, p) || isSplit(q) || !(q.dates ?? [q.orderDate]).some((qd) => (p.dates ?? [p.orderDate]).some((pd) => qd && pd && Math.abs(dayDiff(qd, pd)) <= reach))) continue;
        const who = `${q.status === 'blocked' ? 'blocked order' : 'order'} ${q.order.orderNumber} (${q.orderDate})`;
        if (!couldBe(q, -p.target)) continue;
        if (q.guardAmounts == null) p.problems.push(`${who} could be the same charge: its amount cannot be verified; not creating a possible duplicate`);
        else p.problems.push(`${who} could be the same charge (same amount); not creating a possible duplicate`);
      }
      if (creating.some((q) => q !== p && sameId(q, p))) p.problems.push('another new transaction is planned for the same order ID; not creating a duplicate');
    }
    for (const p of creating) if (p.problems.length) p.status = 'blocked';
    const leftovers = existing.filter((t) => !claimed.has(t.id));
    return { plans, leftovers };
  }

  return { parsePayments, buildSplits, chargeCombos, allocate, preflight, planOrders };
}
