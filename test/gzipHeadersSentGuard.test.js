const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");

test("gzip middleware never touches headers after they are sent (express-session writetop crash)", () => {
  const start = server.indexOf("const startGzip=");
  assert.ok(start > 0, "startGzip exists");
  const body = server.slice(start, start + 900);
  const guard = body.indexOf("if(res.headersSent)return false;");
  const remove = body.indexOf('res.removeHeader("Content-Length")');
  assert.ok(guard >= 0 && remove > guard, "headersSent guard runs before removeHeader");
  assert.match(body, /try\{/, "header mutation wrapped in try/catch");
  assert.match(server, /if\(compressing&&gzip\)\{gzip\.write\(chunk,encoding,callback\)/, "write guards null gzip");
  assert.match(server, /if\(compressing&&gzip\)\{\s*\n\s*if\(chunk\)gzip\.write\(chunk,encoding\);/, "end guards null gzip");
});
