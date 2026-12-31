// Kept so the old command still works. Same as: node orders2actual.mjs --store walmart
process.argv.splice(2, 0, '--store', 'walmart');
await import('./orders2actual.mjs');
