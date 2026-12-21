const dgram = require("dgram");
const crypto = require("crypto");
const os = require("os");
const net = require("net");
const zlib = require("zlib");

const TDP_PORTS = [20002, 20004];
const TDP_BROADCAST_IP = "255.255.255.255";
const TDP_HEADER_SIZE = 16;

// The device only needs *a* public key to encrypt its reply with, and the key
// is identical for every probe, so generate it once instead of blocking the
// event loop on a fresh 1024-bit keygen for each discovery cycle.
let cachedRsaPublicKey = null;
function getRsaPublicKey() {
  if (!cachedRsaPublicKey) {
    cachedRsaPublicKey = crypto.generateKeyPairSync("rsa", {
      modulusLength: 1024,
      publicKeyEncoding: { type: "pkcs1", format: "pem" },
    }).publicKey;
  }
  return cachedRsaPublicKey;
}

function buildQuery() {
  const publicKey = getRsaPublicKey();

  const payload = Buffer.from(
    JSON.stringify({ params: { rsa_key: publicKey } }),
    "utf8",
  );

  const header = Buffer.alloc(TDP_HEADER_SIZE);
  header.writeUInt8(2, 0); // version
  header.writeUInt8(0, 1); // msg_type
  header.writeUInt16BE(1, 2); // op_code (V2 discovery)
  header.writeUInt16BE(payload.length, 4); // payload len
  header.writeUInt8(17, 6); // flags: BROADCAST(0x10) | REQUEST(0x01)
  header.writeUInt8(0, 7); // padding
  header.writeUInt32BE(crypto.randomBytes(4).readUInt32BE(0), 8); // serial
  header.writeUInt32BE(0x5a6b7c8d, 12); // initial crc, replaced below

  const query = Buffer.concat([header, payload]);
  query.writeUInt32BE(zlib.crc32(query), 12);
  return query;
}

// TDP (Tapo Device Protocol) broadcast discovery — the same UDP probe the
// official app uses to find cameras on the LAN. Returns devices with `ip`,
// `mac`, `device_id`, `device_model`, `device_name`, `device_type`.
//
// Broadcast only works on hosts that share the LAN broadcast domain (host
// networking on a Pi). Inside containers (e.g. Docker Desktop for Mac) the
// broadcast never leaves the bridge, so `discoverDevices` also accepts a
// `subnet` (e.g. "192.168.1.0/24") to unicast-probe every host instead.
//
// Known camera addresses can be passed in `skipIps`: a sleeping battery camera
// stays WiFi-associated in power save, so a unicast discovery datagram
// delivered to its IP wakes it for no benefit.
async function discoverDevices(log, timeoutMs = 4000, subnet = null, skipIps = null) {
  if (subnet) {
    return sweepDiscover(log, subnet, timeoutMs, skipIps);
  }
  return broadcastDiscover(log, timeoutMs);
}

function broadcastDiscover(log, timeoutMs) {
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const devices = new Map();
  const query = buildQuery();

  const finish = () => {
    socket.removeAllListeners("message");
    socket.close();
  };

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      finish();
      resolve([...devices.values()]);
    }, timeoutMs);

    socket.on("error", (err) => {
      log?.("warn", `TDP discovery socket error: ${err.message}`);
      clearTimeout(timer);
      finish();
      resolve([...devices.values()]);
    });

    socket.on("message", (msg, rinfo) => {
      const d = parseResponse(msg, devices, log);
      if (d) devices.set(d.mac, d);
    });

    socket.bind(0, () => {
      socket.setBroadcast(true);
      for (const port of TDP_PORTS) {
        try {
          socket.send(query, 0, query.length, port, TDP_BROADCAST_IP);
        } catch (e) {
          log?.("warn", `TDP send to ${port} failed: ${e.message}`);
        }
      }
    });
  });
}

// Unicast probe of every host in `subnet` on ports 20002/20004. Used where
// broadcast cannot reach the LAN (Docker/macOS).
function sweepDiscover(log, subnet, timeoutMs, skipIps) {
  const ips = expandSubnet(subnet);
  if (!ips.length) {
    log?.("warn", `TDP: invalid subnet "${subnet}", falling back to broadcast`);
    return broadcastDiscover(log, timeoutMs);
  }
  const skip = new Set(skipIps || []);

  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const devices = new Map();
  const query = buildQuery();
  let stopped = false;

  const finish = () => {
    stopped = true;
    socket.removeAllListeners("message");
    socket.close();
  };

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      log?.("debug", `TDP sweep of ${ips.length} host(s) done (${devices.size} found)`);
      finish();
      resolve([...devices.values()]);
    }, timeoutMs);

    socket.on("error", (err) => {
      log?.("warn", `TDP sweep socket error: ${err.message}`);
      clearTimeout(timer);
      finish();
      resolve([...devices.values()]);
    });

    socket.on("message", (msg, rinfo) => {
      const d = parseResponse(msg, devices, log);
      if (d) devices.set(d.mac, d);
    });

    socket.bind(0, () => {
      socket.setBroadcast(true);
      // Send in bounded chunks across event-loop ticks instead of firing all
      // ips × TDP_PORTS datagrams in a single synchronous burst: a /24 is 508
      // sends, which otherwise monopolises the loop and floods the NIC.
      // setImmediate yields between chunks, and `stopped` early-exits once the
      // sweep has settled (timeout or socket error).
      const targets = [];
      for (const ip of ips) {
        if (skip.has(ip)) continue;
        for (const port of TDP_PORTS) targets.push([ip, port]);
      }
      const CHUNK_SIZE = 64;
      let next = 0;
      let sent = 0;
      const sendChunk = () => {
        if (stopped) return;
        const end = Math.min(next + CHUNK_SIZE, targets.length);
        for (; next < end; next++) {
          const [ip, port] = targets[next];
          try {
            socket.send(query, 0, query.length, port, ip);
            sent++;
          } catch (e) {
            log?.("warn", `TDP sweep send to ${ip}:${port} failed: ${e.message}`);
          }
        }
        if (next < targets.length) {
          setImmediate(sendChunk);
        } else {
          log?.("debug", `TDP sweep sent to ${sent} (ip,port) targets`);
        }
      };
      setImmediate(sendChunk);
    });
  });
}

