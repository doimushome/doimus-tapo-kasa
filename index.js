const fs = require("fs");
const os = require("os");
const path = require("path");
const { TapoConnect } = require("./TapoConnect");
const { TapoCameraClient } = require("./TapoCamera");
const { TapoCloudClient } = require("./TapoCloudClient");
const { TapoStreamClient } = require("./TapoStreamClient");
const {
  discoverDevices,
  detectSubnet,
  ipInSubnet,
} = require("./TapoDiscovery");

// Camera configs resolved from the LAN are cached across restarts.
//
// The Tapo cloud API does not report a camera's LAN address (the record has
// model, mac and alias but no ip), so the address can only be learned from a
// sweep. A camera that is asleep, battery-powered or on another VLAN when the
// plugin starts would then be dropped from the hub entirely and vanish from the
// app, even though it is still in the account. Remembering the last address we
// saw keeps it registered.
const CAMERA_CACHE_FILE = path.join(
  process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus"),
  "doimus-tapo-kasa-cameras.json",
);

function loadCameraCache() {
  try {
    return JSON.parse(fs.readFileSync(CAMERA_CACHE_FILE, "utf8")) || {};
  } catch (_) {
    return {};
  }
}

function saveCameraCache(cache) {
  try {
    fs.mkdirSync(path.dirname(CAMERA_CACHE_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(CAMERA_CACHE_FILE, JSON.stringify(cache, null, 2), { mode: 0o600 });
  } catch (_) {
    // Best effort — a lost cache only costs us the offline camera.
  }
}

// Camera addresses the periodic TDP sweep must not probe: a sleeping battery
// camera keeps its WiFi association in power save, so a unicast datagram
// delivered to it wakes it for no benefit.
function knownCameraIps(cfg) {
  const ips = new Set();
  for (const entry of Object.values(loadCameraCache())) {
    if (entry?.ipAddress) ips.add(entry.ipAddress);
  }
  for (const cam of cfg?.cameras || []) {
    if (cam?.ipAddress) ips.add(cam.ipAddress);
  }
  for (const [, camState] of cameraDevices) {
    if (camState?.config?.ipAddress) ips.add(camState.config.ipAddress);
  }
  return ips;
}

// The shape of a camera config, wherever it comes from (the cloud account
// list, the address cache or the app's own config).
function cameraConfig({
  name,
  ipAddress,
  deviceId,
  mac,
  password,
  batteryPowered,
  deviceModel,
}) {
  return {
    name,
    ipAddress,
    deviceId,
    mac,
    username: "admin",
    password,
    batteryPowered: batteryPowered ?? isBatteryCameraModel(deviceModel),
    streamMode: "p2p",
    fromCloud: true,
    deviceModel: deviceModel || "",
  };
}

// Rebuild camera configs from the cached addresses. Used when the cloud device
// list can't be fetched: the account is the authority on which cameras exist,
// so a cloud outage must not be read as "these cameras are gone".
function cachedCameraConfigs(cfg) {
  const password = cfg.hubs?.password;
  if (!password) return [];
  const out = [];
  for (const [mac, entry] of Object.entries(loadCameraCache())) {
    if (!entry?.ipAddress) continue;
    out.push(
      cameraConfig({
        name: entry.name || entry.deviceModel || mac,
        ipAddress: entry.ipAddress,
        deviceId: entry.deviceId,
        mac: entry.mac || mac,
        password,
        batteryPowered: entry.batteryPowered,
        deviceModel: entry.deviceModel,
      }),
    );
  }
  return out;
}

// Every hub device type, described once: what the app registers, how the
// initial state is built and what a poll updates. `stateFor` may be async
// (the contact sensor reads its trigger log when it registers).
const HUB_DEVICE_TYPES = {
  temperature_humidity_sensor: {
    type: "sensor",
    capabilities: ["temperature", "humidity", "battery_low"],
    stateFor: (device) => ({
      state: {
        temperature: device.currentTemp ?? 0,
        humidity: device.currentHumidity ?? 0,
        battery_low: device.atLowBattery ?? false,
      },
    }),
    updatesFor: (device) => ({
      temperature: device.currentTemp,
      humidity: device.currentHumidity,
      battery_low: device.atLowBattery ?? false,
    }),
  },
  temperature_sensor: {
    type: "sensor",
    capabilities: ["temperature", "battery_low"],
    stateFor: (device) => ({
      state: {
        temperature: device.currentTemp ?? 0,
        battery_low: device.atLowBattery ?? false,
      },
    }),
    updatesFor: (device) => ({
      temperature: device.currentTemp,
      battery_low: device.atLowBattery ?? false,
    }),
  },
  humidity_sensor: {
    type: "sensor",
    capabilities: ["humidity", "battery_low"],
    stateFor: (device) => ({
      state: {
        humidity: device.currentHumidity ?? 0,
        battery_low: device.atLowBattery ?? false,
      },
    }),
    updatesFor: (device) => ({
      humidity: device.currentHumidity,
      battery_low: device.atLowBattery ?? false,
    }),
  },
  thermostat: {
    type: "thermostat",
    capabilities: [
      "temperature",
      "target_temp",
      "heating_state",
      "min_target_temp",
      "max_target_temp",
    ],
    metadata: {
      ui: {
        sections: [
          {
            title: "Thermostat",
            rows: [
              {
                type: "stepper",
                key: "target_temp",
                label: "Target temperature",
                min_key: "min_target_temp",
                max_key: "max_target_temp",
                step: 1,
                unit: "celsius",
              },
              {
                type: "value",
                key: "temperature",
                label: "Current temperature",
                unit: "celsius",
              },
              {
                type: "segment",
                key: "heating_state",
                label: "Mode",
                options: [
                  { value: 1, label: "On" },
                  { value: 0, label: "Frost" },
                ],
              },
            ],
          },
        ],
      },
    },
    stateFor: (device) => ({
      state: {
        temperature: device.currentTemp ?? 0,
        target_temp: device.targetTemp ?? 0,
        heating_state: device.frostProtectionOn ? 0 : 1,
        min_target_temp: device.minControlTemp ?? 5,
        max_target_temp: device.maxControlTemp ?? 30,
      },
    }),
    updatesFor: (device) => ({
      temperature: device.currentTemp,
      target_temp: device.targetTemp,
      heating_state: device.frostProtectionOn ? 0 : 1,
    }),
  },
  contact_sensor: {
    type: "sensor",
    capabilities: ["contact", "battery_low"],
    stateFor: async (device) => {
      const contactLogs = await readTriggerLogs(device, device.tapoConnect);
      return {
        state: {
          contact: await resolveContactState(device, contactLogs),
          battery_low: device.atLowBattery ?? false,
        },
        triggerLogId: contactLogs?.length ? Number(contactLogs[0].id) || 0 : 0,
      };
    },
    // The contact sensor pushes its own updates — one per trigger event plus
    // the current state — so it does not fit the plain delta shape.
    update: (device, { did, state, api }) =>
      updateContactSensorState(did, device, state, api),
  },
  leak_sensor: {
    type: "sensor",
    capabilities: ["leak", "battery_low"],
    stateFor: (device) => ({
      state: {
        leak: device.leakDetected ?? false,
        battery_low: device.atLowBattery ?? false,
      },
    }),
    updatesFor: (device) => ({
      leak: device.leakDetected ?? false,
      battery_low: device.atLowBattery ?? false,
    }),
  },
  motion_sensor: {
    type: "sensor",
    capabilities: ["motion", "battery_low"],
    stateFor: (device) => ({
      state: {
        motion: device.motionDetected ?? false,
        battery_low: device.atLowBattery ?? false,
      },
    }),
    updatesFor: (device) => ({
      motion: device.motionDetected ?? false,
      battery_low: device.atLowBattery ?? false,
    }),
  },
};

// The five camera toggles, each derived from the same config flag and the
// camera's reported status. `read` turns the reported value into the state
// the hub publishes. A value the camera never reported is not published at
// all: the hub keeps the last real value instead of a guessed false.
const CAMERA_TOGGLES = [
  {
    flag: "disablePrivacyToggle",
    cap: "privacy_mode",
    key: "eyes",
    label: "Privacy mode",
    read: (value) => !value,
  },
  {
    flag: "disableAlarmToggle",
    cap: "alarm",
    key: "alarm",
    label: "Alarm",
    read: (value) => value ?? false,
  },
  {
    flag: "disableNotificationsToggle",
    cap: "notifications",
    key: "notifications",
    label: "Notifications",
    read: (value) => value ?? false,
  },
  {
    flag: "disableMotionDetectionToggle",
    cap: "motion_detection",
    key: "motionDetection",
    label: "Motion detection",
    read: (value) => value ?? false,
  },
  {
    flag: "disableLEDToggle",
    cap: "led",
    key: "led",
    label: "Status LED",
    read: (value) => value ?? false,
  },
];

// The state a camera's toggles contribute to the hub.
function cameraUpdates(config, status) {
  const updates = {};
  for (const toggle of CAMERA_TOGGLES) {
    if (config[toggle.flag]) continue;
    const value = status?.[toggle.key];
    if (value === undefined || value === null) continue;
    updates[toggle.cap] = toggle.read(value);
  }
  return updates;
}

let log = null;

let hubDevices = new Map();
let cameraDevices = new Map();
let hubPollTimer = null;
let cameraPollTimers = new Map();
let cameraDiscoveryTimer = null;
let savedApi = null;
let actionDisposer = null;
let commandDisposer = null;
// Bumped by stop(). Recursive poll loops capture it when armed and stop
// re-arming once it changes, so an in-flight poll can't resurrect a timer
// that clearTimeout() already dropped (e.g. across setConfig()).
let pollEpoch = 0;
// Hub re-login cooldown: hub IP → timestamp of last re-login attempt (ms).
// Prevents hammering an unreachable/rejecting hub on every poll.
let hubReconnectCooldowns = new Map();
const HUB_RECONNECT_COOLDOWN_MS = 60 * 1000;
// Hubs whose last login/discovery failed, retried by the poll loop.
//
// The hubs accept one KLAP session at a time, so a start that overlaps another
// login (a restart while the previous instance is still connecting) makes one
// of them fail. Discovery used to run once at start with no retry, so that
// single failure left every hub sensor unregistered — and the hub's own boot
// sweep then deleted them from the registry — until the plugin was restarted
// by hand. Every contact sensor went silent this way.
let hubsNeedingDiscovery = new Set();
let hubDiscoveryInFlight = false;
// Live view: deviceId → ffmpeg child process
let liveViewProcesses = new Map();
// Snapshot cooldown: deviceId → last snapshot timestamp (ms)
let snapshotCooldowns = new Map();
// Doorbell auto-reset: deviceId → timeout handle
let doorbellTimers = new Map();

// Trigger logs arrive in the hub's control_child envelope.
function extractTriggerLogs(response) {
  const r = response?.responseData?.result?.responses?.[0]?.result;
  return Array.isArray(r?.logs) ? r.logs : null;
}

// Maps a trigger-log event to a contact state. Returns undefined for events
// that do not express a contact change.
function eventToContactState(event) {
  if (event === "open" || event === "1") return true;
  if (event === "close" || event === "0") return false;
  if (event === "keepOpen") return true; // emitted when the sensor stays open >1min
  return undefined;
}

async function readTriggerLogs(device, tapoConnect) {
  try {
    const response = await tapoConnect.getChildTriggerLogs(device.uniqueId);
    const logs = extractTriggerLogs(response);
    if (!logs?.length) return null;
    return logs;
  } catch (e) {
    log("debug", `Trigger log fetch failed for ${device.name}: ${e.message}`);
    return null;
  }
}

async function resolveContactState(device, logs) {
  // The `open` field in get_child_device_list can lag for battery sensors;
  // the last trigger event is the authoritative current state.
  const current = eventToContactState(logs?.[0]?.event);
  if (current !== undefined) return current;
  return typeof device.contactOpen === "boolean" ? device.contactOpen : false;
}

// Replays newly seen open/close events as individual state updates so every
// transition (even ones that revert between polls) lands in the timeline.
async function updateContactSensorState(did, device, state, api) {
  const battery = device.atLowBattery ?? false;
  const logs = await readTriggerLogs(device, state.tapoConnect);

  if (logs?.length) {
    const lastId = state.triggerLogId || 0;
    let newestId = lastId;
    const fresh = [];
    for (const entry of logs) {
      const id = Number(entry?.id);
      if (Number.isFinite(id) && id > lastId) {
        fresh.push(entry);
        if (id > newestId) newestId = id;
      }
    }
    fresh.sort((a, b) => Number(a.id) - Number(b.id));

    for (const entry of fresh) {
      const next = eventToContactState(entry.event);
      if (next !== undefined) {
        api.updateDeviceState(did, { contact: next, battery_low: battery });
      }
    }
    if (newestId > lastId) state.triggerLogId = newestId;

    // The newest log event always reflects the current state; push it so the
    // value stays accurate even when no new events arrived this poll.
    const current = eventToContactState(logs[0].event);
    if (current !== undefined) {
      api.updateDeviceState(did, { contact: current, battery_low: battery });
      return;
    }
  }

  // No readable trigger logs — fall back to the (possibly lagging) open field.
  api.updateDeviceState(did, {
    contact: await resolveContactState(device, logs),
    battery_low: battery,
  });
}

async function discoverHubDevices(cfg, api, epoch) {
  const hubsConfig = cfg.hubs;
  if (
    !hubsConfig?.email ||
    !hubsConfig?.password ||
    !hubsConfig?.devices?.length
  ) {
    log("debug", "No hub configuration provided, skipping hub discovery");
    return;
  }

  const { email, password, devices, ignoreSensors } = hubsConfig;
  const deviceMap = new Map();
  const seen = new Set();

  // A hub that already has a live session is left alone: logging in again
  // would take the single KLAP session away from the client the poll loop is
  // still reading through, and every sensor behind it would go quiet.
  const connectedIps = new Set();
  for (const [did, state] of hubDevices) {
    const ip = state.tapoConnect?.deviceIp;
    if (ip) {
      connectedIps.add(ip);
      seen.add(did);
    }
  }

  for (const hubIp of devices) {
    // Superseded by a restart: hand every hub back to the retry set, so the
    // new instance's poll loop discovers them instead of inheriting silence.
    if (epoch !== pollEpoch) {
      for (const ip of devices) hubsNeedingDiscovery.add(ip);
      return;
    }
    if (connectedIps.has(hubIp)) {
      continue;
    }
    try {
      log("info", `Connecting to hub at ${hubIp}...`);
      const tapoConnect = new TapoConnect(
        (level, msg) => log(level, msg),
        email,
        password,
        hubIp,
      );
      await tapoConnect.login();

      const page = await fetchChildDeviceMap(
        tapoConnect,
        (level, msg) => log(level, msg),
      );
      for (const [uniqueId, device] of page) {
        deviceMap.set(uniqueId, device);
      }
      hubsNeedingDiscovery.delete(hubIp);
    } catch (e) {
      // Kept for the poll loop: a login that fails here must not be the last
      // word, or every sensor behind that hub stays unregistered for good.
      hubsNeedingDiscovery.add(hubIp);
      log("error", `Failed to connect to hub ${hubIp}: ${e.message}`);
    }
  }

  // A restart may have begun while this run was in flight; its stop() already
  // dropped the devices and bumped the epoch, so registering now would resurrect
  // a dead session's devices under the new instance.
  if (epoch !== pollEpoch) {
    for (const ip of devices) hubsNeedingDiscovery.add(ip);
    return;
  }

  for (const [uniqueId, device] of deviceMap) {
    if (ignoreSensors && device.deviceType === "temperature_humidity_sensor") {
      continue;
    }

    const did = `hub-${uniqueId}`;
    seen.add(did);

    if (!hubDevices.has(did)) {
      const spec = HUB_DEVICE_TYPES[device.deviceType];
      if (!spec) continue;

      const { state, triggerLogId = 0 } = await spec.stateFor(device);

      api.registerDevice({
        id: did,
        name: device.name,
        type: spec.type,
        capabilities: [...spec.capabilities],
        state,
        metadata: spec.metadata,
      });
      log(
        "info",
        `Registered hub ${spec.type}: ${device.name} (${device.model})`,
      );
      hubDevices.set(did, {
        device,
        tapoConnect: device.tapoConnect,
        triggerLogId,
      });
    } else {
      hubDevices.get(did).device = device;
    }
  }

  const staleHubIds = [...hubDevices.keys()].filter((did) => !seen.has(did));
  for (const did of staleHubIds) {
    hubDevices.delete(did);
    log("info", `Removed stale hub device: ${did}`);
  }
}

async function pollHubDevices(cfg, api) {
  const hubsConfig = cfg.hubs;
  if (
    !hubsConfig?.email ||
    !hubsConfig?.password ||
    !hubsConfig?.devices?.length
  ) {
    return true;
  }

  const { ignoreSensors } = hubsConfig;

  const byHub = new Map();
  for (const [did, state] of hubDevices) {
    const list = byHub.get(state.tapoConnect) || [];
    list.push({ did, state });
    byHub.set(state.tapoConnect, list);
  }

  // No devices registered yet — nothing to poll, so don't signal "offline".
  if (!byHub.size) return true;

  // Reported to the poll loop so it can back off while every hub is
  // unreachable, and return to the normal cadence on the next success.
  let reachable = false;

  for (const [tapoConnect, devices] of byHub) {
    try {
      const all = await fetchHubDeviceList(tapoConnect);
      if (!all) continue;
      reachable = true;

      for (const { did, state } of devices) {
        if (
          ignoreSensors &&
          state.device.deviceType === "temperature_humidity_sensor"
        ) {
          continue;
        }

        const updated = all.get(state.device.uniqueId);
        if (!updated) continue;

        state.device = updated;

        const spec = HUB_DEVICE_TYPES[updated.deviceType];
        if (!spec) continue;
        if (spec.update) {
          await spec.update(updated, { did, state, api });
        } else {
          api.updateDeviceState(did, spec.updatesFor(updated));
        }
      }
    } catch (e) {
      log("error", `Poll error for hub: ${e.message}`);
    }
  }

  return reachable;
}

// Fetches the child device list for a hub, re-logging in once if the session
// has gone stale (TP-Link hub sessions expire and return 403 otherwise).
// Returns a Map of uniqueId → device, or null if both attempts failed.
async function fetchHubDeviceList(tapoConnect) {
  const hubIp = tapoConnect.deviceIp || "unknown";

  try {
    return await fetchChildDeviceMap(tapoConnect, null);
  } catch (firstErr) {
    const now = Date.now();
    const lastRetry = hubReconnectCooldowns.get(hubIp) || 0;
    if (now - lastRetry < HUB_RECONNECT_COOLDOWN_MS) {
      log("debug", `Hub ${hubIp} poll failed (${firstErr.message}); re-login on cooldown, skipping`);
      return null;
    }
    hubReconnectCooldowns.set(hubIp, now);
    log("warn", `Hub ${hubIp} poll failed (${firstErr.message}) — re-logging in and retrying`);
    try {
      await tapoConnect.login();
      return await fetchChildDeviceMap(tapoConnect, null);
    } catch (retryErr) {
      log("error", `Hub ${hubIp} re-login + retry failed: ${retryErr.message}`);
      return null;
    }
  }
}

async function fetchChildDeviceMap(tapoConnect, logFn) {
  const all = new Map();
  let index = 0;
  let totalDevices = null;

  do {
    const page = await tapoConnect.getChildDeviceList(index);
    for (const d of TapoConnect.parseDevices(page, tapoConnect, logFn)) {
      all.set(d.uniqueId, d);
    }
    if (totalDevices === null) {
      totalDevices = page.sum;
    }
    index += 10;
  } while (index < (totalDevices ?? 0));

  return all;
}

// ── Snapshot capture + image history ───────────────────────────────────
async function captureAndStoreSnapshot(did, camState, client, api) {
  // A masked lens must not produce pictures at all. The camera can hand back a
  // cached frame from before the mask closed, which would otherwise show up as
  // a stale, corrupted-looking image in the app.
  if (camState?.privacyOn === true) return;
  try {
    const frame = await client.getSnapshot();
    if (!frame || frame.length === 0) return;

    // Still snapshots are not live video: injecting them into the MJPEG relay
    // makes the open live view jump to an older, differently encoded image.
    // Live subscribers only get frames decoded from the actual video stream.

    // Image history + live-view key so the snapshot is retrievable in the app
    api.updateDeviceImage(did, "snapshot_latest", frame, "image/jpeg");
    api.updateDeviceImage(did, "snapshot_live", frame, "image/jpeg");
  } catch (err) {
    log("error", "Snapshot error: " + err.message);
  }
}

// ── Live view relay (p2p_start / p2p_stop) ─────────────────────────────
// Two transports:
//   RTSP  — `rtsp://ip:554/stream1` → ffmpeg → MJPEG (mains cameras)
//   P2P   — proprietary TCP/8800 media protocol → ffmpeg → MJPEG (all
//           cameras, required for battery/doorbell models without RTSP)
function shouldUseP2P(camConfig) {
  if (camConfig.streamMode === "rtsp") return false;
  if (camConfig.streamMode === "p2p") return true;
  if (camConfig.batteryPowered) return true;
  // auto: default to RTSP only when RTSP credentials are configured
  return !camConfig.streamUser || !camConfig.streamPassword;
}

async function startLiveView(did, camState, api) {
  if (liveViewProcesses.has(did)) {
    log("debug", `Live view already active for ${camState.config.name}`);
    return;
  }

  if (shouldUseP2P(camState.config)) {
    await startP2pLiveView(did, camState, api);
  } else {
    await startRtspLiveView(did, camState.config, api);
  }
}

// MPEG-TS byte-alignment: the camera's multipart bodies aren't aligned to
// 188-byte TS packets (each part may start/end mid-packet). ffmpeg's demuxer
// needs aligned packets, so sync on the 0x47 sync byte and emit only complete
// 188-byte packets — same as pytapo's streamer does.
function createTsAligner(emit) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 188 && buffer[0] !== 0x47) {
      const idx = buffer.indexOf(0x47, 1);
      if (idx === -1) {
        buffer = Buffer.alloc(0);
        return;
      }
      buffer = buffer.subarray(idx);
    }
    while (buffer.length >= 188) {
      emit(buffer.subarray(0, 188));
      buffer = buffer.subarray(188);
    }
  };
}

