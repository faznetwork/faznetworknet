"use strict";

const db = require("../db");
const mikrotikService = require("./mikrotikService");
const { audit: defaultAudit } = require("./auditService");

const RESCUE_TAG = "faz-rescue-dhcp";
const RESCUE_POOL_NAME = "rescue-pool";
const RESCUE_POOL_RANGES = "172.30.0.10-172.30.3.254";
const RESCUE_ADDRESS_CIDR = "172.30.0.1/22";
const RESCUE_NETWORK_CIDR = "172.30.0.0/22";
const RESCUE_GATEWAY = "172.30.0.1";
const RESCUE_DHCP_NAME = "dhcp-rescue";
const RESCUE_WALLED_GARDEN = "faz-walled-garden";
const DEFAULT_SERVER_IP = "72.62.245.143";
const RESCUE_MIN_INT = ipv4ToInt("172.30.0.0");
const RESCUE_MAX_INT = ipv4ToInt("172.30.3.255");

function fail(message, statusCode = 400, code = "RESCUE_DHCP_ERROR") {
  return Object.assign(new Error(message), { statusCode, code });
}

function ipv4ToInt(ip) {
  const parts = String(ip || "").trim().split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
}

function rangeFromToken(token) {
  const raw = String(token || "").trim();
  if (!raw) return null;
  const dash = raw.indexOf("-");
  if (dash > 0) {
    const a = ipv4ToInt(raw.slice(0, dash).trim());
    const b = ipv4ToInt(raw.slice(dash + 1).trim());
    if (a !== null && b !== null) return a <= b ? [a, b] : [b, a];
    return null;
  }
  const slash = raw.indexOf("/");
  if (slash > 0) {
    const base = ipv4ToInt(raw.slice(0, slash).trim());
    const prefixText = raw.slice(slash + 1).trim();
    if (base === null || !/^\d{1,2}$/.test(prefixText)) return null;
    const prefix = Number(prefixText);
    if (prefix < 0 || prefix > 32) return null;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    const start = (base & mask) >>> 0;
    const end = (start | (~mask >>> 0)) >>> 0;
    return [start, end];
  }
  const single = ipv4ToInt(raw);
  return single !== null ? [single, single] : null;
}

function overlapsRescueSubnet(value) {
  const tokens = String(value || "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const tok of tokens) {
    const span = rangeFromToken(tok);
    if (!span) continue;
    if (span[0] <= RESCUE_MAX_INT && span[1] >= RESCUE_MIN_INT) {
      return true;
    }
  }
  return false;
}