function parseResponse(msg, devices, log) {
  if (msg.length <= TDP_HEADER_SIZE) return null;
  let json;
  try {
    json = JSON.parse(msg.subarray(TDP_HEADER_SIZE).toString("utf8"));
  } catch (_) {
    return null;
  }
  const result = json?.result;
  if (!result || !result.ip) return null;
  const mac = (result.mac || "").toLowerCase();
  if (!mac || devices.has(mac)) return null;
  const device = {
    ip: result.ip,
    mac,
    deviceId: result.device_id || null,
    deviceType: result.device_type || null,
    deviceModel: result.device_model || null,
    deviceName: result.device_name || result.nickname || null,
    encryptType: result.mgt_encrypt_schm?.encrypt_type || null,
    supportsHttps: result.mgt_encrypt_schm?.is_support_https ?? null,
  };
  log?.("debug", `TDP found ${mac} at ${result.ip} (${result.device_model})`);
  return device;
}

// Expands "192.168.1.0/24" to host IPs (excluding .0 and .255).
function expandSubnet(cidr) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(
    String(cidr || "").trim(),
  );
  if (!m) return [];
  const ip = (m.slice(1, 5).map(Number));
  const prefix = parseInt(m[5], 10);
  if (ip.some((o) => o > 255) || prefix < 8 || prefix > 30) return [];
  const shift = 32 - prefix;
  const start =
    ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) & (0xffffffff << shift);
  const count = 1 << shift;
  const out = [];
  for (let i = 1; i < count - 1; i++) {
    const v = (start + i) >>> 0;
    out.push(`${(v >>> 24) & 0xff}.${(v >>> 16) & 0xff}.${(v >>> 8) & 0xff}.${v & 0xff}`);
  }
  return out;
}

// True when `ip` falls inside `cidr` (e.g. "192.168.1.42" in "192.168.1.0/24").
// Used to tell a camera that is asleep on this LAN from one that lives on a
// different network.
function ipInSubnet(ip, cidr) {
  const subnet = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(
    String(cidr || "").trim(),
  );
  const host = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(
    String(ip || "").trim(),
  );
  if (!subnet || !host) return false;
  const octets = (m) => m.slice(1, 5).map(Number);
  const netOctets = octets(subnet);
  const hostOctets = octets(host);
  const prefix = parseInt(subnet[5], 10);
  if (
    netOctets.some((n) => n > 255) ||
    hostOctets.some((n) => n > 255) ||
    prefix > 32
  ) {
    return false;
  }
  const blockList = new net.BlockList();
  blockList.addSubnet(netOctets.join("."), prefix, "ipv4");
  return blockList.check(hostOctets.join("."), "ipv4");
}

// Best-effort LAN subnet detection from the local interfaces. Useful on
// hosts where the backend shares the LAN namespace (host networking on a Pi):
// the host's own address sits on the LAN subnet, so no config is needed.
// Returns "192.168.1.0/24" or null. Cached for the process lifetime: the
// interfaces are stable while the plugin runs, so re-reading them on every
// discovery cycle is pure overhead.
let cachedSubnet;
function detectSubnet() {
  if (cachedSubnet !== undefined) return cachedSubnet;
  cachedSubnet = null;
  try {
    for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
      if (/^(lo|docker\d*|br-|veth|virbr)/.test(name)) continue;
      for (const address of addresses || []) {
        if (address.family !== "IPv4" && address.family !== 4) continue;
        if (address.internal) continue;
        if (!isPrivateIPv4(address.address)) continue;
        const prefix = maskToPrefix(address.netmask);
        if (prefix < 8 || prefix > 30) continue;
        cachedSubnet = `${networkAddress(address.address, address.netmask)}/${prefix}`;
        return cachedSubnet;
      }
    }
  } catch (_) {
    // No interface information available.
  }
  return cachedSubnet;
}

// RFC 1918 private ranges only — a public address is never the LAN.
function isPrivateIPv4(address) {
  const octets = String(address).split(".").map(Number);
  if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o > 255)) {
    return false;
  }
  const in10 = octets[0] === 10;
  const in172 = octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31;
  const in192 = octets[0] === 192 && octets[1] === 168;
  return in10 || in172 || in192;
}

// Number of leading one bits in a dotted-quad netmask.
function maskToPrefix(mask) {
  if (!mask) return 0;
  return String(mask)
    .split(".")
    .reduce((bits, part) => {
      let octet = Number(part) >>> 0;
      let count = 0;
      while (octet) {
        count += octet & 1;
        octet >>>= 1;
      }
      return bits + count;
    }, 0);
}

// The network address of `address` under `mask` (e.g. "192.168.1.42" with a
// /24 mask → "192.168.1.0").
function networkAddress(address, mask) {
  const toInt = (ip) =>
    ip.split(".").reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
  const value = (toInt(address) & toInt(mask)) >>> 0;
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join(".");
}

module.exports = { discoverDevices, detectSubnet, ipInSubnet };
