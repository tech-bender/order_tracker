// Costco: warehouse receipts from the orders GraphQL response (data.receiptsWithCounts.receipts[]).
// PREVIEW: built from samples only, not yet checked against a live grab. Costco online orders
// (getOnlineOrders) are not read yet.
// A receipt the page has only listed (no line amounts, no date) is "partial": it is reported,
// never saved with made-up zeros. Opening that receipt on Costco's page loads its details.
globalThis.OG_PROVIDERS = globalThis.OG_PROVIDERS || {};
globalThis.OG_PROVIDERS.costco = (() => {
  const { fmtDate, centsOrNull, needCents, fromCents, decodeEntities } = globalThis.OG_UTIL;

  const idOf = (r) => {
    const parts = [r?.warehouseNumber, r?.registerNumber, r?.transactionNumber, r?.transactionDate];
    if (parts.some((p) => p == null || p === '')) return null;
    return parts.map((p) => String(p).slice(0, 20)).join('-');
  };

  // 'full' | 'partial' | 'invalid' (with a reason)
  const status = (r) => {
    if (!r || typeof r !== 'object' || !Array.isArray(r.itemArray)) return { kind: 'invalid', why: 'not a receipt' };
    if (!fmtDate(r.transactionDate)) return { kind: 'partial', why: 'receipt details not loaded (no date)' };
    if (!idOf(r)) return { kind: 'invalid', why: 'receipt number incomplete' };
    if (centsOrNull(r.total) == null) return { kind: 'partial', why: 'no receipt total' };
    if (!r.itemArray.length || r.itemArray.some((i) => centsOrNull(i?.amount) == null)) return { kind: 'partial', why: 'some line amounts not loaded' };
    if (centsOrNull(r.taxes) == null) return { kind: 'partial', why: 'no tax amount' };
    if ((r.tenderArray ?? []).some((t) => centsOrNull(t?.amountTender) == null)) return { kind: 'partial', why: 'a payment has no amount' };
    return { kind: 'full' };
  };
  const usable = (r) => status(r).kind === 'full';

  const normalize = (r) => {
    if (!usable(r)) return null;
    const items = r.itemArray.map((i) => ({
      usItemId: String(i.itemNumber ?? ''),
      productName: decodeEntities([i.itemDescription01, i.itemDescription02].filter(Boolean).join(' ').trim()),
      productLink: '',
      quantity: Number.isFinite(Number(i.unit)) && Number(i.unit) !== 0 ? Number(i.unit) : 1,
      price: fromCents(centsOrNull(i.amount)),
    }));
    const payments = (r.tenderArray ?? []).map((t) => {
      const last4 = String(t.displayAccountNumber ?? '').match(/(\d{4})\D*$/)?.[1];
      const amt = fromCents(needCents(t.amountTender, 'payment amount', idOf(r), 'Costco'));
      return last4 ? `Ending in ${last4}: ${amt}` : `${t.tenderDescription ?? t.tenderTypeName ?? 'Payment'}: ${amt}`;
    });
    const total = centsOrNull(r.total);
    return {
      store: 'costco',
      channel: 'warehouse',
      orderNumber: idOf(r),
      orderDate: fmtDate(r.transactionDate),
      deliveredDate: '',
      orderTotal: fromCents(total),
      tax: fromCents(needCents(r.taxes, 'tax amount', idOf(r), 'Costco')),
      tip: '',
      deliveryCharges: '',
      bagFee: '',
      otherFees: '',
      donations: '',
      // Instant savings are already netted into the item amounts (subTotal = sum of items).
      discounts: '',
      paymentSplit: payments.join('; '),
      items,
      warehouse: String(r.warehouseName ?? ''),
      ...(total < 0 || /refund|return/i.test(String(r.transactionType ?? '')) ? { refund: true } : {}),
    };
  };
  return { id: 'costco', normalize, usable, status };
})();
