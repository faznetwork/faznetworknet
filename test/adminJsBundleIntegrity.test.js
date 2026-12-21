const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const jsDir = path.resolve(__dirname, '../public/js');
const modulesDir = path.join(jsDir, 'admin');
const manifest = require('../public/js/admin/manifest.json');

test('the admin manifest lists each JavaScript module exactly once', () => {
  const files = fs.readdirSync(modulesDir).filter(name => name.endsWith('.js'));
  assert.deepEqual([...manifest].sort(), files.sort());
});

test('admin-app.js matches the modules in manifest order', () => {
  const parts = manifest.map(name => fs.readFileSync(path.join(modulesDir, name)));
  const bundle = fs.readFileSync(path.join(jsDir, 'admin-app.js'));
  assert.ok(Buffer.concat(parts).equals(bundle), 'Run npm run build to regenerate admin-app.js');
});
