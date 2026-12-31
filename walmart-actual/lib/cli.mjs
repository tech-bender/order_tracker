// Command line of orders2actual.mjs. Pure: it runs before any file is read or anything is
// connected, and throws on anything it does not fully understand (a mistyped --only must never
// widen an --apply to every order).
const FLAGS = { '--apply': 'apply', '--create': 'create', '--no-csv': 'noCsv' };
const VALUES = { '--store': 'store', '--only': 'only', '--orders': 'orders', '--csv': 'csv' };

export function parseArgs(argv) {
  const out = { apply: false, create: false, noCsv: false };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const isFlag = Object.hasOwn(FLAGS, a);
    if (!isFlag && !Object.hasOwn(VALUES, a)) throw new Error(`unknown argument ${JSON.stringify(a)}`);
    if (seen.has(a)) throw new Error(`${a} is given more than once`);
    seen.add(a);
    if (isFlag) { out[FLAGS[a]] = true; continue; }
    const v = argv[++i];
    if (v === undefined || !v.trim() || v.startsWith('-')) throw new Error(`${a} needs a value`);
    out[VALUES[a]] = v;
  }
  return out;
}
