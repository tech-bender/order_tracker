// Stores this extension knows about. Shared by the content script, side panel and dashboard.
// `ready` = a reader exists. `preview` = the reader was built from samples and has not yet been
// checked against a live grab. `history` = the page to open before grabbing.
globalThis.OG_VERSION = '0.3.0';
globalThis.OG_STORES = [
  { id: 'target', label: 'Target', host: 'www.target.com', file: 'Target_Orders.json', ready: true,
    history: 'https://www.target.com/orders', coverage: 'online orders and in-store receipts',
    // Kept orders saved by 0.2, which labelled gift-card payments as cards ("Ending in NNNN"):
    // orders showing more than one card are fetched again so the labels get corrected.
    refetch: (o) => (String(o.paymentSplit ?? '').match(/Ending in \d{4}/gi) ?? []).length > 1 },
  { id: 'amazon', label: 'Amazon', host: 'www.amazon.com', file: 'Amazon_Orders.json', ready: true, preview: true,
    history: 'https://www.amazon.com/your-orders/orders',
    coverage: 'online orders: items, tax, shipping and total (not yet which card paid; digital orders skipped)' },
  { id: 'costco', label: 'Costco', host: 'www.costco.com', file: 'Costco_Orders.json', ready: true, preview: true,
    history: 'https://www.costco.com/myaccount/#/app/4900eb1f-0c10-4bd9-99c3-c59e6c1ecebf/ordersandpurchases',
    coverage: 'warehouse receipts the Costco page has loaded (preview; online orders not read yet)' },
  { id: 'samsclub', label: "Sam's Club", host: 'www.samsclub.com', file: 'SamsClub_Orders.json', ready: false,
    history: 'https://www.samsclub.com/orders', coverage: 'reader not built yet' },
];
globalThis.ogStoreForUrl = (url) => {
  try {
    const host = new URL(url).host;
    return globalThis.OG_STORES.find((s) => s.host === host) ?? null;
  } catch {
    return null;
  }
};
