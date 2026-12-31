// Amazon: reads the order pages themselves (Amazon has no order JSON the page loads).
//   list:    /your-orders/orders?timeFilter=year-YYYY&page=N   (10 orders a page)
//   details: /your-orders/order-details?orderID=<id>
// Structure taken from saved samples (Dec 2026): blocks are marked data-component="...".
// Not in the details page: which card paid and per-shipment charges (Amazon draws the payment
// method later with a separate script). paymentSplit stays empty until a printable-invoice sample
// shows where they are; the importer then treats the order as "no card info".
// parseDetails returns one order and THROWS with a reason for any layout it does not recognise,
// so the grab lists it as failed instead of saving zeros.
globalThis.OG_PROVIDERS = globalThis.OG_PROVIDERS || {};
globalThis.OG_PROVIDERS.amazon = (() => {
  const { MONTHS, isoDay, centsOrNull, lineCents, fromCents } = globalThis.OG_UTIL;

  const text = (el) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  // "December 7, 2026" -> "Dec 7, 2026" (the format every store's orders use), '' if not a real date.
  const amazonDate = (s) => {
    const m = String(s ?? '').match(/\b([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})\b/);
    if (!m) return '';
    const mon = m[1][0].toUpperCase() + m[1].slice(1, 3).toLowerCase();
    if (!MONTHS.includes(mon)) return '';
    const d = `${mon} ${Number(m[2])}, ${m[3]}`;
    return isoDay(d) ? d : '';
  };
  const ORDER_ID = /^(?:\d{3}|D\d{2})-\d{7}-\d{7}$/;

  // ---------- list page ----------
  // Returns { orders: [{ id, date ('' if unreadable), total (cents or null) }], hasNext }.
  const parseList = (doc) => {
    const orders = [];
    for (const card of doc.querySelectorAll('.js-order-card')) {
      const slot = card.getAttribute('data-csa-c-slot-id') ?? '';
      const id = text(card.querySelector('.yohtmlc-order-id [dir="ltr"]')) || slot.split('.').pop();
      if (!ORDER_ID.test(id)) continue;
      // Header cells are "label / value" pairs: Order placed, Total, Ship to, Ordered by.
      // Only the date and total are read; the recipient cells are never touched.
      let date = '', total = null;
      for (const li of card.querySelectorAll('.order-header__header-list-item')) {
        const label = text(li.querySelector('.a-text-caps')).toLowerCase();
        const value = text(li.querySelector('.aok-break-word'));
        if (label === 'order placed') date = amazonDate(value);
        else if (label === 'total') total = centsOrNull(value);
      }
      if (!orders.some((o) => o.id === id)) orders.push({ id, date, total });
    }
    const next = doc.querySelector('.a-pagination li.a-last');
    return { orders, hasNext: !!next && !next.classList.contains('a-disabled') && !!next.querySelector('a') };
  };

  // ---------- details page ----------
  // Order Summary lines -> order fields. Known labels first; anything else is a discount when
  // negative and a fee when positive, so the order still adds up and nothing is dropped silently.
  const SKIP = /^(total before tax|subtotal before tax)/;
  const summary = (doc, id) => {
    const rows = [...doc.querySelectorAll('[data-component="chargeSummary"] .od-line-item-row')];
    if (!rows.length) throw new Error(`${id}: no Order Summary on the details page`);
    const f = { subtotal: null, grand: null, tax: 0, ship: 0, discounts: 0, fees: 0, refund: false, unknown: [] };
    for (const r of rows) {
      const label = text(r.querySelector('.od-line-item-row-label')).replace(/:\s*$/, '').toLowerCase();
      const c = centsOrNull(text(r.querySelector('.od-line-item-row-content')));
      if (c == null) throw new Error(`${id}: Order Summary line "${label}" has no amount`);
      if (/^item\(s\) subtotal/.test(label)) f.subtotal = c;
      else if (/^grand total/.test(label)) f.grand = c;
      else if (SKIP.test(label)) continue;
      else if (/refund/.test(label)) f.refund = true; // after-the-fact refunds are not part of the charge
      else if (/tax/.test(label)) f.tax += c;
      else if (/shipping|handling|delivery/.test(label)) f.ship += c; // "Free Shipping: -$5.99" nets out here
      else if (/gift card|reward|points|promotion|coupon|discount|savings|subscribe/.test(label)) f.discounts += Math.abs(c);
      else if (c < 0) { f.discounts += -c; f.unknown.push(label); }
      else { f.fees += c; f.unknown.push(label); }
    }
    if (f.grand == null) throw new Error(`${id}: the Order Summary has no Grand Total`);
    return f;
  };

  const items = (doc, id) => [...doc.querySelectorAll('[data-component="purchasedItemsRightGrid"]')].map((row) => {
    const a = row.querySelector('[data-component="itemTitle"] a');
    const name = text(a);
    if (!name) throw new Error(`${id}: an item has no title`);
    const asin = (a.getAttribute('href') ?? '').match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/)?.[1] ?? '';
    // Quantity: blank means 1 (seen in samples); a number is used when Amazon shows one,
    // either in the quantity block or as a badge on the item picture.
    const badge = row.parentElement?.querySelector('.od-item-view-qty, .product-image__qty');
    const qText = text(row.querySelector('[data-component="quantity"]')) || text(badge);
    const qty = qText ? Number(qText.match(/\d+/)?.[0]) : 1;
    if (!(qty > 0)) throw new Error(`${id}: item ${asin || name.slice(0, 30)} has an unreadable quantity "${qText}"`);
    const unit = text(row.querySelector('[data-component="unitPrice"] .a-offscreen'));
    const price = unit ? lineCents(unit.replace(/[$,]/g, ''), qty) : null;
    if (price == null) throw new Error(`${id}: item ${asin || name.slice(0, 30)} has no price`);
    return {
      usItemId: asin,
      productName: name,
      productLink: asin ? `https://www.amazon.com/dp/${asin}` : '',
      quantity: qty,
      price: fromCents(price),
    };
  });

  const parseDetails = (doc, expectId) => {
    const id = text(doc.querySelector('[data-component="orderId"]'));
    if (!ORDER_ID.test(id)) throw new Error(`${expectId}: not an order details page Order Grabber can read (digital, Fresh and Whole Foods orders use other pages)`);
    if (expectId && id !== expectId) throw new Error(`${expectId}: Amazon answered with a different order`);
    const date = amazonDate(text(doc.querySelector('[data-component="orderDate"]')));
    if (!date) throw new Error(`${id}: no readable order date`);
    const its = items(doc, id);
    if (!its.length) throw new Error(`${id}: no items found on the details page`);
    const s = summary(doc, id);
    const order = {
      store: 'amazon',
      channel: 'online',
      orderNumber: id,
      orderDate: date,
      orderTotal: fromCents(s.grand),
      tax: fromCents(s.tax),
      deliveryCharges: fromCents(s.ship),
      otherFees: fromCents(s.fees),
      discounts: fromCents(s.discounts),
      paymentSplit: '',
      items: its,
    };
    // Explain a mismatch with Amazon's own subtotal (e.g. a cancelled or unreadable item).
    const sum = its.reduce((a, i) => a + centsOrNull(i.price), 0);
    const checks = [];
    if (s.subtotal != null && sum !== s.subtotal) checks.push(`items add to ${fromCents(sum)} but Amazon's item subtotal is ${fromCents(s.subtotal)} (off by ${fromCents(s.subtotal - sum)})`);
    if (s.unknown.length) checks.push(`Order Summary lines not recognised: ${s.unknown.join(', ')}`);
    if (checks.length) order.check = checks.join('; ');
    if (s.refund) order.refund = true;
    return order;
  };

  const listUrl = (year, page) => `https://www.amazon.com/your-orders/orders?timeFilter=year-${year}&page=${page}`;
  const detailsUrl = (id) => `https://www.amazon.com/your-orders/order-details?orderID=${encodeURIComponent(id)}`;

  return { id: 'amazon', parseList, parseDetails, amazonDate, listUrl, detailsUrl };
})();
