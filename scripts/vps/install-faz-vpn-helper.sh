#!/bin/bash
# Run as root on the gateway in a maintenance window. Restarting Accel disconnects sessions.
set -euo pipefail
umask 077
[[ $EUID == 0 ]]
cd -- "$(dirname -- "$0")"
test -x /usr/local/bin/accel-cmd
test -f /etc/accel-ppp/chap-secrets
python3 -I - <<'PY'
import os, re, subprocess, tempfile
from pathlib import Path

def checked(*args, data=None):
    return subprocess.run(args, input=data, capture_output=True, text=True, check=True).stdout

def prepare(text):
    # Only the audited inet faz layout. Reject partial installs and ambiguous hooks.
    hooks = {'public_in':'faz_pre', 'public_out':'faz_post', 'forward':'faz_forward'}
    start = list(re.finditer(r'(?m)^\s*table\s+inet\s+faz\s*\{', text))
    if len(start) != 1:
        raise ValueError('Expected one inet faz table')
    pos = start[0].end()
    end = pos
    depth = 1
    while depth:
        ch = text[end]
        depth += (ch == '{') - (ch == '}')
        end += 1
    body = text[pos:end-1]
    existing = any(name in body for name in hooks.values())
    for base, name in hooks.items():
        pattern = r'(?m)^\s*chain\s+' + base + r'\s*\{\s*type\s+[^{}]*?hook\s+\w+\s+priority\s+[^;{}]+;(?:\s*policy\s+\w+;)?[ \t]*'
        found = list(re.finditer(pattern, body))
        if len(found) != 1:
            raise ValueError('Unsupported base chain ' + base)
        at = found[0].end()
        if existing:
            if not re.match(r'\s*jump\s+'+name+r'\b',body[at:]) or not re.search(r'chain\s+'+name+r'\s*\{',body):
                raise ValueError('Partial managed configuration')
        else:
            body = body[:at] + '\n        jump ' + name + '\n' + body[at:]
    if not existing:
        body = ''.join('\n    chain '+name+' { }\n' for name in hooks.values()) + body
    return text[:pos] + body + text[end-1:]

def cli(text):
    if re.search(r'(?m)^\s*\[cli\]',text):
        part = re.split(r'(?m)^\s*\[cli\]',text)
        if len(part) != 2 or re.findall(r'(?m)^\s*(?:tcp|telnet)\s*=.*',part[1].split('[')[0].strip()) != ['tcp=127.0.0.1:2001']:
            raise ValueError('Review existing CLI binding')
        return text
    return text.rstrip() + '\n\n[cli]\ntcp=127.0.0.1:2001\n'

def replace(path, text):
    with tempfile.NamedTemporaryFile(dir=path.parent,mode='w',delete=False) as f:
        f.write(text)
    os.replace(f.name,path)

def install():
    nft, accel = Path('/etc/nftables.conf'), Path('/etc/accel-ppp.conf')
    original, before = nft.read_text(), accel.read_text()
    updated, after = prepare(original), cli(before)
    checked('nft','-c','-f','-',data=updated)
    if before != after:
        replace(accel,after)
        try:
            checked('systemctl','restart','accel-ppp')
            checked('/usr/local/bin/accel-cmd','-H','127.0.0.1','-p','2001','show','stat')
        except Exception:
            replace(accel,before)
            checked('systemctl','restart','accel-ppp')
            raise
    if updated != original:
        replace(nft,updated)
        try:
            checked('nft','-f',str(nft))
        except Exception:
            replace(nft,original)
            raise
    for chain in ('faz_pre','faz_post','faz_forward'):
        checked('nft','list','chain','inet','faz',chain)

install()
PY
install -d -o root -g root -m 0700 /var/lib/faz-vpn
install -o root -g root -m 0750 linuxVpnHelper.py /usr/local/sbin/faz-vpn-helper
chmod 0600 /etc/accel-ppp/chap-secrets
