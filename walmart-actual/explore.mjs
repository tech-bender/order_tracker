// Read-only: list accounts, categories, and every Walmart transaction (with splits).
import { connect, cents } from './lib/actual.mjs';

const api = await connect();
try {
  const accounts = await api.getAccounts();
  const acctName = Object.fromEntries(accounts.map((a) => [a.id, a.name]));
  console.log('== Accounts');
  for (const a of accounts) console.log(`  ${a.name}${a.closed ? ' (closed)' : ''}${a.offbudget ? ' (off-budget)' : ''}`);

  const groups = await api.getCategoryGroups();
  const catName = {};
  console.log('\n== Categories');
  for (const g of groups) {
    console.log(`  [${g.name}]${g.hidden ? ' (hidden)' : ''}`);
    for (const c of g.categories ?? []) {
      catName[c.id] = c.name;
      console.log(`    ${c.name}${c.hidden ? ' (hidden)' : ''}`);
    }
  }

  const payees = await api.getPayees();
  const walmartPayees = payees.filter((p) => /wal[\s-]*mart/i.test(p.name));
  const payeeName = Object.fromEntries(payees.map((p) => [p.id, p.name]));
  console.log('\n== Walmart payees');
  for (const p of walmartPayees) console.log(`  ${JSON.stringify(p.name)}`);
  const wmIds = new Set(walmartPayees.map((p) => p.id));

  console.log('\n== Walmart transactions (all accounts, all dates)');
  for (const a of accounts) {
    const txns = await api.getTransactions(a.id, '2000-01-01', '2100-01-01');
    for (const t of txns) {
      const subs = t.subtransactions ?? [];
      const isWm = wmIds.has(t.payee) || subs.some((s) => wmIds.has(s.payee))
        || /wal[\s-]*mart/i.test(`${t.imported_payee ?? ''} ${t.notes ?? ''}`);
      if (!isWm) continue;
      console.log(`  ${t.date} ${acctName[t.account]} ${cents(t.amount)} payee=${JSON.stringify(payeeName[t.payee] ?? t.imported_payee ?? null)} cat=${JSON.stringify(catName[t.category] ?? null)} cleared=${t.cleared} split=${t.is_parent} notes=${JSON.stringify(t.notes ?? '')}`);
      for (const s of subs) {
        console.log(`      └ ${cents(s.amount)} cat=${JSON.stringify(catName[s.category] ?? null)} notes=${JSON.stringify(s.notes ?? '')}`);
      }
    }
  }
} finally {
  await api.shutdown();
}
