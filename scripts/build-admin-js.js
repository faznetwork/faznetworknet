const fs = require('node:fs');
const path = require('node:path');

const jsDir = path.resolve(__dirname, '../public/js');
const modulesDir = path.join(jsDir, 'admin');
const manifest = require('../public/js/admin/manifest.json');

// Preserve every byte, including the whitespace at module boundaries.
const parts = manifest.map(name => fs.readFileSync(path.join(modulesDir, name)));
fs.writeFileSync(path.join(jsDir, 'admin-app.js'), Buffer.concat(parts));