function makeMpegFrameHandler(did, api) {
  let buffer = Buffer.alloc(0);
  const SOI = Buffer.from([0xff, 0xd8]);
  const EOI = Buffer.from([0xff, 0xd9]);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    // Extract complete JPEG frames from the MJPEG pipe stream
    while (true) {
      const soiIdx = buffer.indexOf(SOI);
      if (soiIdx === -1) break;

      const eoiIdx = buffer.indexOf(EOI, soiIdx + 2);
      if (eoiIdx === -1) break;

      const jpeg = buffer.subarray(soiIdx, eoiIdx + 2);
      buffer = buffer.subarray(eoiIdx + 2);

      if (jpeg.length > 0) {
        api.sendMjpegFrame(did, "main", jpeg);
        api.updateDeviceImage(did, "snapshot_latest", jpeg, "image/jpeg");
        // LiveViewSheet requests `snapshot_live` for the full-screen view.
        api.updateDeviceImage(did, "snapshot_live", jpeg, "image/jpeg");
      }
    }
  };
}

// Wires the shared ffmpeg plumbing for both live-view transports: debug logs
// from stderr, MJPEG frame extraction from stdout, and process cleanup.
// `onDown` runs after the map entry is removed so a P2P sibling socket can be
// torn down too — otherwise an ffmpeg that dies on its own orphans the 8800
// connection and keeps the battery camera awake.
function wireFfmpeg(proc, did, name, api, onDown) {
  proc.stderr.on("data", (data) => {
    log("debug", "ffmpeg: " + data.toString());
  });
  proc.stdout.on("data", makeMpegFrameHandler(did, api));

  const cleanup = () => {
    liveViewProcesses.delete(did);
    try {
      if (onDown) onDown();
    } catch (_) {}
  };
  proc.on("error", (err) => {
    log("error", `Live view ffmpeg error for ${name}: ${err.message}`);
    cleanup();
  });
  proc.on("close", (code) => {
    log(
      "info",
      `Live view stopped for ${name}${code !== undefined ? ` (code=${code})` : ""}`,
    );
    cleanup();
  });
}

