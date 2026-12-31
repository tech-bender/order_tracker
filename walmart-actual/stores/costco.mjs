// Store profile: Costco warehouse receipts from Order Grabber (preview reader).
export default {
  id: 'costco',
  label: 'Costco',
  ordersFile: 'Costco_Orders.json',
  itemMapFile: 'item-maps/costco.json',          // Costco item number -> { note, category, review? }
  overridesFile: 'order-overrides.costco.json',
  csvFile: 'costco_splits.csv',
  payeeName: 'Costco',
  payeeRe: /costco/i,
  itemKey: 'usItemId',                           // Order Grabber puts the Costco item number here
  fees: [],
  // Instant savings are already netted into Costco's line amounts, so there is no discount line.
  // Costco cash cards / shop cards are a stored-value payment: shown as a credit line for review.
  tenders: [
    { re: /shop card|cash card|costco cash/i, kind: 'credit', note: 'Costco shop card', category: 'discounts', review: true },
  ],
  credits: [],
  window: { before: 1, after: 5 },
  noCardWindow: { before: 0, after: 3 },
  verifyBeforeMatch: true,               // net, lines and tenders must agree before auto-match
};
