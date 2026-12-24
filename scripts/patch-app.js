// Usage: node scripts/patch-app.js path/to/VirtualLooper.html
const fs = require('fs'), path = require('path');
const patchHtml = require('../lib-patch.js');
const src = process.argv[2];
if (!src) { console.error('Usage: node scripts/patch-app.js path/to/VirtualLooper.html'); process.exit(1); }
fs.mkdirSync(path.join(__dirname, '..', 'public'), { recursive: true });
fs.writeFileSync(path.join(__dirname, '..', 'public', 'index.html'), patchHtml(fs.readFileSync(src, 'utf8')));
console.log('wrote public/index.html');
