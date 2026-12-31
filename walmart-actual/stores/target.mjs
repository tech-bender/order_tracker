// Store profile: Target (online orders and in-store receipts from Order Grabber).
export default {
  id: 'target',
  label: 'Target',
  ordersFile: 'Target_Orders.json',             // Order Grabber's JSON export, in the home folder
  itemMapFile: 'item-maps/target.json',          // tcin -> { note, category, review? }
  overridesFile: 'order-overrides.target.json',
  csvFile: 'target_splits.csv',
  payeeName: 'Target.Com',                       // payee for newly created transactions (as in Actual)
  payeeRe: /\btarget\b/i,                        // what counts as an existing Target charge
  itemKey: 'usItemId',                           // Order Grabber puts the tcin here
  fees: [['Shipping', 'deliveryCharges'], ['Fees', 'otherFees']],
  // Payment labels Order Grabber writes when there are no card digits ("Ending in NNNN" is a card).
  tenders: [
    // Target gift cards follow the Walmart Cash convention: a positive line in "discounts".
    // Flagged for review because a gift card you bought yourself is not really a discount.
    { re: /gift ?card/i, kind: 'credit', note: 'Target gift card', category: 'discounts', review: true },
    { re: /^(paypal|apple ?pay|google ?pay)$/i, kind: 'card' },
  ],
  credits: [],
  // In-store card charges usually post within a few days.
  window: { before: 1, after: 7 },
  noCardWindow: { before: 1, after: 3 },  // before: 1 because a receipt dated late can post a day earlier
  strictMatching: true,                  // verify the order before matching; combos only with order.charges[]
};
