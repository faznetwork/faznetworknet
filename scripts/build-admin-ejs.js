const fs = require('node:fs');
const path = require('node:path');

const viewsDir = path.resolve(__dirname, '../views');
const sectionsDir = path.join(viewsDir, 'admin-sections');
const manifest = require('../views/admin-sections/manifest.json');

// Preserve every byte, including the whitespace at section boundaries.
const parts = manifest.map(name => fs.readFileSync(path.join(sectionsDir, name)));
fs.writeFileSync(path.join(viewsDir, 'admin.ejs'), Buffer.concat(parts));