function normalizePortalHost(rawHost) {
  const text = String(rawHost || "").trim();
  if (!text) return "isp.faznetwork.com";
  try {
    const parsed = text.includes("://") ? new URL(text) : new URL(`https://${text}`);
    return String(parsed.hostname || "").trim().toLowerCase() || "isp.faznetwork.com";
  } catch (_) {
    return text.replace(/^https?:\/\//i, "").split("/")[0].split(":")[0].trim().toLowerCase() || "isp.faznetwork.com";
  }
}

function walledGardenEntries({ portalHost, serverIp }) {
  const host = normalizePortalHost(portalHost);
  const ip = ipv4ToInt(serverIp) !== null ? String(serverIp).trim() : DEFAULT_SERVER_IP;
  const set = new Set([host, "isp.faznetwork.com", ip]);
  return Array.from(set).filter(Boolean);
}

function validateInterfaceName(name) {
  const clean = String(name || "").trim();
  if (!clean || clean.length > 64 || /[\x00-\x1f\x7f]/.test(clean)) {
    throw fail("Valid PPPoE bridge/VLAN interface name is required.", 400, "INVALID_INTERFACE");
  }
  return clean;
}

function buildRescueCliScript({ interfaceName = "<PPPOE_INTERFACE>", portalHost, serverIp } = {}) {
  const iface = String(interfaceName || "<PPPOE_INTERFACE>").trim() || "<PPPOE_INTERFACE>";
  const entries = walledGardenEntries({ portalHost, serverIp });
  const lines = [
    "# Rescue DHCP & Walled Garden (172.30.0.0/22) — safe & idempotent",
    `/ip pool add name=${RESCUE_POOL_NAME} ranges=${RESCUE_POOL_RANGES}`,
    `/ip address add address=${RESCUE_ADDRESS_CIDR} interface="${iface}" comment="${RESCUE_TAG}"`,
    `/ip dhcp-server network add address=${RESCUE_NETWORK_CIDR} gateway=${RESCUE_GATEWAY} dns-server=${RESCUE_GATEWAY} comment="${RESCUE_TAG}"`,
    `/ip dhcp-server add name=${RESCUE_DHCP_NAME} interface="${iface}" address-pool=${RESCUE_POOL_NAME} lease-time=10m disabled=no comment="${RESCUE_TAG}"`,
    ...entries.map((entry) => `/ip firewall address-list add list=${RESCUE_WALLED_GARDEN} address=${entry} comment="${RESCUE_TAG}"`),
    `/ip firewall filter add chain=input src-address=${RESCUE_NETWORK_CIDR} protocol=udp dst-port=53 action=accept comment="${RESCUE_TAG}" place-before=0`,
    `/ip firewall filter add chain=input src-address=${RESCUE_NETWORK_CIDR} protocol=tcp dst-port=53 action=accept comment="${RESCUE_TAG}" place-before=0`,
    `/ip firewall filter add chain=forward src-address=${RESCUE_NETWORK_CIDR} protocol=udp dst-port=53 action=accept comment="${RESCUE_TAG}" place-before=0`,
    `/ip firewall filter add chain=forward src-address=${RESCUE_NETWORK_CIDR} protocol=tcp dst-port=53 action=accept comment="${RESCUE_TAG}" place-before=0`,
    `/ip firewall filter add chain=forward src-address=${RESCUE_NETWORK_CIDR} dst-address-list=${RESCUE_WALLED_GARDEN} protocol=tcp dst-port=80,443 action=accept comment="${RESCUE_TAG}" place-before=0`,
    `/ip firewall filter add chain=forward dst-address=${RESCUE_NETWORK_CIDR} connection-state=established,related action=accept comment="${RESCUE_TAG}" place-before=0`,
    `/ip firewall filter add chain=forward src-address=${RESCUE_NETWORK_CIDR} action=drop comment="${RESCUE_TAG}" place-before=0`,
    `/ip firewall nat add chain=srcnat src-address=${RESCUE_NETWORK_CIDR} dst-address-list=${RESCUE_WALLED_GARDEN} action=masquerade comment="${RESCUE_TAG}"`
  ];
  return lines.join("\n");
}

async function listTenantRouters(tenantId, { query } = {}) {
  const q = query || db.query.bind(db);
  const tid = Number(tenantId);
  if (!Number.isInteger(tid) || tid <= 0) {
    throw fail("Valid tenant context is required.", 400, "INVALID_TENANT");
  }
  const { rows } = await q(
    `SELECT id, router_name, host, api_type, status
       FROM router_devices
      WHERE tenant_id = $1 AND is_active = TRUE AND api_type = 'native_api'
      ORDER BY id ASC`,
    [tid]
  );
  return rows || [];
}

function str(v) {
  return v == null ? "" : String(v);
}

function bool(v) {
  return v === true || String(v).toLowerCase() === "true" || String(v).toLowerCase() === "yes";
}

function inspectRouterState(raw, { portalHost, serverIp }) {
  const pppoeServers = Array.isArray(raw.pppoeServers) ? raw.pppoeServers : [];
  const pools = Array.isArray(raw.pools) ? raw.pools : [];
  const addresses = Array.isArray(raw.addresses) ? raw.addresses : [];
  const dhcpServers = Array.isArray(raw.dhcpServers) ? raw.dhcpServers : [];
  const dhcpNetworks = Array.isArray(raw.dhcpNetworks) ? raw.dhcpNetworks : [];
  const addressLists = Array.isArray(raw.addressLists) ? raw.addressLists : [];
  const filters = Array.isArray(raw.filters) ? raw.filters : [];

  const ifaceSet = new Set();
  for (const s of pppoeServers) {
    const iface = str(s.interface).trim();
    if (iface && !bool(s.disabled)) ifaceSet.add(iface);
  }
  for (const s of pppoeServers) {
    const iface = str(s.interface).trim();
    if (iface) ifaceSet.add(iface);
  }
  const pppoeInterfaces = Array.from(ifaceSet);

  const poolRow = pools.find((p) => str(p.name) === RESCUE_POOL_NAME) || null;
  const addressRow = addresses.find((a) => str(a.comment) === RESCUE_TAG || str(a.address) === RESCUE_ADDRESS_CIDR) || null;
  const dhcpServerRow = dhcpServers.find((d) => str(d.name) === RESCUE_DHCP_NAME || str(d.comment) === RESCUE_TAG) || null;
  const dhcpNetworkRow = dhcpNetworks.find((n) => str(n.comment) === RESCUE_TAG || str(n.address) === RESCUE_NETWORK_CIDR) || null;
  const gardenRows = addressLists.filter((l) => str(l.list) === RESCUE_WALLED_GARDEN && str(l.comment) === RESCUE_TAG);
  const filterRows = filters.filter((f) => str(f.chain) === "forward" && str(f.comment) === RESCUE_TAG);
  const inputFilterRows = filters.filter((f) => str(f.chain) === "input" && str(f.comment) === RESCUE_TAG);
  const natRows = (Array.isArray(raw.nats) ? raw.nats : []).filter((n) => str(n.chain) === "srcnat" && str(n.comment) === RESCUE_TAG);

  const conflictDetails = [];
  for (const a of addresses) {
    if (str(a.comment) === RESCUE_TAG || str(a.address) === RESCUE_ADDRESS_CIDR) continue;
    if (overlapsRescueSubnet(a.address)) {
      conflictDetails.push(`IP address ${str(a.address)} on ${str(a.interface) || "router"} overlaps 172.30.0.0/22`);
    }
  }
  for (const p of pools) {
    if (str(p.name) === RESCUE_POOL_NAME) continue;
    if (overlapsRescueSubnet(p.ranges)) {
      conflictDetails.push(`IP pool ${str(p.name)} (${str(p.ranges)}) overlaps 172.30.0.0/22`);
    }
  }

  const activeInterface = str(dhcpServerRow?.interface || addressRow?.interface).trim() || null;
  const active = Boolean(poolRow && addressRow && dhcpServerRow && dhcpNetworkRow && filterRows.length >= 5);
  const scriptInterface = activeInterface || pppoeInterfaces[0] || "<PPPOE_INTERFACE>";

  return {
    pppoeInterfaces,
    active,
    activeInterface,
    components: {
      pool: Boolean(poolRow),
      address: Boolean(addressRow),
      dhcpServer: Boolean(dhcpServerRow),
      dhcpNetwork: Boolean(dhcpNetworkRow),
      walledGarden: gardenRows.length,
      filterRules: filterRows.length,
      inputDnsRules: inputFilterRows.length,
      natRules: natRows.length
    },
    subnetConflict: conflictDetails.length > 0,
    conflictDetails,
    cliScript: buildRescueCliScript({ interfaceName: scriptInterface, portalHost, serverIp })
  };
}

async function readRouterRescueRaw(svc) {
  return svc._withConnection("rescue dhcp status", async (connection) => {
    const [pppoeServers, pools, addresses, dhcpServers, dhcpNetworks, addressLists, filters, nats] = await Promise.all([
      connection.write("/interface/pppoe-server/server/print"),
      connection.write("/ip/pool/print"),
      connection.write("/ip/address/print"),
      connection.write("/ip/dhcp-server/print"),
      connection.write("/ip/dhcp-server/network/print"),
      connection.write("/ip/firewall/address-list/print"),
      connection.write("/ip/firewall/filter/print"),
      connection.write("/ip/firewall/nat/print").catch(() => [])
    ]);
    return { pppoeServers, pools, addresses, dhcpServers, dhcpNetworks, addressLists, filters, nats };
  });
}

async function resolveSelectedRouter(tenantId, routerId, deps = {}) {
  const routers = await listTenantRouters(tenantId, deps);
  if (!routers.length) {
    return { routers: [], selectedRouter: null };
  }
  const requestedId = routerId != null && String(routerId).trim() !== "" ? Number(routerId) : null;
  const selectedRouter = requestedId
    ? routers.find((r) => Number(r.id) === requestedId)
    : routers[0];
  if (!selectedRouter) {
    throw fail("Selected MikroTik router was not found for this workspace.", 404, "ROUTER_NOT_FOUND");
  }
  return { routers, selectedRouter };
}

async function getRescueDhcpStatus({ tenantId, routerId, portalHost, serverIp } = {}, deps = {}) {
  const { routers, selectedRouter } = await resolveSelectedRouter(tenantId, routerId, deps);
  if (!selectedRouter) {
    return {
      routers: [],
      selectedRouterId: null,
      pppoeInterfaces: [],
      active: false,
      activeInterface: null,
      components: { pool: false, address: false, dhcpServer: false, dhcpNetwork: false, walledGarden: 0, filterRules: 0 },
      subnetConflict: false,
      conflictDetails: [],
      cliScript: buildRescueCliScript({ portalHost, serverIp })
    };
  }
  const getSvc = deps.getMikroTikService || mikrotikService.getMikroTikService;
  const svc = await getSvc(selectedRouter.id);
  const raw = await readRouterRescueRaw(svc);
  const state = inspectRouterState(raw, { portalHost, serverIp });
  return {
    routers,
    selectedRouterId: selectedRouter.id,
    ...state
  };
}

function findPlaceBeforeId(filters, chain = "forward") {
  const chainRules = (Array.isArray(filters) ? filters : []).filter((f) => str(f.chain) === chain);
  const target = chainRules.find((f) => {
    if (str(f.comment) === RESCUE_TAG) return false;
    const act = str(f.action).toLowerCase();
    return act === "fasttrack-connection" || act === "drop" || act === "reject";
  });
  return target && target[".id"] ? str(target[".id"]) : null;
}

async function applyRescueDhcp({ tenantId, routerId, interfaceName, portalHost, serverIp, actor } = {}, deps = {}) {
  const cleanIface = validateInterfaceName(interfaceName);
  const { selectedRouter } = await resolveSelectedRouter(tenantId, routerId, deps);
  if (!selectedRouter) {
    throw fail("No active MikroTik router is configured for this workspace.", 404, "ROUTER_NOT_FOUND");
  }
  const getSvc = deps.getMikroTikService || mikrotikService.getMikroTikService;
  const svc = await getSvc(selectedRouter.id);
  const raw = await readRouterRescueRaw(svc);
  const state = inspectRouterState(raw, { portalHost, serverIp });

  if (state.subnetConflict) {
    throw fail(state.conflictDetails.join("; ") || "172.30.0.0/22 conflicts with an existing IP or pool.", 409, "RESCUE_SUBNET_CONFLICT");
  }

  const desiredGarden = walledGardenEntries({ portalHost, serverIp });

  await svc._withConnection("rescue dhcp apply", async (connection) => {
    const wp = (obj) => svc._writeParams(obj);

    if (!state.components.pool) {
      await connection.write("/ip/pool/add", wp({
        name: RESCUE_POOL_NAME,
        ranges: RESCUE_POOL_RANGES
      }));
    }
    if (!state.components.address) {
      await connection.write("/ip/address/add", wp({
        address: RESCUE_ADDRESS_CIDR,
        interface: cleanIface,
        comment: RESCUE_TAG
      }));
    }
    if (!state.components.dhcpNetwork) {
      await connection.write("/ip/dhcp-server/network/add", wp({
        address: RESCUE_NETWORK_CIDR,
        gateway: RESCUE_GATEWAY,
        "dns-server": RESCUE_GATEWAY,
        comment: RESCUE_TAG
      }));
    } else {
      const netRow = (raw.dhcpNetworks || []).find((n) => str(n.comment) === RESCUE_TAG || str(n.address) === RESCUE_NETWORK_CIDR);
      if (netRow && netRow[".id"] && str(netRow["dns-server"]) !== RESCUE_GATEWAY) {
        await connection.write("/ip/dhcp-server/network/set", wp({
          ".id": str(netRow[".id"]),
          "dns-server": RESCUE_GATEWAY
        }));
      }
    }
    if (!state.components.dhcpServer) {
      await connection.write("/ip/dhcp-server/add", wp({
        name: RESCUE_DHCP_NAME,
        interface: cleanIface,
        "address-pool": RESCUE_POOL_NAME,
        "lease-time": "10m",
        disabled: "no",
        comment: RESCUE_TAG
      }));
    }

    const existingGarden = new Set(
      (raw.addressLists || [])
        .filter((l) => str(l.list) === RESCUE_WALLED_GARDEN)
        .map((l) => str(l.address).trim().toLowerCase())
    );
    for (const entry of desiredGarden) {
      if (!existingGarden.has(entry.toLowerCase())) {
        await connection.write("/ip/firewall/address-list/add", wp({
          list: RESCUE_WALLED_GARDEN,
          address: entry,
          comment: RESCUE_TAG
        }));
      }
    }

    const existingInputFilters = (raw.filters || []).filter((f) => str(f.chain) === "input" && str(f.comment) === RESCUE_TAG);
    const inputPlaceBefore = findPlaceBeforeId(raw.filters, "input");
    for (const proto of ["udp", "tcp"]) {
      if (!existingInputFilters.some((f) => str(f.protocol) === proto && str(f["dst-port"]) === "53" && str(f.action) === "accept")) {
        const params = { chain: "input", "src-address": RESCUE_NETWORK_CIDR, protocol: proto, "dst-port": "53", action: "accept", comment: RESCUE_TAG };
        if (inputPlaceBefore) params["place-before"] = inputPlaceBefore;
        await connection.write("/ip/firewall/filter/add", wp(params));
      }
    }

    const existingFilters = (raw.filters || []).filter((f) => str(f.chain) === "forward" && str(f.comment) === RESCUE_TAG);
    const hasFilter = (pred) => existingFilters.some(pred);
    const placeBefore = findPlaceBeforeId(raw.filters, "forward");

    const rulesToEnsure = [
      {
        match: (f) => str(f.protocol) === "udp" && str(f["dst-port"]) === "53" && str(f.action) === "accept",
        params: { chain: "forward", "src-address": RESCUE_NETWORK_CIDR, protocol: "udp", "dst-port": "53", action: "accept", comment: RESCUE_TAG }
      },
      {
        match: (f) => str(f.protocol) === "tcp" && str(f["dst-port"]) === "53" && str(f.action) === "accept",
        params: { chain: "forward", "src-address": RESCUE_NETWORK_CIDR, protocol: "tcp", "dst-port": "53", action: "accept", comment: RESCUE_TAG }
      },
      {
        match: (f) => str(f["dst-address-list"]) === RESCUE_WALLED_GARDEN && str(f.action) === "accept",
        params: { chain: "forward", "src-address": RESCUE_NETWORK_CIDR, "dst-address-list": RESCUE_WALLED_GARDEN, protocol: "tcp", "dst-port": "80,443", action: "accept", comment: RESCUE_TAG }
      },
      {
        match: (f) => str(f["dst-address"]) === RESCUE_NETWORK_CIDR && str(f.action) === "accept",
        params: { chain: "forward", "dst-address": RESCUE_NETWORK_CIDR, "connection-state": "established,related", action: "accept", comment: RESCUE_TAG }
      },
      {
        match: (f) => str(f["src-address"]) === RESCUE_NETWORK_CIDR && str(f.action) === "drop",
        params: { chain: "forward", "src-address": RESCUE_NETWORK_CIDR, action: "drop", comment: RESCUE_TAG }
      }
    ];

    for (const rule of rulesToEnsure) {
      if (!hasFilter(rule.match)) {
        const params = placeBefore ? { ...rule.params, "place-before": placeBefore } : rule.params;
        await connection.write("/ip/firewall/filter/add", wp(params));
      }
    }

    const existingNats = (raw.nats || []).filter((n) => str(n.chain) === "srcnat" && str(n.comment) === RESCUE_TAG);
    if (!existingNats.some((n) => str(n["dst-address-list"]) === RESCUE_WALLED_GARDEN && str(n.action) === "masquerade")) {
      await connection.write("/ip/firewall/nat/add", wp({
        chain: "srcnat",
        "src-address": RESCUE_NETWORK_CIDR,
        "dst-address-list": RESCUE_WALLED_GARDEN,
        action: "masquerade",
        comment: RESCUE_TAG
      }));
    }
  });

  if (actor) {
    const auditFn = deps.audit || defaultAudit;
    await auditFn(actor, {
      action: "RESCUE_DHCP_ENABLED",
      resourceType: "router_device",
      resourceId: selectedRouter.id,
      after: { routerId: selectedRouter.id, interfaceName: cleanIface, subnet: RESCUE_NETWORK_CIDR }
    }).catch(() => {});
  }

  return getRescueDhcpStatus({ tenantId, routerId: selectedRouter.id, portalHost, serverIp }, deps);
}

async function removeRescueDhcp({ tenantId, routerId, portalHost, serverIp, actor } = {}, deps = {}) {
  const { selectedRouter } = await resolveSelectedRouter(tenantId, routerId, deps);
  if (!selectedRouter) {
    throw fail("No active MikroTik router is configured for this workspace.", 404, "ROUTER_NOT_FOUND");
  }
  const getSvc = deps.getMikroTikService || mikrotikService.getMikroTikService;
  const svc = await getSvc(selectedRouter.id);
  const raw = await readRouterRescueRaw(svc);

  await svc._withConnection("rescue dhcp remove", async (connection) => {
    const removeMatching = async (rows, path, pred) => {
      for (const row of (Array.isArray(rows) ? rows : [])) {
        if (pred(row) && row[".id"]) {
          await connection.write(path, svc._writeParams({ ".id": str(row[".id"]) }));
        }
      }
    };

    await removeMatching(raw.nats, "/ip/firewall/nat/remove", (n) => str(n.comment) === RESCUE_TAG);
    await removeMatching(raw.filters, "/ip/firewall/filter/remove", (f) => str(f.comment) === RESCUE_TAG);
    await removeMatching(raw.addressLists, "/ip/firewall/address-list/remove", (l) => str(l.list) === RESCUE_WALLED_GARDEN && str(l.comment) === RESCUE_TAG);
    await removeMatching(raw.dhcpServers, "/ip/dhcp-server/remove", (d) => str(d.name) === RESCUE_DHCP_NAME || str(d.comment) === RESCUE_TAG);
    await removeMatching(raw.dhcpNetworks, "/ip/dhcp-server/network/remove", (n) => str(n.comment) === RESCUE_TAG);
    await removeMatching(raw.addresses, "/ip/address/remove", (a) => str(a.comment) === RESCUE_TAG);
    await removeMatching(raw.pools, "/ip/pool/remove", (p) => str(p.name) === RESCUE_POOL_NAME);
  });

  if (actor) {
    const auditFn = deps.audit || defaultAudit;
    await auditFn(actor, {
      action: "RESCUE_DHCP_REMOVED",
      resourceType: "router_device",
      resourceId: selectedRouter.id,
      after: { routerId: selectedRouter.id }
    }).catch(() => {});
  }

  return getRescueDhcpStatus({ tenantId, routerId: selectedRouter.id, portalHost, serverIp }, deps);
}

module.exports = {
  RESCUE_TAG,
  RESCUE_POOL_NAME,
  RESCUE_DHCP_NAME,
  RESCUE_WALLED_GARDEN,
  RESCUE_ADDRESS_CIDR,
  RESCUE_NETWORK_CIDR,
  overlapsRescueSubnet,
  buildRescueCliScript,
  listTenantRouters,
  inspectRouterState,
  getRescueDhcpStatus,
  applyRescueDhcp,
  removeRescueDhcp
};
