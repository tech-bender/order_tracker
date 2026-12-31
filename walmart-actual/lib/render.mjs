// Pure renderers for the dry-run report: console lines and the CSV. No I/O, no main code, so
// orders2actual.mjs and the tests share one implementation.
const cents = (n) => (n / 100).toFixed(2);

export const CSV_HEADER = ['order_number', 'order_date', 'status', 'txn_date', 'account', 'category', 'notes', 'amount'];

// Text that a spreadsheet would read as a formula (= + - @, tab, CR) gets a leading apostrophe.
export const guardText = (v) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

// rows[0] is the fixed header. In data rows every cell but the last (the amount, which is a
// number, so negatives stay numeric) is guarded. Always quoted; lines end with \n.
export function toCsv(rows) {
  const row = (r, i) => r.map((v, c) => {
    const t = String(v);
    return `"${(i > 0 && c < r.length - 1 ? guardText(t) : t).replace(/"/g, '""')}"`;
  }).join(',');
  return rows.map(row).join('\n') + '\n';
}

const LABEL = (create) => ({
  'already-split': 'ALREADY SPLIT - leave alone',
  'split-existing': 'SPLIT existing transaction',
  create: 'NOT IN ACTUAL - create new split transaction' + (create ? '' : ' (needs --create)'),
  blocked: 'BLOCKED - needs a decision',
});

// ctx: { storeLabel, create (bool), txnLabel(txn) -> string, accountName(accountId) -> string|undefined,
//        payeeName(payeeId) -> string|undefined }
// Returns { lines, rows, summary }: console lines (each printed with console.log; some start with
// a newline), the CSV rows including the header, and the status counts.
export function renderDryRun(plans, leftovers, ctx) {
  const { storeLabel, create, txnLabel, accountName, payeeName } = ctx;
  const label = LABEL(create);
  const lines = [];
  const rows = [CSV_HEADER];
  const printLines = (p, splits, date, account) => {
    for (const s of splits) {
      lines.push(`       ${cents(s.amount).padStart(8)}  ${String(s.category).padEnd(16)} ${s.note ?? ''}`);
      rows.push([p.order.orderNumber, p.orderDate, p.status, date ?? '', account ?? '', s.category, s.note ?? '', cents(s.amount)]);
    }
  };
  for (const p of plans) {
    const o = p.order;
    lines.push(`\n#${o.orderNumber}  ordered ${p.orderDate}  total ${o.orderTotal}  ${o.paymentSplit || '(no payment info)'}`);
    lines.push(`  => ${label[p.status]}${p.matches.length ? `  [matches ${p.matches.map(txnLabel).join(' + ')}]` : ''}${p.note ? `  (${p.note})` : ''}`);
    for (const pr of new Set(p.problems)) lines.push(`     ! ${pr}`);
    for (const w of p.warnings ?? []) lines.push(`     ~ warning: ${w}`);
    for (const r of p.review) lines.push(`     ? review: ${r}`);
    if (p.status === 'already-split' || p.invalid) continue;
    if (p.parts?.length > 1) {
      for (const part of p.parts) {
        lines.push(`     charge ${txnLabel(part.txn)}${part.done ? ' (already split by an earlier run)' : ''}:`);
        printLines(p, part.splits, part.txn.date, accountName(part.txn.account));
      }
    } else {
      const t = p.parts?.[0]?.txn;
      printLines(p, p.splits, t?.date ?? p.date, t ? accountName(t.account) : p.account?.name);
    }
    lines.push(`       ${cents(p.sum).padStart(8)}  = splits total`);
  }
  if (leftovers.length) {
    lines.push(`\n${storeLabel} transactions in Actual in this date range with no matching order:`);
    for (const t of leftovers) lines.push(`  ${txnLabel(t)} ${payeeName(t.payee) ?? '(split)'}`);
  }
  const summary = plans.reduce((a, p) => ({ ...a, [p.status]: (a[p.status] ?? 0) + 1 }), {});
  lines.push(`\nSummary: ${JSON.stringify(summary)}`);
  return { lines, rows, summary };
}
