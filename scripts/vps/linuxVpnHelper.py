#!/usr/bin/python3 -I
"""Root-owned, no-argument gateway helper. See README before installing."""
import base64
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

ROOT = Path('/var/lib/faz-vpn')
STATE = ROOT / 'managed.json'
CHAP = Path('/etc/accel-ppp/chap-secrets')
WG = '/usr/bin/wg'
IP = '/usr/sbin/ip'
NFT = '/usr/sbin/nft'
CLI = '/usr/local/bin/accel-cmd'
HOST = '72.62.245.143'
GW = '10.190.0.1'
RESERVED = {3000, 5432, 8291, 8728, 8729, 21102, 21443, 51820}
CHAINS = ('faz_pre', 'faz_post', 'faz_forward')


def require(condition):
    if not condition:
        raise ValueError('invalid gateway state')


def run(*args, data=''):
    return subprocess.run(args, input=data, capture_output=True, check=True, timeout=5,
                          text=True, env={'PATH': '/usr/sbin:/usr/bin:/usr/local/bin'}).stdout


def write(path, text):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


def key_ok(k):
    return (isinstance(k, str) and re.fullmatch('[a-zA-Z0-9+/]{43}=', k)
            and base64.b64encode(base64.b64decode(k, validate=True)).decode() == k
            and any(base64.b64decode(k)))


def validate(clients):
    require(type(clients) is list)
    seen = set()

    def unique(kind, value):
        require((kind, value) not in seen)
        seen.add((kind, value))

    for c in clients:
        require(set(c) == {'id', 'tenant', 'protocol', 'username', 'ip', 'key', 'alias', 'password', 'forwards'})
        for field in ('id', 'tenant'):
            require(re.fullmatch('[1-9][0-9]{0,18}', c[field]))
        unique('id', c['id'])
        require(re.fullmatch('[a-zA-Z0-9]{3,48}', c['username']))
        unique('username', c['username'].lower())
        ip = c['ip']
        require(str(ipaddress.IPv4Address(ip)) == ip and ip.startswith('10.190.')
                and ip not in (GW, '10.190.0.11', '10.190.0.0', '10.190.255.255'))
        unique('ip', ip)
        alias = c['alias']
        if alias is not None:
            require(str(ipaddress.IPv4Address(alias)) == alias and alias.startswith('10.200.')
                    and alias.endswith('.2') and int(alias.split('.')[2]) not in (0, 1, 11, 255))
            unique('ip', alias)
        if c['protocol'] == 'wireguard':
            require(key_ok(c['key']) and c['password'] is None)
            unique('key', c['key'])
        else:
            require(c['protocol'] == 'sstp' and c['key'] is None and re.fullmatch('[0-9a-f]{48}', c['password']))
        for f in c['forwards']:
            require(set(f) == {'target', 'port', 'destination'})
            require(f['target'] and f['target'] in (ip, alias))
            require(all(type(p) is int and 1024 <= p <= 65535 for p in (f['port'], f['destination'])))
            require(f['port'] not in RESERVED)
            unique('port', f['port'])


def ppp_links():
    links = {}
    for dev in json.loads(run(IP, '-j', '-4', 'addr', 'show')):
        if re.fullmatch('ppp[0-9]+', dev['ifname']):
            for a in dev['addr_info']:
                if a.get('local') == GW and a.get('peer'):
                    links[a['peer'].split('/')[0]] = dev['ifname']
    return links


def status():
    active = set(ppp_links())
    peers = dict(line.split() for line in run(WG, 'show', 'wg0', 'latest-handshakes').splitlines())
    for line in run(WG, 'show', 'wg0', 'allowed-ips').splitlines():
        k, ips = line.split(maxsplit=1)
        if 0 <= time.time() - int(peers.get(k, 0)) < 180:
            active.update(i.strip().split('/')[0] for i in ips.split(',') if i.strip().endswith('/32'))
    return {'ok': True, 'online': sorted(active), 'serverKey': run(WG, 'show', 'wg0', 'public-key').strip()}


