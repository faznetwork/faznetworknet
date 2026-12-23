const test=require('node:test');const assert=require('node:assert');
const fs=require('fs');
test('helper validation ports reserved',()=>{const s=fs.readFileSync('scripts/vps/linuxVpnHelper.py','utf8');assert.match(s,/1024 <= p <= 65535/);assert.match(s,/RESERVED/);assert.match(s,/wireguard/);assert.match(s,/chap-secrets|CHAP/);assert.match(s,/nft|NFT/);});
test('expiry linux_hybrid',()=>{const s=fs.readFileSync('jobs/vpnExpirationCron.js','utf8');assert.match(s,/linux_hybrid/);assert.match(s,/linux\.expire/);});