// Spawns ffmpeg with the given args, wires up stderr/stdout handling, and
// returns the child process. Shared by both RTSP and P2P live-view transports.
//
// The container image carries no ffmpeg (deliberately — see backend/Dockerfile),
// so resolve it the same way doimus-tuya does: a system binary when one is on
// PATH, otherwise the @ffmpeg-installer npm binary. Resolved once and cached.
let _ffmpegBinary = null;
function ffmpegBinary() {
  if (_ffmpegBinary) return _ffmpegBinary;
  try {
    const { spawnSync } = require("child_process");
    const probe = spawnSync("ffmpeg", ["-version"], { timeout: 5000 });
    if (probe.status === 0) return (_ffmpegBinary = "ffmpeg");
  } catch (_) {
    // PATH probe failed — npm-installer next.
  }
  try {
    const installer = require("@ffmpeg-installer/ffmpeg");
    if (installer && installer.path && fs.existsSync(installer.path)) {
      return (_ffmpegBinary = installer.path);
    }
  } catch (_) {
    // not installed
  }
  // Last resort: spawn will report ENOENT loudly.
  return (_ffmpegBinary = "ffmpeg");
}

function spawnFfmpeg(did, name, api, args, stdinMode, onDown) {
  const { spawn } = require("child_process");
  const proc = spawn(ffmpegBinary(), args, { stdio: [stdinMode, "pipe", "pipe"] });
  wireFfmpeg(proc, did, name, api, onDown);
  return proc;
}

async function startRtspLiveView(did, camConfig, api) {
  const rtspUrl = `rtsp://${camConfig.streamUser}:${camConfig.streamPassword}@${camConfig.ipAddress}:554/stream1`;

  log("info", `Starting live view for ${camConfig.name} via ${rtspUrl}`);

  try {
    const proc = spawnFfmpeg(
      did,
      camConfig.name,
      api,
      [
        "-loglevel",
        "error",
        "-i",
        rtspUrl,
        // Camera metadata can carry an EXIF thumbnail with its own JPEG start
        // and end markers. The relay splits frames on those markers, so strip
        // metadata at the source rather than shipping ambiguous frames.
        "-map_metadata",
        "-1",
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "-q:v",
        "10",
        "-r",
        "5", // 5 fps is enough for live view
        "-vf",
        "scale=640:-1", // scale down for bandwidth
        "pipe:1",
      ],
      "ignore",
    );

    liveViewProcesses.set(did, {
      stop: () => {
        try {
          proc.kill("SIGTERM");
        } catch (e) {
          log("debug", `proc.kill error: ${e.message}`);
        }
      },
    });
  } catch (e) {
    log(
      "error",
      `Failed to start live view for ${camConfig.name}: ${e.message}`,
    );
  }
}

// Proprietary TCP/8800 media protocol: digest-auth the camera, pull MPEG-TS,
// feed ffmpeg stdin, relay MJPEG frames to the app.
async function startP2pLiveView(did, camState, api) {
  const camConfig = camState.config;

  log(
    "info",
    `Starting live view for ${camConfig.name} via P2P (${camConfig.ipAddress}:8800)`,
  );

  const client = new TapoStreamClient(
    (level, msg) => log(level, msg),
    {
      ip: camConfig.ipAddress,
      cloudPassword: camConfig.password,
      username: camConfig.username || "admin",
      deviceId: camConfig.deviceId || null,
      quality: camConfig.streamQuality || "HD",
    },
  );

  // Set while stopLiveView tears the whole handle down, so the onDown
  // callback below knows a client.close() already happened and skips its own.
  let stopping = false;
  // Battery cameras need a deep probe: a freshly woken encoder emits
  // null packets for tens of seconds before the first keyframe (measured
  // ~30s+ from deep sleep), and the default window expires on that preamble.
  // analyzeduration/probesize are caps, not costs: a warm camera resolves in
  // milliseconds, a cold one waits instead of failing.
  const isBattery = !!camConfig.batteryPowered;
  const ffmpeg = spawnFfmpeg(
    did,
    camConfig.name,
    api,
    [
      "-loglevel",
      "error",
      "-fflags",
      "nobuffer",
      "-probesize",
      isBattery ? "2097152" : "65536",
      "-analyzeduration",
      isBattery ? "60000000" : "500000",
      "-f",
      "mpegts",
      "-i",
      "pipe:0",
      // Strip camera metadata: an EXIF thumbnail carries its own JPEG markers,
      // which break the relay's frame splitting on the way to the app.
      "-map_metadata",
      "-1",
      "-vcodec",
      "mjpeg",
      "-q:v",
      "10",
      "-r",
      "5",
      "-vf",
      "scale=640:-1",
      "-f",
      "mjpeg",
      "pipe:1",
    ],
    "pipe",
    // ffmpeg dying on its own (empty stdin when the camera sends nothing)
    // must not orphan the 8800 session — a battery camera held open this way
    // never sleeps. Close it unless stopLiveView already tore the whole
    // handle down first (`stopping` is set there before close() runs).
    () => {
      if (!stopping) {
        try {
          client.close();
        } catch (_) {}
      }
    },
  );

  let streamError = null;
  // Real video, not just channel activity: a waking encoder emits null
  // packets (PID 8191) for seconds before the first frames. Counting any
  // packet as "media" disarms the re-wake while ffmpeg is still starving.
  let gotMedia = false;
  let gotParts = false;
  const alignTs = createTsAligner((ts) => {
    gotParts = true;
    if (!gotMedia) {
      for (let o = 0; o + 188 <= ts.length; o += 188) {
        if (ts[o] !== 0x47) continue;
        const pid = ((ts[o + 1] & 0x1f) << 8) | ts[o + 2];
        if (pid !== 0x1fff) {
          gotMedia = true;
          break;
        }
      }
    }
    if (streamError || !ffmpeg.stdin || ffmpeg.stdin.destroyed) return;
    ffmpeg.stdin.write(ts);
  });
  client.on("data", alignTs);
  client.on("error", (err) => {
    streamError = err;
    log("error", `P2P stream error for ${camConfig.name}: ${err.message}`);
  });
  client.on("close", () => {
    log("debug", `P2P stream closed for ${camConfig.name}`);
  });

  // A connected-but-dark P2P session means the camera answered the :8800
  // digest handshake while still half-awake. The preview request itself is
  // what wakes it — proven live against a sleeping C410 (443 down, media <1s
  // after connect) — so the recovery is a second connect, not an HTTPS write:
  // no LED pulse, no visible side effect. Two cases: absolute silence (no
  // parts at all) gets one reconnect; a null-packet preamble (parts but no
  // video yet) just needs patience, since reconnecting restarts the preamble.
  // Bounded: one re-wake, then the session is handed to ffmpeg as before.
  let rewakeTimer = null;
  const maybeRewake = () => {
    if (stopping || gotMedia || rewakeTimer === null || !camConfig.batteryPowered) {
      return;
    }
    rewakeTimer = null;
    if (gotParts) {
      log("debug", `${camConfig.name}: session has parts but no video yet — leaving it open for the encoder to catch up`);
      return;
    }
    (async () => {
      try {
        log("debug", `${camConfig.name}: session silent, re-waking with a fresh P2P connect`);
        client.close();
        await client.connect();
        log("info", `P2P stream re-connected for ${camConfig.name}`);
      } catch (e) {
        log("debug", `${camConfig.name}: P2P re-wake failed (${e.message})`);
      }
    })().catch(() => {});
  };

  liveViewProcesses.set(did, {
    stop: () => {
      stopping = true;
      if (rewakeTimer) {
        clearTimeout(rewakeTimer);
        rewakeTimer = null;
      }
      client.close();
      try {
        ffmpeg.kill("SIGTERM");
      } catch (e) {
        log("debug", `ffmpeg.kill error: ${e.message}`);
      }
    },
  });

  // Battery cameras wake slowly; retry the 8800 connect a few times.
  const maxAttempts = camConfig.batteryPowered ? 4 : 1;
  // How long the connected session may stay dark before the re-wake fires:
  // long enough for a slow encoder to emit past its null-packet preamble,
  // short enough that the viewer is not staring at black.
  const SILENT_STREAM_GRACE_MS = 20000;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await client.connect();
      log("info", `P2P stream connected for ${camConfig.name}`);
      if (stopping) {
        liveViewProcesses.delete(did);
        return;
      }
      if (!gotMedia && camConfig.batteryPowered) {
        rewakeTimer = setTimeout(maybeRewake, SILENT_STREAM_GRACE_MS);
      }
      return;
    } catch (err) {
      log(
        "warn",
        `P2P connect attempt ${attempt}/${maxAttempts} failed for ${camConfig.name}: ${err.message}`,
      );
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
  log(
    "error",
    `Giving up on P2P stream for ${camConfig.name} — is the camera awake?`,
  );
  client.close();
  try {
    ffmpeg.kill("SIGTERM");
  } catch (e) {
    log("debug", `ffmpeg.kill error: ${e.message}`);
  }
  liveViewProcesses.delete(did);
}

function stopLiveView(did) {
  const handle = liveViewProcesses.get(did);
  if (!handle) return;
  log("info", `Stopping live view for ${did}`);
  try {
    handle.stop();
  } catch (_) {}
  liveViewProcesses.delete(did);
}

const CAMERA_STATE_REFRESH_CACHE_MS = 3 * 60 * 1000;

function stateRefreshIsFresh(camState) {
  return Date.now() - (camState._lastStateRefresh || 0) < CAMERA_STATE_REFRESH_CACHE_MS;
}

// Apply a status + battery read to the device: the camera just answered, so it
// is the authority on its own lens state and toggles. Shared by the on-demand
// refresh and the battery camera's wake check.
function applyCameraSnapshot(did, camState, api, status, batteryInfo) {
  const camConfig = camState.config;
  camState.status = status;
  camState._lastAwakeAt = Date.now();

  // The camera just answered, so it is the authority on its own lens state:
  // keep the plugin's copy in step with what the app shows, and deliver a
  // lens-mask change it did not take earlier.
  applyPrivacy(did, camState, api, resolvePrivacyFromStatus(status));
  pushPendingLensMask(camState, did, api);

  const updates = cameraUpdates(camConfig, status);

  if (camState.isBatteryPowered && !camConfig.disableBatteryReporting) {
    if (batteryInfo?.percent != null) {
      updates.battery = batteryInfo.percent;
      camState._batteryPercent = batteryInfo.percent;
    }
    if (batteryInfo?.low != null) updates.battery_low = batteryInfo.low;
  }

  api.updateDeviceState(did, updates);
}