def rules(clients, links):
    lines = ['flush chain inet faz ' + name for name in CHAINS]
    for c in clients:
        dev = 'wg0' if c['key'] else links.get(c['ip'])
        if not dev:
            continue
        for f in c['forwards']:
            p, host, d = f['port'], f['target'], f['destination']
            incoming = f'iifname "eth0" ip daddr {HOST} tcp dport {p}'
            match = (f'iifname "eth0" oifname "{dev}" ct status dnat ct original proto-dst {p} '
                     f'ip daddr {host} tcp dport {d}')
            lines.extend([
                f'add rule inet faz faz_pre {incoming} dnat ip to {host}:{d}',
                f'add rule inet faz faz_post {match} snat ip to {GW}',
                f'add rule inet faz faz_forward {match} ct state {{ new, established }} accept',
                f'add rule inet faz faz_forward iifname "{dev}" oifname "eth0" ip saddr {host} '
                f'tcp sport {d} ct original proto-dst {p} ct status dnat ct direction reply ct state established accept'
            ])
    return '\n'.join(lines) + '\n'


def apply(clients):
    validate(clients)
    old = json.loads(STATE.read_text()) if STATE.exists() else []
    old_keys = {c['key'] for c in old if c['key']}
    keys = {c['key'] for c in clients if c['key']}
    existing = run(WG, 'show', 'wg0', 'allowed-ips').splitlines()
    owned = {addr for c in clients for addr in (c['ip'], c['alias']) if addr}
    require(run(WG, 'show', 'wg0', 'public-key').strip() not in keys)
    for line in existing:
        key, ips = line.split(maxsplit=1)
        if key not in old_keys:
            require(key not in keys)
            for prefix in ips.split(','):
                if prefix.strip() != '(none)':
                    network = ipaddress.ip_network(prefix.strip())
                    require(not any(ipaddress.ip_address(a) in network for a in owned))

    # Preserve every unmanaged line. Never import an existing account by name.
    keep = [line for line in CHAP.read_text().splitlines() if not line.endswith(' # faz-managed')]
    unmanaged = {line.split()[0].strip('"').lower() for line in keep if line.strip()}
    secrets = []
    for c in clients:
        if not c['key']:
            require(c['username'].lower() not in unmanaged)
            secrets.append(f"{c['username']} * {c['password']} {c['ip']} # faz-managed")
    links = ppp_links()
    run(NFT, '-c', '-f', '-', data=rules(clients, links))
    # Close obsolete NAT paths first. Only the three dedicated chains are writable.
    if old != [{k: v for k, v in c.items() if k != 'password'} for c in clients]:
        run(NFT, '-f', '-', data=rules([], {}))
    for key in old_keys - keys:
        run(WG, 'set', 'wg0', 'peer', key, 'remove')
    content = ''.join(line + '\n' for line in keep + secrets)
    if content != CHAP.read_text():
        write(CHAP, content)
    for c in old:
        if not c['key'] and c['ip'] in links and not any(
                x['id'] == c['id'] and x['username'] == c['username'] for x in clients):
            run(CLI, 'terminate', 'ip', c['ip'], 'hard')
        for addr in (c['alias'], c['ip'] if c['key'] else None):
            if addr and addr not in owned and run(IP, 'route', 'show', addr + '/32', 'proto', '186').strip():
                run(IP, 'route', 'del', addr + '/32', 'proto', '186')
    # Journal ownership before creating peers, so interrupted operations can be replayed.
    write(STATE, json.dumps([{k: v for k, v in c.items() if k != 'password'} for c in clients]))
    links = ppp_links()
    for c in clients:
        dev = links.get(c['ip'])
        if c['key']:
            dev = 'wg0'
            ips = ','.join(a + '/32' for a in (c['ip'], c['alias']) if a)
            run(WG, 'set', 'wg0', 'peer', c['key'], 'allowed-ips', ips)
        if dev:
            for addr in (c['ip'] if c['key'] else None, c['alias']):
                if addr:
                    run(IP, 'route', 'replace', addr + '/32', 'dev', dev, 'src', GW, 'proto', '186')
    run(NFT, '-f', '-', data=rules(clients, links))


def main():
    import fcntl
    os.umask(0o077)
    require(len(sys.argv) == 1)
    request = json.load(sys.stdin)
    if request != {'op': 'status'}:
        require(set(request) == {'op', 'clients'} and request['op'] == 'sync')
        with (ROOT / 'lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            apply(request['clients'])
    print(json.dumps(status()))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('{"ok":false}')
        sys.exit(1)
