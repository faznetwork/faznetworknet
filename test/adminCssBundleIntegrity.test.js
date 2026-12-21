const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const cssDir = path.resolve(__dirname, '../public/css');
const modulesDir = path.join(cssDir, 'admin');
const manifest = require('../public/css/admin/manifest.json');

test('the admin manifest lists each CSS module exactly once', () => {
  const files = fs.readdirSync(modulesDir).filter(name => name.endsWith('.css'));
  assert.deepEqual([...manifest].sort(), files.sort());
});

test('admin-app.css matches the manifest in cascade order', () => {
  const parts = manifest.map(name => fs.readFileSync(path.join(modulesDir, name)));
  const bundle = fs.readFileSync(path.join(cssDir, 'admin-app.css'));
  assert.ok(Buffer.concat(parts).equals(bundle), 'Run npm run build to regenerate admin-app.css');
});