// On-demand status + battery read for cameras that are not periodically polled
// (battery/doorbell models). Never throws: a sleeping camera is a normal state,
// not an error. Mains cameras keep their poll loop, so this is only used for
// battery ones. Only values actually read are surfaced — never a placeholder.
async function refreshCameraState(did, camState, api, { force = false } = {}) {
  if (!force && stateRefreshIsFresh(camState)) return;
  const camConfig = camState.config;
  camState._lastStateRefresh = Date.now();
  try {
    const status = await camState.client.getStatus();
    let batteryInfo = null;
    if (camState.isBatteryPowered && !camConfig.disableBatteryReporting) {
      batteryInfo = await camState.client
        .getBatteryInfo()
        .catch(() => null);
    }
    applyCameraSnapshot(did, camState, api, status, batteryInfo);
  } catch (e) {
    camState._lastStateRefresh = 0;
    log("debug", `On-demand refresh failed for ${camConfig.name}: ${e.message}`);
  }
}

// TCP reachability probe of a camera's control port. Never throws: a camera
// that does not answer — or that has no address yet — is simply unreachable.
function probeReachable(ip, timeoutMs = 2000) {
  if (!ip) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = require("net").createConnection({ host: ip, port: 443 });
    const timer = setTimeout(() => { try { socket.destroy(); } catch (_) {} resolve(false); }, timeoutMs);
    socket.on("connect", () => { clearTimeout(timer); try { socket.destroy(); } catch (_) {} resolve(true); });
    socket.on("error", () => { clearTimeout(timer); resolve(false); });
  });
}

// Wait for a battery camera's control port to answer after it is woken.
//
// A sleeping battery camera's WiFi radio wakes on the first packet, but its
// TCP stack answers only a few seconds later (~7s measured on a C410). A
// single short connect gives up just before the camera is ready, so the packet
// wakes the camera and learns nothing. Polling over a short window turns that
// one wake into a reliable check: presence, battery and detections are read in
// the same wake cycle.
const WAKE_CONNECT_WINDOW_MS = 15 * 1000;
const WAKE_RETRY_INTERVAL_MS = 1000;

async function wakeCamera(ip, windowMs) {
  const parsed = Number(windowMs);
  const deadline = Date.now() + (Number.isFinite(parsed) && parsed >= 0 ? parsed : WAKE_CONNECT_WINDOW_MS);
  for (;;) {
    if (await probeReachable(ip)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, WAKE_RETRY_INTERVAL_MS));
  }
}

// How often an active or recently-woken battery camera is checked.
//
// A battery camera has no event channel, so reachability *is* its motion
// signal: the shorter this interval, the sooner a wake-up is seen — and the
// more traffic the camera sees. A per-camera value
// (cameras[].batteryWakeInterval) wins over the global one, which wins over
// this default.
const DEFAULT_BATTERY_WAKE_INTERVAL_MS = 60 * 1000;

// While a battery camera keeps answering "asleep", the probe interval doubles
// on each miss up to this ceiling. A quiet night therefore settles at a
// handful of probes per hour instead of one a minute, while a camera that
// just woke (or was interacted with) is back on the fast cadence immediately.
// Any packet wakes a sleeping battery camera's WiFi radio, so this is the
// main lever on overnight battery life.
const DEFAULT_BATTERY_SLEEP_INTERVAL_MS = 10 * 60 * 1000;

// At or below this battery percentage, background checks use the sleeping
// interval even when the camera answered recently. 0 disables the saver.
const DEFAULT_BATTERY_SAVER_PERCENT = 20;

// A masked camera is not checked at all — but the plugin has to be able to
// notice that the mask was lifted somewhere else (the Tapo app), so a masked
// camera is re-checked this rarely. Every check wakes a sleeping battery
// camera for ~16s, so even a rare re-check adds up across masked cameras; an
// app command or live view refreshes the mask state immediately.
const MASKED_RECHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
// How long a wake cycle waits for an outstanding lens-mask delivery before
// moving on. The camera confirms or fails on its own; a stalled handshake must
// not freeze the wake loop, and the intent stays queued for the next cycle.
const PENDING_DELIVERY_WAIT_MS = 20 * 1000;

// How long a motion pulse lasts before the plugin clears it again.
const WAKE_MOTION_PULSE_MS = 60 * 1000;

// A wake edge has to be corroborated by the camera's own detection record.
// The lookback starts at the previous check, so a slow probe cadence never
// drops an event; after long quiet stretches it is capped so the playback
// query stays bounded. A small overlap tolerates a clip that lands in the
// camera's index a few seconds late (duplicates are filtered by key).
const WAKE_DETECTION_LOOKBACK_MS = 5 * 60 * 1000;
const WAKE_DETECTION_OVERLAP_MS = 5 * 60 * 1000;
const MAX_WAKE_DETECTION_LOOKBACK_MS = 24 * 60 * 60 * 1000;

// The privacy state of the cameras, kept across plugin restarts.
//
// A battery camera that is asleep cannot be asked whether its lens is
// covered, and a masked camera is not probed, so it is never asked either.
// Without a record of the last known state the plugin would go back to
// probing a camera the user deliberately closed. Keyed by camera id: the
// address cache is keyed by MAC and a hand-added camera has none.
const PRIVACY_STATE_FILE = path.join(
  process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus"),
  "doimus-tapo-kasa-privacy.json",
);

function loadPrivacyState() {
  try {
    return JSON.parse(fs.readFileSync(PRIVACY_STATE_FILE, "utf8")) || {};
  } catch (_) {
    return {};
  }
}

