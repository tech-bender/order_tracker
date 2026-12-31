// Backup taken before any write. Throws (and so aborts the run) if any step fails.
//  1. Server files: online sqlite backup of every .sqlite (safe while the container runs),
//     plain copy of the .blob files and .migrate, integrity_check on each copy.
//  2. The API's decrypted budget (db.sqlite + metadata.json) zipped, restorable from
//     Actual's "Import file" screen.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DATA_DIR, SYNC_ID } from './actual.mjs';

const SERVER_DATA = path.join(os.homedir(), 'docker/actual_budget/actual-data');
const BACKUP_ROOT = path.join(os.homedir(), 'docker/actual_budget/backups');

function sqliteBackup(src, dst) {
  execFileSync('sqlite3', ['-readonly', src, `.backup '${dst}'`]);
  const check = execFileSync('sqlite3', [dst, 'pragma integrity_check;']).toString().trim();
  if (check !== 'ok') throw new Error(`integrity_check failed for ${dst}: ${check}`);
}

function budgetDir() {
  for (const d of fs.readdirSync(DATA_DIR)) {
    const meta = path.join(DATA_DIR, d, 'metadata.json');
    if (fs.existsSync(meta) && JSON.parse(fs.readFileSync(meta, 'utf8')).groupId === SYNC_ID) return path.join(DATA_DIR, d);
  }
  throw new Error(`no downloaded budget for ${SYNC_ID} in ${DATA_DIR}`);
}

export function backup() {
  const dest = path.join(BACKUP_ROOT, new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  fs.chmodSync(BACKUP_ROOT, 0o700);
  const copied = [];

  for (const sub of ['server-files', 'user-files']) {
    const srcDir = path.join(SERVER_DATA, sub);
    fs.mkdirSync(path.join(dest, sub), { mode: 0o700 });
    for (const f of fs.readdirSync(srcDir)) {
      const src = path.join(srcDir, f);
      const dst = path.join(dest, sub, f);
      if (f.endsWith('.sqlite')) sqliteBackup(src, dst);
      else if (f.endsWith('.blob')) fs.copyFileSync(src, dst);
      else continue;
      copied.push(`${sub}/${f}`);
    }
  }
  if (!copied.some((f) => f.startsWith('user-files/group-'))) throw new Error('no user-files/group-*.sqlite found to back up');
  fs.copyFileSync(path.join(SERVER_DATA, '.migrate'), path.join(dest, '.migrate'));

  const bdir = budgetDir();
  const stage = path.join(dest, 'budget-stage');
  fs.mkdirSync(stage, { mode: 0o700 });
  sqliteBackup(path.join(bdir, 'db.sqlite'), path.join(stage, 'db.sqlite'));
  fs.copyFileSync(path.join(bdir, 'metadata.json'), path.join(stage, 'metadata.json'));
  const zip = path.join(dest, 'budget-import.zip');
  execFileSync('python3', ['-m', 'zipfile', '-c', zip, 'db.sqlite', 'metadata.json'], { cwd: stage });
  execFileSync('python3', ['-m', 'zipfile', '-t', zip]);
  fs.rmSync(stage, { recursive: true });
  fs.chmodSync(zip, 0o600);

  return { dest, files: [...copied, '.migrate', 'budget-import.zip'] };
}
