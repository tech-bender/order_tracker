// Target: reads order detail JSON from api.target.com.
//   online:   /post_orders/v1/<order_number>
//   in store: /post_orders/v1/orders/<store_receipt_id>/store
// normalize* returns one order, null for a cancelled ($0) order, and THROWS when a needed amount is
// missing (so the grab lists it as failed with a reason instead of saving zeros).
globalThis.OG_PROVIDERS = globalThis.OG_PROVIDERS || {};
globalThis.OG_PROVIDERS.target = (() => {
  const { fmtDateLocal, centsOrNull, needCents, cents, lineCents, fromCents, decodeEntities, reconciles } = globalThis.OG_UTIL;

  // Target's product total only explains an order that does not balance; on its own it is not a failure.
  const withCheck = (o, check) => (check && !reconciles(o) ? { ...o, check } : o);

  const need = (v, what, id) => needCents(v, what, id, 'Target');

  // Lines that were never charged: cancelled ones (e.g. substitution failure) and free promotional
  // gift cards ("spend $X, get a $N GiftCard", line_indicators.free_gift). Bought gift cards stay.
  const charged = (l) => !l.cancellation?.cancel_reason_code && l.line_indicators?.free_gift !== true;

  const items = (d, id, linkFor) => d.packages.flatMap((p) => p.order_lines ?? []).filter(charged).map((l) => {
    if (!l.item?.tcin) throw new Error(`${id}: a line has no item number`);
    if (l.quantity == null || String(l.quantity).trim() === '') throw new Error(`${id}: line ${l.item.tcin} has no quantity`);
    const price = lineCents(l.item.unit_price, l.quantity);
    if (price == null) throw new Error(`${id}: line ${l.item.tcin} has no price or quantity`);
    return {
      usItemId: String(l.item.tcin),
      productName: decodeEntities(l.item.description),
      productLink: linkFor(l.item.tcin),
      quantity: Number(l.quantity),
      price: fromCents(price),
    };
  });

  // Gift cards also carry digits, but they are not a bank card: label them "GiftCard *NNNN" so the
  // importer treats them as a gift-card payment, never as a card charge to match.
  // (Which field names the type is not confirmed from samples; all three are checked.)
  const isGiftCard = (p) => [p.payment_type, p.payment_subtype, p.guest_display_payment_type].some((v) => /gift/i.test(String(v ?? '')));
  // A payment with no amount is an error (never $0.00); a real 0 stays 0.
  const paymentCents = (d, id) => (d.payments ?? []).map((p) => need(p.amount, 'payment amount', id));
  const payments = (d, id) => (d.payments ?? []).map((p) => {
    const last4 = String(p.card_number ?? '').match(/(\d{4})\D*$/)?.[1];
    const amt = fromCents(need(p.amount, 'payment amount', id));
    if (isGiftCard(p)) return `GiftCard${last4 ? ` *${last4}` : ''}: ${amt}`;
    if (last4) return `Ending in ${last4}: ${amt}`;
    const type = String(p.payment_type ?? 'Payment');
    return `${type === 'CASH' ? 'Cash' : type}: ${amt}`;
  });

  // Merchandise check: the charged lines should add up to Target's own product total.
  const productCheck = (its, productTotal) => {
    const pt = centsOrNull(productTotal);
    if (pt == null) return '';
    const sum = its.reduce((a, i) => a + cents(i.price.replace(/[$,]/g, '')), 0);
    return sum === pt ? '' : `items add to ${fromCents(sum)} but Target's product total is ${fromCents(pt)} (off by ${fromCents(pt - sum)})`;
  };

  // Tip on an online order (tip_order.tip_amount, charged under its own tip_order_number).
  // Returns { cents, number } or null. Where the money went depends on the payments:
  //   payments = grand total + tip  -> same charge: the tip is a field of this order ('same')
  //   payments = grand total        -> the tip is a separate charge: its own record ('separate')
  //   anything else                 -> unmatched: the order is flagged, the tip is not guessed at
  const tipOf = (d) => {
    const c = centsOrNull(d.tip_order?.tip_amount);
    if (!c) return null;
    return { cents: c, number: String(d.tip_order?.tip_order_number ?? d.tip_order_number ?? '') };
  };
  const tipMode = (d, id, total, tip) => {
    if (!tip) return 'none';
    const paid = d.payments?.length ? paymentCents(d, id).reduce((a, c) => a + c, 0) : null;
    if (paid === total + tip.cents) return 'same';
    if (paid === total && /^[A-Za-z0-9][A-Za-z0-9-]{2,79}$/.test(tip.number) && tip.number !== id) return 'separate';
    return 'unmatched';
  };

  const normalize = (d) => {
    if (!d || !d.order_number || !Array.isArray(d.packages)) return null;
    const id = String(d.order_number);
    const s = d.summary ?? {};
    const total = need(s.grand_total, 'order total', id);
    const its = items(d, id, (tcin) => `https://www.target.com/p/-/A-${tcin}`);
    // $0 with no real (charged, uncancelled) line is a cancelled order: null, isCancelled() confirms it.
    // $0 with a real line (e.g. a promotional membership) is a legitimate receipt and is kept.
    if (total === 0 && !its.length) return null;
    const tip = tipOf(d);
    const mode = tipMode(d, id, total, tip);
    // Shipping net of shipping promotions; regional, handling and gift-wrap fees together.
    const shipping = cents(s.total_shipping_charges) - cents(s.total_shipping_adjustments);
    const otherFees = cents(s.total_regional_fees) + cents(s.handling_fee) + cents(s.total_giftwrap_charges);
    const productNote = productCheck(its, s.total_product_price);
    // The tip note is always kept (an order with no payments reconciles, which would drop a plain check).
    const tipNote = mode === 'unmatched' ? `tip ${fromCents(tip.cents)} does not match the payments (not added)` : '';
    const finish = (o) => {
      const w = withCheck(o, productNote);
      return tipNote ? { ...w, check: [w.check, tipNote].filter(Boolean).join('; ') } : w;
    };
    return finish({
      store: 'target',
      channel: 'online',
      orderNumber: id,
      orderDate: fmtDateLocal(d.order_date),
      deliveredDate: '',
      orderTotal: fromCents(mode === 'same' ? total + tip.cents : total),
      tax: fromCents(need(s.total_taxes, 'tax amount', id)),
      tip: mode === 'same' ? fromCents(tip.cents) : '',
      deliveryCharges: shipping ? fromCents(shipping) : '',
      bagFee: '',
      otherFees: otherFees ? fromCents(otherFees) : '',
      donations: '',
      // Promotions Target took off the order. Positive = discount.
      discounts: cents(s.total_adjustments) ? fromCents(cents(s.total_adjustments)) : '',
      paymentSplit: payments(d, id).join('; '),
      items: its,
    });
  };

  // In-store receipt. Unit prices are strings here. Card payments carry the last 4 digits;
  // cash shows as "Cash: $x".
  const normalizeStore = (d) => {
    if (!d || !d.store_receipt_id || !Array.isArray(d.packages)) return null;
    const id = String(d.store_receipt_id);
    const s = d.summary ?? {};
    const total = need(s.grand_total, 'receipt total', id);
    const its = items(d, id, () => '');
    if (total === 0 && !its.length) return null;
    const check = productCheck(its, s.total_product_price);
    return withCheck({
      store: 'target',
      channel: 'store',
      orderNumber: id,
      orderDate: fmtDateLocal(d.order_date),
      deliveredDate: '',
      orderTotal: fromCents(total),
      tax: fromCents(need(s.total_taxes, 'tax amount', id)),
      tip: '',
      deliveryCharges: '',
      bagFee: '',
      otherFees: '',
      donations: '',
      discounts: cents(s.total_adjustments) ? fromCents(cents(s.total_adjustments)) : '',
      paymentSplit: payments(d, id).join('; '),
      items: its,
    }, check);
  };
  // The tip as its own record, when the tip is a separate charge (see tipOf). null otherwise.
  // No items, card unknown (paymentSplit empty). The date is the order's date.
  const tipRecord = (d) => {
    if (!d || !d.order_number || !Array.isArray(d.packages)) return null;
    const id = String(d.order_number);
    const total = need(d.summary?.grand_total, 'order total', id);
    const tip = tipOf(d);
    if ((total === 0 && !items(d, id, () => '').length) || tipMode(d, id, total, tip) !== 'separate') return null;
    // Same card as the parent when the parent was paid by exactly one card (same text the order uses);
    // no card or several payments: card unknown, left empty.
    const only = d.payments?.length === 1 ? d.payments[0] : null;
    const last4 = only && !isGiftCard(only) ? String(only.card_number ?? '').match(/(\d{4})\D*$/)?.[1] : null;
    return {
      store: 'target', channel: 'online', orderNumber: tip.number, parentOrderNumber: id, orderDate: fmtDateLocal(d.order_date), deliveredDate: '',
      orderTotal: fromCents(tip.cents), tax: '', tip: fromCents(tip.cents), deliveryCharges: '', bagFee: '', otherFees: '',
      donations: '', discounts: '', paymentSplit: last4 ? `Ending in ${last4}: ${fromCents(tip.cents)}` : '', items: [],
    };
  };
  // normalize() plus the separate tip record: [] for a $0 order, [order] or [order, tipOrder].
  const normalizeAll = (d) => {
    const o = normalize(d);
    if (!o) return [];
    const t = tipRecord(d);
    return t ? [o, t] : [o];
  };

  // The separate tip records a successfully read online detail says exist: [] or [tipOrderNumber].
  // null when it cannot say (unmatched or unreadable tip, payments missing or not the total): kept tip
  // records are then left alone.
  const tipChildren = (d) => {
    if (!d || !d.order_number || !Array.isArray(d.packages)) return null;
    const total = centsOrNull(d.summary?.grand_total);
    if (total == null) return null;
    if (d.tip_order && Object.keys(d.tip_order).length && centsOrNull(d.tip_order.tip_amount) == null) return null;
    const id = String(d.order_number);
    const tip = tipOf(d);
    const mode = tipMode(d, id, total, tip);
    if (mode === 'separate') return [tip.number];
    if (mode === 'same') return [];
    if (mode !== 'none' || !d.payments?.length) return null;
    return paymentCents(d, id).reduce((a, c) => a + c, 0) === total ? [] : null;
  };

  // True only for a detail of exactly this order (same id, same channel) in which EVERY line carries a
  // cancellation code. A $0 order that still has a real line (e.g. a free membership) is a receipt, not
  // a cancellation. The samples show no order-level status field (only per-package grouping_metadata and
  // per-line cancellation), so an order with no lines is never reported as cancelled.
  const isCancelled = (d, id, channel) => {
    const got = channel === 'store' ? d?.store_receipt_id : d?.order_number;
    if (got == null || String(got) !== String(id) || !Array.isArray(d?.packages)) return false;
    const lines = d.packages.flatMap((p) => p?.order_lines ?? []);
    return lines.length > 0 && lines.every((l) => !!l?.cancellation?.cancel_reason_code);
  };
  // What a fetched detail is, for the grab loop (id/channel = what was asked for):
  //   'order'      -> normalize()/normalizeStore()/normalizeAll() will give an order (or throw with a reason)
  //   'cancelled'  -> exactly this order, every line cancelled (isCancelled)
  //   'free'       -> exactly this order, $0, no paid line (e.g. only free promo gift cards): nothing to save
  //   'unreadable' -> not a detail of this id/channel
  const classify = (d, id, channel) => {
    const got = channel === 'store' ? d?.store_receipt_id : d?.order_number;
    if (got == null || String(got) !== String(id) || !Array.isArray(d?.packages)) return 'unreadable';
    if (isCancelled(d, id, channel)) return 'cancelled';
    if (centsOrNull(d.summary?.grand_total) === 0 && !items(d, String(id), () => '').length) return 'free';
    return 'order';
  };
  return { id: 'target', normalize, normalizeStore, normalizeAll, tipChildren, isCancelled, classify };
})();