function writePrivacyState(state) {
  fs.mkdirSync(path.dirname(PRIVACY_STATE_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(PRIVACY_STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
}

function savePrivacyState(cameraId, privacyOn) {
  if (!cameraId) return;
  try {
    const state = loadPrivacyState();
    state[cameraId] = { ...(state[cameraId] || {}), privacyOn: !!privacyOn };
    writePrivacyState(state);
  } catch (_) {
    // Best effort — a lost record only means we probe a masked camera again.
  }
}

// The lens-mask change the user asked for while the camera could not take it
// (a sleeping battery camera). Kept in the same record so a plugin restart does
// not lose the intent: the camera stays the authority on its lens, and this is
// the value the plugin delivers the moment the camera answers.
function savePendingLensMask(cameraId, eyesValue) {
  if (!cameraId) return;
  try {
    const state = loadPrivacyState();
    const entry = { ...(state[cameraId] || {}) };
    if (eyesValue === null || eyesValue === undefined) delete entry.pendingEyes;
    else entry.pendingEyes = !!eyesValue;
    if (Object.keys(entry).length === 0) delete state[cameraId];
    else state[cameraId] = entry;
    writePrivacyState(state);
  } catch (_) {
    // Best effort — a lost intent only means the change has to be asked again.
  }
}

// Whether the lens is covered, as far as the camera has told us.
//
//   true  — the camera answered and its lens is covered.
//   false — the camera answered and its lens is open.
//   null  — nobody answered, so the state is unknown and must not be guessed:
//           guessing "covered" would silence an open camera, and guessing
//           "open" would probe a camera the user closed.
function resolvePrivacyFromStatus(status) {
  if (status?.eyes === false) return true;
  if (status?.eyes === true) return false;
  return null;
}

// The wake-probe interval for one camera. `0` on either side means "not set":
// the per-camera field defaults to 0 so a camera inherits the global value
// instead of pinning a cadence of its own.
function batteryWakeIntervalMs(cfg, camConfig) {
  const perCamera = Number(camConfig?.batteryWakeInterval) || 0;
  if (perCamera > 0) return perCamera;
  const global = Number(cfg?.batteryWakeInterval) || 0;
  if (global > 0) return global;
  return DEFAULT_BATTERY_WAKE_INTERVAL_MS;
}

// The ceiling the probe interval backs off to while the camera stays asleep.
// Same inheritance order as the wake interval.
function batterySleepIntervalMs(cfg, camConfig) {
  const perCamera = Number(camConfig?.batterySleepInterval) || 0;
  if (perCamera > 0) return perCamera;
  const global = Number(cfg?.batterySleepInterval) || 0;
  if (global > 0) return global;
  return DEFAULT_BATTERY_SLEEP_INTERVAL_MS;
}

function batterySaverPercent(cfg) {
  const raw = cfg?.batterySaverPercent;
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_BATTERY_SAVER_PERCENT;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_BATTERY_SAVER_PERCENT;
}

// True when the last read battery level is at or below the saver threshold.
// Unknown level never triggers the saver.
function batterySaverActive(camState, cfg) {
  const threshold = batterySaverPercent(cfg);
  if (threshold <= 0) return false;
  const level = camState?._batteryPercent;
  return typeof level === "number" && level <= threshold;
}

// Any sign of life puts a battery camera back on the fast probe cadence.
function resetWakeBackoff(camState) {
  camState._quietChecks = 0;
}

// The one place the plugin's privacy state changes, so the camera, the
// persisted record, the published state and the probe decision cannot drift
// apart. `null` means unknown and changes nothing.
function applyPrivacy(did, camState, api, privacyOn) {
  if (privacyOn === null || privacyOn === undefined) return;
  const was = camState.privacyOn;
  camState.privacyOn = privacyOn;
  if (camState.status) camState.status.eyes = !privacyOn;
  savePrivacyState(did, privacyOn);
  if (was === privacyOn) return;
  api.updateDeviceState(did, { privacy_mode: privacyOn });
  if (privacyOn) {
    // Masked: the camera is not watched any more, so a motion that was
    // pending is no longer meaningful.
    if (camState._wakeMotionTimer) {
      clearTimeout(camState._wakeMotionTimer);
      camState._wakeMotionTimer = null;
    }
    api.updateDeviceState(did, { motion: false });
    camState._lastMaskedCheck = Date.now();
    camState._lastDetectionCheckAt = Date.now();
    log("debug", `${camState.config.name}: lens covered — the wake probe is paused`);
  } else {
    // Unmasked: the first probe afterwards is a baseline, not a wake-up, and
    // only detections recorded from now on count.
    camState._needsBaseline = true;
    resetWakeBackoff(camState);
    camState._lastDetectionCheckAt = Date.now();
    log("debug", `${camState.config.name}: lens open — the wake probe resumes`);
  }
}

// Deliver a lens-mask change the camera did not accept yet — a camera that is
// asleep cannot take it, and the user's intent must not be lost with it. The
// camera stays the authority on its own lens state: the plugin only claims the
// new state once the camera has confirmed it. The intent stays recorded until
// then, so a restart or a stalled handshake cannot drop it.
//
// One attempt is shared by concurrent callers (a command and a wake cycle both
// asking); it resolves true only when the camera accepted the change.
async function pushPendingLensMask(camState, did, api) {
  const wanted = camState._pendingLensMask;
  if (wanted === null || wanted === undefined) {
    return false;
  }
  if (camState._lensMaskAttempt) {
    return camState._lensMaskAttempt;
  }
  const attempt = (async () => {
    try {
      await camState.client.setStatus("eyes", wanted);
      log("info", `${camState.config.name}: the pending lens mask change was applied`);
      // The camera confirmed this value: the intent is fulfilled (a newer one
      // that arrived meanwhile stays queued), and the plugin adopts the state
      // the camera reported — privacy record, probe cadence and motion
      // baseline all follow it.
      if (camState._pendingLensMask === wanted) {
        camState._pendingLensMask = null;
        savePendingLensMask(did, null);
      }
      if (api && did) applyPrivacy(did, camState, api, !wanted);
      return true;
    } catch (e) {
      camState._lensMaskError = e.message;
      // Still unconfirmed: the intent remains recorded for the next attempt.
      if (camState._pendingLensMask === wanted) savePendingLensMask(did, wanted);
      log(
        "debug",
        `Pending lens mask change still not applied for ${camState.config.name}: ${e.message}`,
      );
      return false;
    } finally {
      camState._lensMaskAttempt = null;
    }
  })();
  camState._lensMaskAttempt = attempt;
  return attempt;
}

// Deliver an outstanding lens-mask change without letting a stalled camera
// handshake freeze a wake cycle. The intent survives a timeout and is retried
// on the next check.
async function deliverPendingLensMask(camState, did, api) {
  if (camState._pendingLensMask === null || camState._pendingLensMask === undefined) {
    return false;
  }
  let timer = null;
  try {
    return await Promise.race([
      pushPendingLensMask(camState, did, api),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), PENDING_DELIVERY_WAIT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Identity of one recorded detection, for de-duplicating an overlapping
// lookback window. The camera identifies detections by start time + type.
function detectionKey(event) {
  if (event && typeof event === "object") {
    const start = event.start_time ?? event.startTime ?? event.begin_time;
    if (start != null) {
      const kind = event.alarm_type ?? event.event_type ?? event.events_1 ?? "";
      return `${start}:${kind}`;
    }
    try {
      return JSON.stringify(event);
    } catch (_) {
      return String(event);
    }
  }
  return String(event);
}

// The detection search window for one check.
//
// A reachability edge is not motion on its own: battery cameras keep their
// WiFi association in power save, so a unicast packet delivered to them (our
// own probe, the discovery sweep) can be what woke the camera. The camera's
// detection list is the authority on whether anything was seen.
//
// The window starts at the previous check, not at a fixed five minutes ago:
// with a slow asleep cadence the camera may be quiet for hours, and a
// detection recorded while it was briefly awake must still be reported when
// it is next caught. An overlap tolerates clips indexed a little late;
// already-seen detections are filtered by key.
function detectionWindow(camState) {
  const nowMs = Date.now();
  const floorMs = Math.max(
    camState._lastDetectionCheckAt || nowMs - WAKE_DETECTION_LOOKBACK_MS,
    nowMs - MAX_WAKE_DETECTION_LOOKBACK_MS,
  );
  const sinceMs = Math.max(0, floorMs - WAKE_DETECTION_OVERLAP_MS);
  // Camera clock minus host clock (seconds), cached from the previous check.
  const offsetSec = camState._cameraClockOffsetSec || 0;
  return {
    nowMs,
    startSec: Math.floor(sinceMs / 1000) + offsetSec,
    endSec: Math.floor(nowMs / 1000) + 60 + offsetSec,
  };
}

// Fold a detection list into the seen set and report whether anything new was
// recorded. `events` is null when the detection request itself failed — the
// check marker stays where it was so the next check retries the window.
function processDetections(camState, events, nowMs) {
  if (!Array.isArray(events)) return false;
  camState._lastDetectionCheckAt = nowMs;
  if (events.length === 0) return false;

  const seen = (camState._seenDetections ||= new Map());
  const cutoff = nowMs - MAX_WAKE_DETECTION_LOOKBACK_MS * 2;
  for (const [key, at] of seen) {
    if (at < cutoff) seen.delete(key);
  }
  let fresh = false;
  for (const event of events) {
    const key = detectionKey(event);
    if (seen.has(key)) continue;
    seen.set(key, nowMs);
    fresh = true;
  }
  return fresh;
}

// Put a battery camera back on the fast cadence right now. A user action
// (privacy toggle, a command, unmasking) must not wait out a long sleep
// backoff before the plugin notices the camera answer.
function nudgeBatteryProbe(did, delayMs = 1000) {
  const camState = cameraDevices.get(did);
  if (!camState || !camState.isBatteryPowered) return;
  resetWakeBackoff(camState);
  if (typeof camState._wakeCheck !== "function") return;
  if (cameraPollTimers.has(did)) {
    clearTimeout(cameraPollTimers.get(did));
    cameraPollTimers.delete(did);
  }
  const timer = setTimeout(() => camState._wakeCheck(), delayMs);
  timer.unref();
  cameraPollTimers.set(did, timer);
}

// Read status, battery, clock and (optionally) the detection list from an
// awake camera. The real client does it in one multipleRequest so the camera
// spends as little time awake as possible; the per-method fallback keeps
// stripped-down test clients working.
async function readCameraSnapshot(camState, { detectionWindow: window } = {}) {
  if (typeof camState.client.getWakeSnapshot === "function") {
    const snapshot = await camState.client.getWakeSnapshot(
      window ? { startTime: window.startSec, endTime: window.endSec } : {},
    );
    return {
      status: snapshot?.status || {},
      battery: snapshot?.battery ?? null,
      clockSeconds: snapshot?.clockSeconds ?? null,
      detections: window ? (snapshot?.detections ?? null) : null,
    };
  }
  const status = await camState.client.getStatus();
  const battery =
    camState.isBatteryPowered && !camState.config.disableBatteryReporting
      ? await camState.client.getBatteryInfo().catch(() => null)
      : null;
  let clockSeconds = null;
  let detections = null;
  if (window) {
    try {
      clockSeconds = await camState.client.getClockSeconds();
      detections = await camState.client.searchDetectionList(
        window.startSec,
        window.endSec,
      );
    } catch (_) {
      detections = null;
    }
  }
  return { status, battery, clockSeconds, detections };
}

// One wake-detection cycle for a battery camera.
//
// A battery camera has no event channel. Every packet delivered to its
// sleeping WiFi radio wakes it for ~16s (measured on a C410), so checking it
// every minute keeps it awake ~16 minutes per hour and is what drains the
// battery. Each cycle here therefore waits for the camera to actually answer
// and reads its detection list + state + battery in that same wake, and the
// interval backs off while nothing happens so a quiet night settles at a few
// wakes per hour. A masked camera is not checked at all: the hub suppresses
// its motion push anyway, so only a rare re-check keeps the mask state honest.
//
// Returns the delay before the next cycle.
async function wakeCycle({ did, camState, api, cfg }) {
  const fastInterval = batteryWakeIntervalMs(cfg, camState.config);
  const sleepInterval = Math.max(
    fastInterval,
    batterySleepIntervalMs(cfg, camState.config),
  );
  const wakeWindowMs = camState.config.wakeWindowMs;

  // A masked camera is not touched at all — unless the user asked for the
  // lens to be opened while the camera was asleep. That intent is still
  // outstanding, so the probe pause applies only to a camera with nothing to
  // deliver: the wake that delivers the unmask is the camera's baseline.
  const pendingUnmask = camState.privacyOn === true && camState._pendingLensMask === true;
  if (camState.privacyOn === true && !pendingUnmask) {
    // Masked: do not touch the camera. A slow re-check keeps the state
    // honest, because the mask can be lifted in the Tapo app where the
    // plugin cannot see it.
    const sinceCheck = Date.now() - (camState._lastMaskedCheck || 0);
    if (sinceCheck < MASKED_RECHECK_INTERVAL_MS) {
      return Math.max(1000, MASKED_RECHECK_INTERVAL_MS - sinceCheck);
    }
    camState._lastMaskedCheck = Date.now();
    const maskedIp = camState.config.ipAddress;
    if (!maskedIp) return MASKED_RECHECK_INTERVAL_MS;
    // The re-check is rare and any probe wakes the camera anyway, so wait for
    // it to answer and read the state it is awake for.
    if (!(await wakeCamera(maskedIp, wakeWindowMs))) return MASKED_RECHECK_INTERVAL_MS;
    try {
      const snapshot = await readCameraSnapshot(camState);
      camState._lastStateRefresh = Date.now();
      applyCameraSnapshot(did, camState, api, snapshot.status, snapshot.battery);
    } catch (e) {
      camState._lastStateRefresh = 0;
      log("debug", `${camState.config.name}: masked re-check failed: ${e.message}`);
    }
    return camState.privacyOn === true ? MASKED_RECHECK_INTERVAL_MS : fastInterval;
  }

  const ip = camState.config.ipAddress;
  if (!ip) {
    // No address yet: keep the loop alive, so a later discovery cycle that
    // fills the address in starts detecting motion. Returning without
    // re-arming used to end the detection for good.
    return fastInterval;
  }

  // A live view keeps the camera awake already; do not add a check on top.
  // The normal cadence resumes once playback stops.
  if (liveViewProcesses.has(did)) {
    await deliverPendingLensMask(camState, did, api);
    resetWakeBackoff(camState);
    return batterySaverActive(camState, cfg) ? sleepInterval : fastInterval;
  }

  const reachable = await wakeCamera(ip, wakeWindowMs);
  const prev = camState._lastWakeReachable;
  camState._lastWakeReachable = reachable;
  if (prev !== reachable) {
    // The camera's sleep/wake cycle, as the plugin sees it.
    log(
      "debug",
      `${camState.config.name}: ${reachable ? "awake" : "asleep"}`,
    );
  }

  // The first check after the mask was lifted is a baseline, not a wake-up.
  if (camState._needsBaseline) {
    camState._needsBaseline = false;
    resetWakeBackoff(camState);
    return fastInterval;
  }

  let detected = false;
  if (reachable) {
    // The camera answered: deliver a lens-mask change it did not take earlier
    // and read the state it is awake to report. Everything comes back in one
    // request so the camera is not kept awake for several round trips. Delivery
    // is awaited first so the snapshot reads the lens state the camera just
    // confirmed instead of the one it had while asleep.
    await deliverPendingLensMask(camState, did, api);
    const window = detectionWindow(camState);
    try {
      const snapshot = await readCameraSnapshot(camState, {
        detectionWindow: window,
      });
      camState._lastStateRefresh = Date.now();
      if (typeof snapshot.clockSeconds === "number") {
        camState._cameraClockOffsetSec =
          snapshot.clockSeconds - Math.floor(window.nowMs / 1000);
      }
      applyCameraSnapshot(did, camState, api, snapshot.status, snapshot.battery);
      detected = processDetections(camState, snapshot.detections, window.nowMs);
    } catch (e) {
      camState._lastStateRefresh = 0;
      log("debug", `${camState.config.name}: wake check failed: ${e.message}`);
    }
    if (detected && camState.privacyOn !== true && !pendingUnmask) {
      if (camState._wakeMotionTimer) clearTimeout(camState._wakeMotionTimer);
      api.updateDeviceState(did, { motion: true });
      camState._wakeMotionTimer = setTimeout(() => {
        if (cameraDevices.has(did)) api.updateDeviceState(did, { motion: false });
        camState._wakeMotionTimer = null;
      }, WAKE_MOTION_PULSE_MS);
    }
  } else {
    // Went to sleep: clear pending reset and mark idle.
    if (camState._wakeMotionTimer) {
      clearTimeout(camState._wakeMotionTimer);
      camState._wakeMotionTimer = null;
    }
    api.updateDeviceState(did, { motion: false });
  }

  let delay;
  if (detected) {
    resetWakeBackoff(camState);
    delay = fastInterval;
  } else {
    camState._quietChecks = (camState._quietChecks || 0) + 1;
    const step = Math.min(camState._quietChecks, 20);
    delay = Math.min(sleepInterval, fastInterval * Math.pow(2, step));
  }
  if (batterySaverActive(camState, cfg)) delay = sleepInterval;
  return delay;
}

// ── Camera discovery ──────────────────────────────────────────────────
// The camera's MAC identifies it; a manually configured camera has no MAC,
// so its LAN address identifies it instead.
function makeCameraId(camConfig) {
  return `camera-${camConfig.mac || camConfig.ipAddress || camConfig.name}`;
}

// Doorbell/battery model prefixes: no RTSP/ONVIF, must stream over the
// proprietary TCP/8800 media protocol.
const BATTERY_CAMERA_MODEL = /^(c420|c425|c402|c403|c410|c700|c710|c720|d230|d235|d210|d130)/i;

function isBatteryCameraModel(model) {
  return BATTERY_CAMERA_MODEL.test(model || "");
}

function isDoorbellModel(model) {
  return /^(d230|d235|d210|d130)/i.test(model || "");
}

// How long the hub holds a battery camera's motion push back.
//
// A battery camera's motion signal is its WiFi wake-up, not a real event: the
// camera answers a ping, the plugin calls that motion, and one movement can
// raise several motion edges in a row. The window is declared to the hub, which
// debounces the push only — the motion itself is still detected, still reported
// to the app and still in its activity history.
const DEFAULT_BATTERY_MOTION_COOLDOWN_MS = 5 * 60 * 1000;

function batteryMotionCooldownMs(cfg) {
  const configured = cfg.notifications?.batteryMotionCooldownMs;
  const ms = configured == null ? DEFAULT_BATTERY_MOTION_COOLDOWN_MS : Number(configured);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

// localOnly policy: an account camera the LAN sweep missed this cycle is kept
// only when its last known address is on the local subnet — asleep or slow to
// answer here, not somewhere else. With no detectable subnet we cannot tell, so
// we keep it rather than dropping a camera that is probably just asleep.
function isLocalAddress(ip, subnet) {
  if (!subnet) return true;
  if (!ip) return false;
  return ipInSubnet(ip, subnet);
}

// Best-effort probe of a camera's control API. Never throws: a camera that
// does not answer is reported as unreachable so the caller can still register
// it (and therefore keep it listed) instead of failing out of discovery.
async function probeCamera(client, camConfig, model) {
  let battery = null;
  try {
    await client.getStok();
    const status = await client.getStatus();
    const deviceType = await client.getDeviceType();
    const wantsBattery =
      (camConfig.batteryPowered || false) && !camConfig.disableBatteryReporting;
    if (wantsBattery) {
      battery = await client.getBatteryInfo().catch(() => null);
    }
    return {
      reachable: true,
      status: status || {},
      isDoorbell: deviceType === "doorbell" || isDoorbellModel(model),
      battery,
    };
  } catch (e) {
    log(
      "warn",
      `Camera '${camConfig.name}' is not reachable right now (${e.message}); registering it offline`,
    );
    return {
      reachable: false,
      status: {},
      isDoorbell: isDoorbellModel(model),
      battery,
    };
  }
}

// Cloud device list → camera configs, resolving LAN IPs via TDP discovery
// (matched by MAC, same as the official app). Returns
//   { configs: Map key → config, deviceIds: Set, ok }
// `deviceIds` lists every camera in the account so asleep/battery cameras
// that aren't on the LAN right now can be retained by the caller. `ok` is
// false when the account list could not be read at all (no credentials, login
// failure, API error) — the caller must not treat that as "no cameras".
async function discoverCamerasFromCloud(cfg) {
  const hubsConfig = cfg.hubs;
  if (!hubsConfig?.email || !hubsConfig?.password) {
    log("debug", "No cloud credentials, skipping camera cloud discovery");
    return { configs: new Map(), deviceIds: new Set(), ok: false };
  }

  const cloud = new TapoCloudClient(
    (level, msg) => log(level, msg),
    hubsConfig.email,
    hubsConfig.password,
  );

  let list;
  try {
    list = await cloud.getDeviceList();
  } catch (e) {
    log("error", `Camera cloud discovery failed: ${e.message}`);
    return { configs: new Map(), deviceIds: new Set(), ok: false };
  }

  const cloudCameras = list.filter((d) => {
    const type = String(d.deviceType || "").toUpperCase();
    return (
      type.includes("TAPOCAMERA") ||
      type.includes("IPCAMERA") ||
      isDoorbellModel(d.deviceModel)
    );
  });
  const deviceIds = new Set(
    cloudCameras.map((d) => d.deviceId).filter(Boolean),
  );
  if (!cloudCameras.length) {
    // A non-empty account list that matches no camera is the silent version of
    // "no cameras listed", so say which types were seen: the filter keys off the
    // vendor's deviceType vocabulary and that is what would have to change.
    if (list.length) {
      const types = [
        ...new Set(list.map((d) => String(d.deviceType || "?")).sort()),
      ];
      log(
        "warn",
        `Cloud lists ${list.length} device(s) but none look like a camera; deviceTypes seen: ${types.join(", ")}`,
      );
    }
    return { configs: new Map(), deviceIds, ok: true };
  }

  log("debug", `Cloud lists ${cloudCameras.length} camera device(s), probing LAN…`);
  // Determine the LAN subnet: explicit config wins; otherwise auto-detect
  // from the route table (works on the Pi with host networking). Broadcast
  // is used when no subnet can be determined.
  const subnet =
    cfg.cloud?.subnet ||
    detectSubnet() ||
    null;
  // Known cameras are left out of the TDP sweep (see knownCameraIps).
  const cache = loadCameraCache();
  const skipIps = knownCameraIps(cfg);
  const tdpDevices = await discoverDevices(
    (level, msg) => log(level, msg),
    cfg.cloud?.discoveryTimeout || 4000,
    subnet,
    skipIps,
  );
  const byMac = new Map(
    tdpDevices.map((d) => [d.mac.replace(/[:-]/g, "").toLowerCase(), d]),
  );

  // When localOnly is on (the default), the account only names the cameras that
  // are actually here. A camera the LAN sweep missed this cycle is still kept
  // when its last known address sits on the local subnet — asleep or slow to
  // answer, not gone. One last seen on another subnet, or never seen at all,
  // belongs somewhere else (a second home, another VLAN) and is left out rather
  // than listed as an unreachable device. With no detectable subnet we keep it.
  const localOnly = cfg.cloud?.localOnly !== false;

  const configs = new Map();
  let fromCache = 0;
  let offline = 0;
  let offLan = 0;
  for (const dev of cloudCameras) {
    const mac = (dev.deviceMac || dev.mac || "")
      .replace(/[:-]/g, "")
      .toLowerCase();
    const tdp = mac ? byMac.get(mac) : null;
    const cached = mac ? cache[mac] : null;
    if (!tdp && localOnly && !isLocalAddress(cached?.ipAddress, subnet)) {
      offLan++;
      log(
        "debug",
        `Skipping ${dev.deviceName} (mac ${mac || "?"}): in the account but not on this LAN`,
      );
      continue;
    }
    if (!tdp) {
      if (cached) {
        // Still in the account, just not answering the sweep right now. Keep it
        // registered with the address we saw last, instead of dropping it — a
        // dropped camera disappears from the app until the next restart happens
        // to catch it awake.
        fromCache++;
        log(
          "debug",
          `No LAN device found for ${dev.deviceName} (mac ${mac}); using last known address ${cached.ipAddress}`,
        );
      } else {
        // In the account but we have no address for it yet. Register it anyway
        // (offline, without an address) — dropping it here is exactly what made
        // cameras vanish from the app when a sweep missed them. The next sweep
        // fills the address in.
        offline++;
        log(
          "debug",
          `No LAN device found for ${dev.deviceName} (mac ${mac || "?"}); camera asleep or on another VLAN, registering offline`,
        );
      }
    }

    const model = dev.deviceModel || tdp?.deviceModel || cached?.deviceModel || "";
    const config = cameraConfig({
      name: dev.deviceName || dev.alias || tdp?.deviceName || cached?.name || model,
      ipAddress: tdp?.ip || cached?.ipAddress || null,
      deviceId: dev.deviceId || tdp?.deviceId || cached?.deviceId,
      mac,
      password: hubsConfig.password,
      batteryPowered: isBatteryCameraModel(model),
      deviceModel: model,
    });
    configs.set(config.deviceId || config.mac, config);
    if (mac && config.ipAddress) {
      cache[mac] = {
        mac,
        ipAddress: config.ipAddress,
        deviceId: config.deviceId,
        name: config.name,
        deviceModel: model,
        batteryPowered: config.batteryPowered,
      };
    }
  }
  saveCameraCache(cache);
  log(
    "info",
    `Cloud discovery resolved ${configs.size} camera(s) — ${configs.size - fromCache - offline} on the LAN, ${fromCache} from the last known address, ${offline} offline` +
      (offLan ? `, ${offLan} not on this LAN (skipped)` : ""),
  );
  return { configs, deviceIds, ok: true };
}

async function discoverCameras(cfg, api) {
  const cameras = cfg.cameras || [];
  const localOnly = cfg.cloud?.localOnly !== false;
  const subnet = cfg.cloud?.subnet || detectSubnet() || null;
  const motionCooldownMs = batteryMotionCooldownMs(cfg);

  const seen = new Set();

  // Merge manually configured cameras with cloud-discovered ones. Manual
  // configs win when they match a cloud device by MAC or name. Registered
  // cloud cameras that are still in the account but asleep/off-LAN right now
  // are retained with their last known config instead of being dropped —
  // unless localOnly is on and their last address is on another subnet.
  const {
    configs: cloudConfigs,
    deviceIds: cloudDeviceIds,
    ok: cloudOk,
  } =
    cfg.cloud?.discoverCameras === false
      ? { configs: new Map(), deviceIds: new Set(), ok: true }
      : await discoverCamerasFromCloud(cfg);

  const merged = new Map();
  for (const [, cc] of cloudConfigs) {
    merged.set(cc.mac, cc);
  }
  if (!cloudOk) {
    // The account list could not be read. That is not evidence that the
    // account's cameras are gone, so fall back to the addresses we remembered
    // and keep them registered instead of pruning them out of the hub.
    for (const cached of cachedCameraConfigs(cfg)) {
      if (merged.has(cached.mac)) continue;
      if (localOnly && !isLocalAddress(cached.ipAddress, subnet)) continue;
      merged.set(cached.mac, cached);
    }
  }
  for (const [did, state] of cameraDevices) {
    const cfgEntry = state.config;
    if (
      cfgEntry?.fromCloud &&
      cfgEntry.deviceId &&
      cloudDeviceIds.has(cfgEntry.deviceId) &&
      !merged.has(cfgEntry.mac) &&
      (!localOnly || isLocalAddress(cfgEntry.ipAddress, subnet))
    ) {
      merged.set(cfgEntry.mac, cfgEntry);
    }
  }
  for (const manual of cameras) {
    if (!manual?.name && !manual?.ipAddress) continue;
    const key = manual.mac || (manual.ipAddress && manual.name);
    merged.set(key || `manual-${manual.name}`, manual);
  }

  for (const camConfig of merged.values()) {
    // Skip empty camera rows (left behind by the app config editor)
    if (!camConfig?.name && !camConfig?.ipAddress) {
      continue;
    }

    const did = makeCameraId(camConfig);
    seen.add(did);

    // Credentials are required to talk to a camera at all, a LAN address is
    // not: a camera known from the account (or from the address cache) stays
    // registered even while it is unreachable, and a later sweep fills the
    // address in. Only hand-configured cameras must carry an address.
    if (
      (!camConfig?.ipAddress && !camConfig?.fromCloud) ||
      !camConfig?.password ||
      !camConfig?.username
    ) {
      log(
        "warn",
        `Skipping camera '${camConfig?.name || "unnamed"}': ipAddress, username and password are required to connect`,
      );
      continue;
    }

    if (!cameraDevices.has(did)) {
      const client = new TapoCameraClient(
        (level, msg) => log(level, msg),
        camConfig,
      );

      try {
        const model = camConfig.deviceModel || "";
        // Reachability is not a precondition for being listed: a camera that is
        // asleep, slow to wake or briefly unreachable is still registered (with
        // default state) and corrected by the poll once it answers.
        const probe = await probeCamera(client, camConfig, model);
        const status = probe.status;
        const isDoorbell = probe.isDoorbell;
        const isBatteryPowered = camConfig.batteryPowered || false;

        const capabilities = [];
        for (const toggle of CAMERA_TOGGLES) {
          if (camConfig[toggle.flag]) continue;
          capabilities.push(toggle.cap);
        }
        // An offline camera has no status to report: publish no toggle values
        // instead of defaults, so the hub keeps the last values it read.
        const state = cameraUpdates(camConfig, status);

        capabilities.push("motion");
        state.motion = false;

        // Live view via RTSP → MJPEG relay
        capabilities.push("p2p_start");
        capabilities.push("p2p_stop");

        // Camera present (drives camera UI in the app)
        capabilities.push("video");

        // Doorbell support
        if (isDoorbell) {
          capabilities.push("doorbell");
          state.doorbell = false;
        }

        // Battery support for battery-powered cameras. The capabilities are
        // always declared so the values can be updated later, but only a value
        // we actually read is surfaced — never a placeholder 100%.
        if (isBatteryPowered && !camConfig.disableBatteryReporting) {
          capabilities.push("battery");
          capabilities.push("battery_low");
          if (probe.battery?.percent != null) state.battery = probe.battery.percent;
          if (probe.battery?.low != null) state.battery_low = probe.battery.low;
        }

        const finalType = isDoorbell ? "doorbell" : "camera";

        const uiRows = [];
        for (const toggle of CAMERA_TOGGLES) {
          if (camConfig[toggle.flag]) continue;
          uiRows.push({ type: "toggle", key: toggle.cap, label: toggle.label });
        }
        // No "Live view" button: live view is viewer-initiated from the app's
        // native camera view (which also drives teardown via the hub). A
        // plugin-declared button would start a relay with no matching stop.

        // A battery camera's motion is a wake-up, so the hub debounces the push
        // for it. Mains-powered cameras report real events and are left alone.
        const notificationCooldown =
          isBatteryPowered && motionCooldownMs > 0 ? { motion: motionCooldownMs } : null;

        api.registerDevice({
          id: did,
          name: camConfig.name,
          type: finalType,
          capabilities,
          state,
          metadata: {
            ui: {
              sections: [{ title: "Camera", rows: uiRows }],
            },
            ...(notificationCooldown
              ? { notification_cooldown: notificationCooldown }
              : {}),
          },
        });
        log(
          "info",
          `Registered ${finalType}: ${camConfig.name} (${camConfig.ipAddress || "no LAN address yet"})${probe.reachable ? "" : " — offline"}`,
        );
        // Whether the lens is covered, as far as we know it: from the
        // camera when it answered, otherwise from the last record we kept.
        // `null` means unknown — nobody answered, so nothing is guessed.
        // A lens-mask change asked for while the camera was asleep is kept
        // too, so a plugin restart still delivers it when the camera answers.
        const savedPrivacy = loadPrivacyState()[did] || {};
        let pendingLensMask = savedPrivacy.pendingEyes ?? null;
        if (pendingLensMask !== null && probe.reachable) {
          const resolved = resolvePrivacyFromStatus(status);
          if (resolved !== null && resolved === !pendingLensMask) pendingLensMask = null;
        }

        cameraDevices.set(did, {
          config: camConfig,
          client,
          status,
          isDoorbell,
          isBatteryPowered,
          privacyOn: probe.reachable
            ? resolvePrivacyFromStatus(status)
            : (savedPrivacy.privacyOn ?? null),
          _pendingLensMask: pendingLensMask,
          _lastDetectionCheckAt: Date.now(),
          _batteryPercent: typeof state.battery === "number" ? state.battery : undefined,
          _quietChecks: 0,
        });
        if (pendingLensMask === null && savedPrivacy.pendingEyes != null) {
          savePendingLensMask(did, null);
        }
        // The camera answered, so its own answer is the truth: keep it for
        // the next start, when it may be asleep and cannot be asked.
        if (probe.reachable) {
          const privacy = resolvePrivacyFromStatus(status);
          if (privacy !== null) savePrivacyState(did, privacy);
        }
        if (cameraDevices.get(did).privacyOn === true) {
          log(
            "debug",
            `${camConfig.name}: lens covered — the wake probe is paused for this camera`,
          );
        }

        // ── ONVIF event detection (motion + doorbell) ─────────────────
        // Only open an ONVIF subscription when it is actually used: motion
        // triggers event-driven snapshots (snapshotOnMotion, default on) or
        // the doorbell needs its pressed event. Cameras that snapshot on the
        // periodic poll only (snapshotOnMotion: false, not a doorbell) skip
        // the extra ONVIF session entirely. A camera registered offline gets
        // its subscription on the first poll that reaches it, so events still
        // work once it wakes up.
        //
        // Battery/doorbell models have no ONVIF endpoint (see the model table
        // above), so an attempt would only fail — and wake the camera — on
        // every cycle. Skip it for them; their state is read on demand.
        const needsOnvifEvents =
          !camConfig.batteryPowered &&
          (camConfig.snapshotOnMotion !== false || isDoorbell);
        let onvifReady = false;
        const setupOnvifEvents = async () => {
          if (onvifReady || !needsOnvifEvents) return;
          try {
            const eventEmitter = await client.getEventEmitter();
            eventEmitter.on("motion", (motionDetected) => {
              api.updateDeviceState(did, { motion: motionDetected });
              // Event-driven snapshot capture: trigger on motion start
              if (motionDetected && camConfig.snapshotOnMotion) {
                const now = Date.now();
                const cooldownMs = camConfig.snapshotCooldown || 5000;
                const last = snapshotCooldowns.get(did) || 0;
                if (now - last >= cooldownMs) {
                  snapshotCooldowns.set(did, now);
                  captureAndStoreSnapshot(did, camState, client, api);
                }
              }
            });
            if (isDoorbell) {
              eventEmitter.on("doorbell", (pressed) => {
                if (pressed) {
                  if (doorbellTimers.has(did)) {
                    clearTimeout(doorbellTimers.get(did));
                  }
                  api.updateDeviceState(did, { doorbell: true });
                  doorbellTimers.set(
                    did,
                    setTimeout(() => {
                      api.updateDeviceState(did, { doorbell: false });
                      doorbellTimers.delete(did);
                    }, 5000),
                  );
                }
              });
            }
            onvifReady = true;
          } catch (e) {
            log(
              "debug",
              `ONVIF event detection unavailable for ${camConfig.name}: ${e.message}`,
            );
          }
        };
        await setupOnvifEvents();

        // ── Periodic status + snapshot poll ────────────────────────
        // Recursive setTimeout with an in-flight guard: a slow / sleeping
        // camera can't stack overlapping polls, and an unreachable one backs
        // off to 3x the interval until a poll succeeds again. Battery/doorbell
        // models are not polled at all — every control request wakes them — so
        // they are refreshed on demand instead (see refreshCameraState).
        const pullInterval = camConfig.pullInterval || 60000;
        const offlineInterval = pullInterval * 3;
        const epoch = pollEpoch;
        let polling = false;
        const poll = async () => {
          if (polling || epoch !== pollEpoch || !cameraDevices.has(did)) return;
          polling = true;
          let online = true;
          try {
            const newStatus = await client.getStatus();
            cameraDevices.get(did).status = newStatus;

            const updates = cameraUpdates(camConfig, newStatus);

            // Battery update for battery-powered cameras
            if (isBatteryPowered && !camConfig.disableBatteryReporting) {
              const batteryInfo = await client.getBatteryInfo();
              if (batteryInfo && batteryInfo.percent !== undefined) {
                updates.battery = batteryInfo.percent;
                updates.battery_low = batteryInfo.low ?? false;
              }
            }

            api.updateDeviceState(did, updates);

            // A camera registered offline picks up its ONVIF subscription on
            // the first poll that reaches it, so motion and doorbell events
            // still work once it wakes up.
            await setupOnvifEvents();
          } catch (e) {
            online = false;
            log("debug", `Poll error for camera ${did}: ${e.message}`);
          }

          // Periodic snapshot capture only when explicitly opted out of
          // motion-triggered snapshots (default `snapshotOnMotion: true`,
          // which battery cameras rely on to save power).
          if (camConfig.snapshotOnMotion === false) {
            await captureAndStoreSnapshot(did, camState, client, api);
          }

          polling = false;
          if (epoch === pollEpoch && cameraDevices.has(did)) {
            const next = setTimeout(
              poll,
              online ? pullInterval : offlineInterval,
            );
            next.unref();
            cameraPollTimers.set(did, next);
          }
        };
        if (isBatteryPowered) {
        // Battery cameras have no ONVIF endpoint and must not be polled (every
        // control request wakes them). A battery camera is asleep (IP down) until
        // PIR motion wakes it, so reachability itself IS the motion signal:
        // when the TCP probe succeeds we treat it as motion. No encrypted API
        // calls are made, so this is cheap for the battery — and a camera whose
        // lens is covered is not probed at all.
        const wakeCheck = async () => {
          if (epoch !== pollEpoch || !cameraDevices.has(did)) return;
          const camState = cameraDevices.get(did);
          const delay = await wakeCycle({ did, camState, api, cfg });
          if (epoch === pollEpoch && cameraDevices.has(did)) {
            const next = setTimeout(wakeCheck, delay);
            next.unref();
            cameraPollTimers.set(did, next);
          }
        };
        // Establish the baseline: a camera that is already awake at startup
        // has not just woken up, so it must not raise a motion event.
        const camState = cameraDevices.get(did);
        camState._wakeCheck = wakeCheck;
        camState._lastWakeReachable = await probeReachable(camState.config.ipAddress);
        const wakeInterval = batteryWakeIntervalMs(cfg, camState.config);
        const timer = setTimeout(wakeCheck, wakeInterval);
        timer.unref();
        cameraPollTimers.set(did, timer);
        log("debug", `${camConfig.name} is battery-powered: wake-on-event detection enabled (probe every ${wakeInterval} ms)`);
        } else {
          const timer = setTimeout(poll, pullInterval);
          timer.unref();
          cameraPollTimers.set(did, timer);
        }
      } catch (e) {
        log(
          "error",
          `Failed to register camera ${camConfig.name}: ${e.message}`,
        );
      }
    } else {
      const camState = cameraDevices.get(did);
      camState.config = camConfig;
      // The client captured the config object when it was created; hand it the
      // refreshed one so a camera registered before its address was known picks
      // the address up on the next discovery cycle.
      camState.client.config = camConfig;
    }
  }

  const staleCameraIds = [...cameraDevices.keys()].filter((did) => !seen.has(did));
  for (const did of staleCameraIds) {
      if (cameraPollTimers.has(did)) {
        clearTimeout(cameraPollTimers.get(did));
        cameraPollTimers.delete(did);
      }
      stopLiveView(did);
      if (doorbellTimers.has(did)) {
        clearTimeout(doorbellTimers.get(did));
        doorbellTimers.delete(did);
      }
      const wakeState = cameraDevices.get(did);
      if (wakeState?._wakeMotionTimer) clearTimeout(wakeState._wakeMotionTimer);
      snapshotCooldowns.delete(did);
      cameraDevices.delete(did);
      log("info", `Removed stale camera: ${did}`);
  }
}

// Renders the plugin's own LAN discovery as app pick-list candidates
// (`discover` in the schema). Returns { candidates: [{ ip, name }] }.
async function discoverHubs(cfg) {
  const subnet = cfg.cloud?.subnet || detectSubnet() || null;
  const found = await discoverDevices(
    (level, msg) => log(level, msg),
    cfg.cloud?.discoveryTimeout || 4000,
    subnet,
    knownCameraIps(cfg),
  );
  return found.map((d) => ({
    ip: d.ip,
    name: d.deviceName || d.deviceModel || d.mac || d.ip,
  }));
}

// Connection test surfaced by the app's "Test connection" button
// (`doimus.test_action`). Verifies the account credentials and, when a hub IP
// is configured, that the hub answers on the LAN.
async function testConfig(cfg) {
  const email = cfg.hubs?.email;
  const password = cfg.hubs?.password;
  if (!email || !password) {
    return { ok: false, message: "Set the account email and password first." };
  }

  let cloudList;
  try {
    const cloud = new TapoCloudClient((level, msg) => log(level, msg), email, password);
    cloudList = await cloud.getDeviceList();
  } catch (e) {
    return { ok: false, message: `Account login failed: ${e.message}` };
  }

  let message = `Account OK — ${cloudList.length} device(s) in the account.`;
  const hubIp = cfg.hubs?.devices?.[0];
  if (hubIp) {
    try {
      const hub = new TapoConnect((level, msg) => log(level, msg), email, password, hubIp);
      await hub.login();
      message += ` Hub ${hubIp} reachable.`;
    } catch (e) {
      return { ok: false, message: `${message} But hub ${hubIp} did not answer: ${e.message}` };
    }
  }
  return { ok: true, message };
}

module.exports = {
  start(cfg, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[TapoKasa] ${msg}`);
    log("info", "Initializing Tapo/Kasa plugin...");

    actionDisposer = api.onAction(async (action) => {
      switch (action) {
        case "testConfig":
          return testConfig(cfg);
        case "discoverHubs":
          return { candidates: await discoverHubs(cfg) };
        default:
          throw new Error(`unknown action: ${action}`);
      }
    });

    commandDisposer = api.onCommand(async (deviceId, key, value) => {
      if (hubDevices.has(deviceId)) {
        const state = hubDevices.get(deviceId);
        const device = state.device;

        try {
          if (device.deviceType === "thermostat" && key === "target_temp") {
            // setTempOn always writes frost_protection_on too, so pass the
            // current state from the raw device: heating_state is a hub key,
            // not a field the parsed device carries.
            await state.tapoConnect.setTempOn(
              value,
              !state.device.frostProtectionOn,
              device.uniqueId,
            );
            state.device.targetTemp = value;
            api.updateDeviceState(deviceId, { target_temp: value });
          } else if (
            device.deviceType === "thermostat" &&
            key === "heating_state"
          ) {
            await state.tapoConnect.setTempOn(
              state.device.targetTemp,
              value,
              device.uniqueId,
            );
            state.device.frostProtectionOn = !value;
            api.updateDeviceState(deviceId, { heating_state: value });
          }
        } catch (e) {
          log(
            "error",
            `Failed to send command to hub device ${deviceId}: ${e.message}`,
          );
        }
      } else if (cameraDevices.has(deviceId)) {
        const camState = cameraDevices.get(deviceId);

        try {
          // ── Standard camera toggles ──────────────────────────────
          if (key === "privacy_mode") {
            // A camera that is asleep cannot take the change yet, so the
            // intent is kept and pushed the next time it answers. The camera
            // is the authority on its own lens state: the plugin only claims
            // "masked" once the camera has confirmed it.
            const wanted = !value;
            camState._pendingLensMask = wanted;
            camState._lensMaskError = "";
            savePendingLensMask(deviceId, wanted);
            const delivered = await pushPendingLensMask(camState, deviceId, api);
            if (!delivered) {
              log(
                "warn",
                `Camera ${camState.config.name} did not take the lens mask change (${camState._lensMaskError || "camera did not answer"}); it will be applied when it answers`,
              );
              // The camera was asleep; check again soon so the pending change
              // is applied without waiting out a long sleep backoff.
              if (camState.isBatteryPowered) nudgeBatteryProbe(deviceId);
            }
          } else if (key === "alarm") {
            await camState.client.setStatus("alarm", value);
            api.updateDeviceState(deviceId, { alarm: value });
          } else if (key === "notifications") {
            await camState.client.setStatus("notifications", value);
            api.updateDeviceState(deviceId, { notifications: value });
          } else if (key === "motion_detection") {
            await camState.client.setStatus("motionDetection", value);
            api.updateDeviceState(deviceId, { motion_detection: value });
          } else if (key === "led") {
            await camState.client.setStatus("led", value);
            api.updateDeviceState(deviceId, { led: value });
          }
          // ── Live view commands (p2p_start / p2p_stop) ──────────
          else if (key === "p2p_start") {
            startLiveView(deviceId, camState, api);
          } else if (key === "p2p_stop") {
            stopLiveView(deviceId);
            if (camState.isBatteryPowered) nudgeBatteryProbe(deviceId);
          }
          // ── Live-view signalling relay (app + hub) ─────────────
          // The app starts the relay with `{action:"relay_start"}` and stops it
          // with `{event:"relay_stop"}`. The hub sends `{event:"stream_idle"}`
          // when the last viewer of the MJPEG stream goes away — including a
          // client that vanished without a graceful stop — so the relay (and the
          // camera behind it) is torn down immediately. The legacy
          // `{action:"start"|"stop"}` keys are still accepted.
          else if (key === "webrtc" && value && typeof value === "object") {
            if (value.action === "warmup") {
              // ── Generic pre-warm hook (skill: "Optional pre-warm hook") ──
              // A client may send `{action:"warmup"}` when playback is likely.
              // For a battery camera this opens a throwaway P2P preview session —
              // the same request that wakes the encoder for live view — holds it
              // long enough for the encoder to spin up, then closes it. If the
              // user taps play afterwards, the real session starts warm. No
              // state is published, no ffmpeg is spawned, nothing visible happens.
              // Debounced per camera; skipped while a live view runs or the lens
              // is covered.
              if (
                camState.isBatteryPowered &&
                !liveViewProcesses.has(deviceId) &&
                camState.privacyOn !== true &&
                !camState._warmingUp &&
                Date.now() - (camState._lastWarmup || 0) > 120000
              ) {
                camState._warmingUp = true;
                camState._lastWarmup = Date.now();
                const warmConfig = camState.config;
                (async () => {
                  const warm = new TapoStreamClient(
                    (level, msg) => log(level, msg),
                    {
                      ip: warmConfig.ipAddress,
                      cloudPassword: warmConfig.password,
                      username: warmConfig.username || "admin",
                      deviceId: warmConfig.deviceId || null,
                      quality: warmConfig.streamQuality || "HD",
                    },
                  );
                  // Swallowed: a warmup must never surface — the later play
                  // attempt reports its own errors.
                  warm.on("error", () => {});
                  warm.on("close", () => {});
                  try {
                    await warm.connect();
                    log("debug", `${warmConfig.name}: warmup session open, holding for encoder spin-up`);
                    await new Promise((r) => setTimeout(r, 5000));
                  } catch (e) {
                    log("debug", `${warmConfig.name}: warmup failed (${e.message})`);
                  } finally {
                    try {
                      warm.close();
                    } catch (_) {}
                    camState._warmingUp = false;
                  }
                })().catch(() => {
                  camState._warmingUp = false;
                });
              }
            } else {
              log(
                "debug",
                `Live-view signalling for ${camState.config.name}: action=${value.action ?? "?"} event=${value.event ?? "?"}`,
              );
              const isStart =
                value.action === "relay_start" || value.action === "start";
              const isStop =
                value.event === "relay_stop" ||
                value.action === "stop" ||
                value.event === "disconnect" ||
                value.event === "stream_idle";
              if (isStart) {
                // Battery cameras are not polled, so refresh status/battery while
                // the stream wakes the camera anyway. Fire-and-forget so a slow
                // read never delays the stream.
                if (camState.isBatteryPowered) {
                  refreshCameraState(deviceId, camState, api).catch(() => {});
                }
                startLiveView(deviceId, camState, api);
              } else if (isStop) {
                stopLiveView(deviceId);
                // The stream just woke the camera; one check now is cheap and
                // picks up battery and any detection recorded while watching.
                if (camState.isBatteryPowered) nudgeBatteryProbe(deviceId);
              }
            }
          }
        } catch (e) {
          log(
            "error",
            `Failed to send command to camera ${deviceId}: ${e.message}`,
          );
          // A failed command means the camera was likely asleep: do not leave
          // it waiting out a long sleep backoff before the next check.
          if (camState.isBatteryPowered) nudgeBatteryProbe(deviceId);
        }
      }
    });

    const epoch = pollEpoch;

    // One hub discovery at a time: the hubs take a single KLAP session, so two
    // runs in flight (a restart while the first start is still connecting)
    // invalidate each other and one of them fails.
    const runHubDiscovery = async () => {
      if (hubDiscoveryInFlight) {
        // A run from the previous instance is still connecting; it aborts on
        // the epoch bump, so hand the hubs to the poll loop rather than
        // leaving this instance with no devices and no retry.
        for (const ip of cfg.hubs?.devices || []) hubsNeedingDiscovery.add(ip);
        return;
      }
      hubDiscoveryInFlight = true;
      try {
        await discoverHubDevices(cfg, api, epoch);
      } catch (e) {
        log("error", `Hub discovery error: ${e.message}`);
      } finally {
        hubDiscoveryInFlight = false;
      }
    };

    runHubDiscovery();
    discoverCameras(cfg, api).catch((e) =>
      log("error", `Camera discovery error: ${e.message}`),
    );

    const pollInterval = (cfg.hubs?.pollInterval || 60) * 1000;
    const offlinePollInterval = pollInterval * 3;
    let hubPolling = false;
    const pollHubs = async () => {
      if (hubPolling || epoch !== pollEpoch) return;
      hubPolling = true;
      let online = true;
      try {
        // A hub whose login failed at start (or lost it since) has no devices
        // registered, so polling has nothing to read: retry discovery here
        // instead, at the poll cadence.
        if (hubsNeedingDiscovery.size) await runHubDiscovery();
        online = await pollHubDevices(cfg, api);
      } catch (e) {
        online = false;
        log("error", `Hub poll error: ${e.message}`);
      }
      hubPolling = false;
      if (epoch !== pollEpoch) return;
      hubPollTimer = setTimeout(
        pollHubs,
        online ? pollInterval : offlinePollInterval,
      );
      hubPollTimer.unref();
    };
    hubPollTimer = setTimeout(pollHubs, pollInterval);
    hubPollTimer.unref();

    // Periodic camera re-discovery: sleeping battery cameras and cameras
    // that failed to register at startup get retried, and newly added
    // cameras are picked up without a plugin restart.
    const discoveryInterval = (cfg.cloud?.discoveryInterval ?? 900000);
    if (discoveryInterval > 0) {
      cameraDiscoveryTimer = setInterval(
        () =>
          discoverCameras(cfg, api).catch((e) =>
            log("error", `Camera re-discovery error: ${e.message}`),
          ),
        discoveryInterval,
      );
      cameraDiscoveryTimer.unref();
    }
  },

  stop() {
    pollEpoch += 1;

    if (actionDisposer) {
      actionDisposer();
      actionDisposer = null;
    }
    if (commandDisposer) {
      commandDisposer();
      commandDisposer = null;
    }

    if (hubPollTimer) clearTimeout(hubPollTimer);
    hubPollTimer = null;

    if (cameraDiscoveryTimer) clearInterval(cameraDiscoveryTimer);
    cameraDiscoveryTimer = null;

    for (const [, timer] of cameraPollTimers) {
      clearTimeout(timer);
    }
    cameraPollTimers.clear();

    for (const [did] of liveViewProcesses) {
      stopLiveView(did);
    }
    liveViewProcesses.clear();
    for (const [did, timeout] of doorbellTimers) {
      clearTimeout(timeout);
    }
    doorbellTimers.clear();
    for (const [, state] of cameraDevices) {
      if (state?._wakeMotionTimer) clearTimeout(state._wakeMotionTimer);
    }
    snapshotCooldowns.clear();
    hubReconnectCooldowns.clear();
    hubsNeedingDiscovery.clear();

    hubDevices.clear();
    cameraDevices.clear();
  },
  setConfig(cfg) {
    this.stop();
    this.start(cfg, savedApi);
  },
  // Hooks for the test suite. The wake loop is the part worth pinning down:
  // it is the only traffic a battery camera ever sees, and whether it runs
  // at all depends on the privacy state the plugin keeps.
  __test: {
    wakeCycle,
    refreshCameraState,
    cameraUpdates,
    captureAndStoreSnapshot,
    probeReachable,
    ffmpegBinary,
    resolvePrivacyFromStatus,
    batteryWakeIntervalMs,
    batterySleepIntervalMs,
    batterySaverActive,
    detectionKey,
    applyPrivacy,
    pushPendingLensMask,
    setLog: (fn) => {
      log = fn;
    },
    setCamera: (did, camState) => {
      if (camState === undefined) cameraDevices.delete(did);
      else cameraDevices.set(did, camState);
    },
    setHubDevice: (did, hubState) => {
      if (hubState === undefined) hubDevices.delete(did);
      else hubDevices.set(did, hubState);
    },
  },
};
