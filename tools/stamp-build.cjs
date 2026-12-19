// Writes electron/build-info.json so the app knows which commit it was built from (used by the in-app updater).
const fs = require('node:fs');
const path = require('node:path');
const sha = process.env.GITHUB_SHA || 'dev';
fs.writeFileSync(path.join(__dirname, '..', 'electron', 'build-info.json'), JSON.stringify({ sha, time: new Date().toISOString() }) + '\n');
console.log('build-info:', sha);
