const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const viewsDir = path.resolve(__dirname, '../views');
const sectionsDir = path.join(viewsDir, 'admin-sections');
const manifest = require('../views/admin-sections/manifest.json');

test('the admin manifest lists each EJS section exactly once', () => {
  const files = fs.readdirSync(sectionsDir).filter(name => name.endsWith('.ejs'));
  assert.deepEqual([...manifest].sort(), files.sort());
});

test('admin.ejs matches the sections in manifest order', () => {
  const parts = manifest.map(name => fs.readFileSync(path.join(sectionsDir, name)));
  const bundle = fs.readFileSync(path.join(viewsDir, 'admin.ejs'));
  assert.ok(Buffer.concat(parts).equals(bundle), 'Run npm run build to regenerate admin.ejs');
});
