// Shared connection helper for the Actual Budget API.
// Reads secrets from ~/.config/walmart-actual/secrets.env and never prints them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import api from '@actual-app/api';

export const SERVER_URL = process.env.ACTUAL_SERVER_URL || 'http://localhost:5006';
export const SYNC_ID = process.env.ACTUAL_SYNC_ID;
export const PROJECT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const DATA_DIR = path.join(PROJECT_DIR, 'data'); // holds a DECRYPTED copy of the budget

function loadSecrets() {
  const file = path.join(os.homedir(), '.config/walmart-actual/secrets.env');
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  for (const k of ['ACTUAL_SERVER_PASSWORD', 'ACTUAL_ENCRYPTION_PASSWORD']) {
    if (!out[k]) throw new Error(`${k} missing from ${file}`);
  }
  return out;
}

export async function connect() {
  if (!SYNC_ID) throw new Error('Set ACTUAL_SYNC_ID to the budget sync ID before connecting.');
  const secrets = loadSecrets();
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(DATA_DIR, 0o700);
  await api.init({ dataDir: DATA_DIR, serverURL: SERVER_URL, password: secrets.ACTUAL_SERVER_PASSWORD });
  await api.downloadBudget(SYNC_ID, { password: secrets.ACTUAL_ENCRYPTION_PASSWORD });
  return api;
}

export const cents = (n) => (n / 100).toFixed(2);
