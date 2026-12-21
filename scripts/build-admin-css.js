const fs = require('node:fs');
const path = require('node:path');

const cssDir = path.resolve(__dirname, '../public/css');
const modulesDir = path.join(cssDir, 'admin');
const manifest = require('../public/css/admin/manifest.json');

// Preserve every byte, including the whitespace at module boundaries.
const parts = manifest.map(name => fs.readFileSync(path.join(modulesDir, name)));
fs.writeFileSync(path.join(cssDir, 'admin-app.css'), Buffer.concat(parts));
