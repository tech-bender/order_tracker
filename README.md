# Order Tracker

Order Grabber is a Chrome and Brave extension for browsing your purchases by day, looking up item prices, and exporting receipts. The optional Actual Budget importer splits a bank transaction into categorized lines for the items you bought.

**For the dashboard alone, all you need is a desktop browser and an account with a supported retailer.** You can skip the command-line setup.

| Store | What you can collect | Actual Budget importer |
| --- | --- | --- |
| Target | Online orders and in-store receipts linked to your account | Yes |
| Amazon US | Physical orders in preview. Digital orders and card details are excluded. | No |
| Costco US | Warehouse receipts you open on the site, in preview | Yes |
| Walmart | Use a separate Walmart Invoice Exporter JSON file | Yes |
| Sam’s Club | Reader under development | No |

## Install the extension

1. Download the [latest source ZIP](https://github.com/tech-bender/order_tracker/archive/refs/heads/main.zip) and extract it into a folder you can keep. Alternatively, clone the repository.
2. Enter `chrome://extensions` in Chrome or `brave://extensions` in Brave.
3. Enable **Developer mode** and choose **Load unpacked**.
4. Select **order-grabber → extension** inside the extracted folder. This is the folder containing `manifest.json`.
5. Pin **Order Grabber** from the browser’s Extensions menu. Refresh any retailer tabs that were already open.

## Collect your first receipts

1. Click the extension icon to open the side panel. Use a store link to open its order history, sign in on the retailer’s site, and let the page finish loading.
2. Start with a week when you know you made a purchase. Enter the dates and click **Grab orders**. Keep the retailer tab open until the scan finishes.
3. For Costco, first open **Orders & Purchases → Warehouse**, choose a date range on Costco, and open the individual receipts. Collect small batches. If the panel reports missing responses, reload the retailer page and open fewer receipts at once.
4. Click **Dashboard** and compare a receipt with the retailer’s order details before collecting a larger range.

Leave **Only collect new orders** checked for routine updates. The extension revisits recent orders from the past 21 days and orders whose totals need checking. To refresh older purchases, choose a date range and uncheck it. **Stop** keeps saved progress. Use **Retry failed** for individual failures or run **Grab orders** again for incomplete pages.

## Find what you bought on a particular day

Choose a store such as **Target**, then select **Orders**. Use the month menu or arrows to move between months with purchases. Click a date with a dollar amount to see every matching receipt. Each receipt shows quantities, unit prices, line totals, tax, fees, discounts and available payment details. Click an order number to collapse or expand it. Choose **All dates** to clear the date selection.

On **Items**, search by product name or item ID. Sort by recency, spending, frequency or name. Expand a product to see individual purchases and click a date to return to its receipts. Unit prices come from the receipt line divided by quantity. Order-wide discounts can change what you ultimately paid.

On **Overview**, check spending by month and store. **Needs attention** lists receipts whose totals need review. Store, period and order-type filters affect the dashboard.

## Export, restore and update

On **Orders**, choose **Export this view** for matching orders, or tick individual orders and choose **Export selected**. Selected orders can include rows hidden by filters. Check the selection count first.

| Format | Best use |
| --- | --- |
| JSON | Back up one store at a time, restore orders, or use the importer |
| Orders CSV | Sum purchases without repeating the order total for each item |
| Items CSV | Analyze quantities and line prices |
| Excel | Open both Orders and Items sheets in one workbook |

Use **Import saved files** on the dashboard to merge previously exported Order Grabber JSON. A complete saved order generally takes precedence over an older import. **Clear kept orders** removes the selected store’s local records. Export a backup before clearing data, uninstalling the extension or switching browser profiles.

For updates, replace the source in the same installation folder, click **Reload** on the extension management page, and refresh the dashboard and retailer tabs.

## Privacy

The extension uses the retailer session in your browser. It stores orders in the current browser profile. Use separate profiles for separate household accounts if you want to keep their histories apart. Treat downloaded receipts and diagnostic samples as private. **Save sample of this page** can include personal details even after redaction. Keep samples, exports, budget backups, logs and credentials out of public issues and commits.

## Troubleshooting

- **Grab is disabled or the Target key is missing.** Open the store’s order history from the side panel, reload the retailer tab, wait for the order list, and try again.
- **A store asks you to sign in or complete a check.** Finish that step on the store’s own page before resuming. Use a shorter date range for a long Amazon history.
- **An order is missing.** Check the store, period, channel, date and search filters. Check the side panel for an incomplete scan. Repeat the relevant range with new-only collection off.
- **A receipt is flagged.** Compare the line items, taxes, fees, tender amounts and discounts against the original receipt. Review unresolved differences before using the importer.

## Optional Actual Budget setup

These instructions assume a Unix-like shell and a self-hosted Actual server. The CLI downloads a local budget copy and connects to your server even for a dry run. Use a private working directory. The extension works independently.

1. Install Node.js and npm. From the repository root, run `cd walmart-actual` and `npm ci`. Run the remaining importer commands from this directory.
2. Set the environment variable `ACTUAL_SYNC_ID` to the sync ID shown in your Actual budget settings. Set `ACTUAL_SERVER_URL` if your server differs from `http://localhost:5006`.
3. Create `~/.config/walmart-actual/secrets.env` with one `KEY=value` per line. Set `ACTUAL_SERVER_PASSWORD` and `ACTUAL_ENCRYPTION_PASSWORD` using your own server and budget passwords. This version requires both. Restrict access with `chmod 600 ~/.config/walmart-actual/secrets.env`.
4. Create a local `card-accounts.json` mapping card suffixes to exact Actual account names. For example, `{"1234": "Example Card"}`. Use only the last four digits.
5. Export JSON for a single store. Run a dry run to identify unmapped items and check the account and dates.

```sh
node orders2actual.mjs --store target --orders "$HOME/Downloads/Target_Orders.json"
```

The dry run prints proposed changes and writes a local CSV. Add `--no-csv` to skip the report file. Use `--store costco` or `--store walmart` with the corresponding export.

### Categorize items

Create the relevant mapping file under `walmart-actual`. Create the `item-maps` directory if needed. Use `item-maps/target.json`, `item-maps/costco.json`, or `item-map.json` for Walmart. Each key is the exported item’s `usItemId`. Replace this fictional example with your own item IDs and exact Actual category names.

```json
{
  "10001": { "note": "Example item", "category": "Groceries" }
}
```

Run the dry run again. Review the payees and fee categories in `stores/` and the category settings in `orders2actual.mjs`. Resolve missing mappings and ambiguous matches before applying. Check gift cards and store credits carefully because the profiles can treat them as discounts. Orders without a usable card mapping can require manual matching.

### Apply and undo

Before writing, the importer expects local Actual server files under `~/docker/actual_budget/actual-data` and creates backups under `~/docker/actual_budget/backups`. Review `lib/backup.mjs` if your layout differs. SQLite CLI and Python 3 are required. Backups and the local `data/` directory contain decrypted financial data.

After reviewing the dry run, replace `ORDER_NUMBER` with one verified order number. Check the resulting split in Actual before widening the scope.

```sh
node orders2actual.mjs --store target --orders "$HOME/Downloads/Target_Orders.json" --apply --only ORDER_NUMBER
```

Omitting `--only` applies all eligible matches. Adding `--create` with `--apply` also allows new transactions. Keep `changes-log.jsonl` for recovery. Run `node undo.mjs` to list runs and `node undo.mjs --run RUN_ID` to revert a specific run. Undo can refuse entries changed since import.

## Run the tests

After installing the importer dependencies, run this from the repository root. Keep both project directories together. Amazon parser tests use a local Chromium installation.

```sh
node --test order-grabber/tests/ walmart-actual/test/
```
