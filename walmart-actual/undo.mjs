// Revert one run of orders2actual.mjs / walmart2actual.mjs using changes-log.jsonl.
//   node undo.mjs            list runs in the log
//   node undo.mjs --run <iso> back up, then revert every change from that run
//   node undo.mjs --abandon <parentId>  mark an unclear interrupted change as abandoned (asks for "yes")
// Takes the same lock as --apply. An entry is refused (with a reason) if its parent no longer
// carries exactly the children that were logged.
import { connect } from './lib/actual.mjs';
import readline from 'node:readline/promises';
import { undoEntry, UndoRefused, readLog, describeBadLines, describeInterior, abandonEntry, appendLog, acquireLock, latestByParent, LOG_FILE, LOCK_FILE } from './lib/splits.mjs';
import { ownershipFromLog } from './lib/plan.mjs';
import { backup } from './lib/backup.mjs';

const argv = process.argv.slice(2);
const RUN = argv.includes('--run') ? argv[argv.indexOf('--run') + 1] : undefined;

const ABANDON = argv.includes('--abandon') ? argv[argv.indexOf('--abandon') + 1] : undefined;

const releaseLock = RUN || ABANDON ? acquireLock(LOCK_FILE) : () => {};
try {
  if (ABANDON) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try { await abandonEntry({ file: LOG_FILE, parentId: ABANDON, ask: (q) => rl.question(q), say: console.log }); } finally { rl.close(); }
    process.exit(0);
  }
  const { entries, bad, interior } = readLog(LOG_FILE);
  if (RUN && interior.length) throw new Error(describeInterior(interior, LOG_FILE));
  if (bad.length) console.log(describeBadLines(bad, LOG_FILE));
  // Latest entry per parentId wins: only changes whose latest state is finished (stage "done", or
  // older entries written before stages existed) and not undone are listed.
  const owned = ownershipFromLog(entries);
  const latest = latestByParent(entries);
  const changes = entries.filter((e) => latest.get(e.parentId) === e && owned.has(e.parentId));
  // A change logged as "pending" with no outcome came from an interrupted run: orders2actual.mjs
  // checks those against the budget and records what actually happened.
  const open = [...latest.values()].filter((e) => e.stage === 'pending');
  if (open.length) console.log(`Note: ${open.length} change(s) from an interrupted run are not settled yet; run orders2actual.mjs --apply (or a dry run) to check them first.`);
  if (!RUN) {
    const runs = [...new Set(changes.map((e) => e.run))];
    console.log(runs.length ? runs.map((r) => `${r}  (${changes.filter((e) => e.run === r).length} changes)`).join('\n') : 'Nothing to undo.');
    process.exit(0);
  }
  const todo = changes.filter((e) => e.run === RUN);
  if (!todo.length) throw new Error(`no un-reverted changes for run ${RUN}`);

  const api = await connect();
  let refused = 0;
  try {
    const bk = backup();
    console.log(`Backup OK: ${bk.dest}`);
    for (const e of [...todo].reverse()) {
      try {
        await undoEntry(api, e);
      } catch (err) {
        if (!(err instanceof UndoRefused)) throw err;
        refused++;
        console.log(`  REFUSED ${e.action} #${e.order}: ${err.message}`);
        continue;
      }
      appendLog({ ...e, undone: new Date().toISOString() }, LOG_FILE);
      console.log(`  reverted ${e.action} #${e.order} (${e.parentId})`);
    }
    await api.sync();
    console.log('Synced to server.');
    if (refused) { console.log(`${refused} change(s) were refused and left as they are.`); process.exitCode = 1; }
  } finally {
    await api.shutdown();
  }
} finally {
  releaseLock();
}
