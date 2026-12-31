// Store profile: everything orders2actual.mjs needs to know about one retailer.
export default {
  id: 'walmart',
  label: 'Walmart',                      // used in report messages
  ordersFile: 'Walmart_Orders.json',     // default export, looked up in the home folder
  itemMapFile: 'item-map.json',          // item id -> { note, category, review? }
  overridesFile: 'order-overrides.json', // lines the export is missing
  csvFile: 'walmart_splits.csv',         // dry-run output
  payeeName: 'Walmart.Com',              // payee for newly created transactions
  payeeRe: /wal[\s-]*mart/i,             // what counts as an existing transaction from this store
  itemKey: 'usItemId',                   // item field that item-map is keyed on
  fees: [['Delivery fee', 'deliveryCharges'], ['Bag fee', 'bagFee']], // [note, order field]
  // Non-card payments in paymentSplit that become a positive credit line.
  credits: [{ re: /walmart cash/i, note: 'Walmart Cash', category: 'discounts' }],
  verifyBeforeMatch: true,               // net, lines and tenders must agree before auto-match
};
