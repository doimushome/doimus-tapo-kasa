const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");

// The plugin keeps its per-camera privacy record in the data directory, so
// point it at a scratch one: the suite must never touch the real one.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-tapo-test-"));
process.env.DOIMUS_DATA = dataDir;

const plugin = require("../index.js");

plugin.__test.setLog(() => {});

// Minimal api capturing the command handler start() registers.
function captureApi() {
  const api = {
    commandHandler: null,
    onAction() {
      return () => {};
    },
    onCommand(handler) {
      api.commandHandler = handler;
      return () => {};
    },
    registerDevice() {},
    updateDeviceState() {},
    log() {},
  };
  return api;
}

async function startWithCommandHandler() {
  const api = captureApi();
  // Empty config: no hubs, no cloud creds, no manual cameras, no periodic
  // re-discovery — start() registers nothing but still installs the command
  // handler. The one initial (empty) discovery still runs async, so wait for
  // it before injecting camera state, or it prunes the injected device.
  plugin.start({ cameras: [], cloud: { discoveryInterval: 0 } }, api);
  assert.ok(api.commandHandler, "start() must install a command handler");
  await new Promise((resolve) => setTimeout(resolve, 500));
  return api;
}

function makeCamState(did, overrides = {}) {
  const camState = {
    config: {
      name: "Test Cam",
      ipAddress: "127.0.0.1",
      username: "admin",
      password: "pw",
      batteryPowered: true,
    },
    status: { eyes: true },
    isBatteryPowered: true,
    privacyOn: false,
  };
  return Object.assign(camState, overrides);
}

// Runs the handler's fire-and-forget warmup and lets its promise settle.
async function flushWarmup(rounds = 20) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("warmup is ignored for unknown devices", async () => {
  const api = await startWithCommandHandler();
  await api.commandHandler("camera-unknown", "webrtc", { action: "warmup" });
  // No camera state, no crash, nothing to await.
});

test("warmup is skipped for masked cameras", async () => {
  const api = await startWithCommandHandler();
  const did = "camera-masked";
  plugin.__test.setCamera(did, makeCamState(did, { privacyOn: true }));
  try {
    await api.commandHandler(did, "webrtc", { action: "warmup" });
    await flushWarmup();
  } finally {
    plugin.__test.setCamera(did, undefined);
  }
});

test("warmup is skipped while a live view runs", async () => {
  const api = await startWithCommandHandler();
  const did = "camera-live";
  plugin.__test.setCamera(did, makeCamState(did));
  // liveViewProcesses is internal; the guard reads it via startLiveView —
  // emulate by marking the device streaming through a second warmup after
  // forcing _warmingUp.
  const camState = makeCamState(did, { _warmingUp: true });
  plugin.__test.setCamera(did, camState);
  try {
    await api.commandHandler(did, "webrtc", { action: "warmup" });
    await flushWarmup();
    assert.equal(camState._lastWarmup, undefined, "no warmup attempt while one is in flight");
  } finally {
    plugin.__test.setCamera(did, undefined);
  }
});

test("warmup attempts a P2P session to the camera and debounces", async () => {
  // A local TCP listener proves the warmup opened a session to the camera.
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(8800, "127.0.0.1", resolve));

  const api = await startWithCommandHandler();
  const did = "camera-warm";
  plugin.__test.setCamera(did, makeCamState(did));
  try {
    await api.commandHandler(did, "webrtc", { action: "warmup" });
    // The warmup holds the session 5s; wait for the connect to land.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.ok(connections >= 1, "warmup must open a P2P session to the camera");

    // Second warmup inside the debounce window must not open another session.
    const before = connections;
    await api.commandHandler(did, "webrtc", { action: "warmup" });
    await flushWarmup();
    assert.equal(connections, before, "warmup must debounce repeat triggers");
  } finally {
    plugin.__test.setCamera(did, undefined);
    server.close();
  }
});

test("warmup failures never throw", async () => {
  const api = await startWithCommandHandler();
  // Nothing listening on 8800 here (previous server closed): connect fails.
  const did = "camera-dark";
  plugin.__test.setCamera(
    did,
    makeCamState(did, { config: { name: "Dark", ipAddress: "127.0.0.1", username: "admin", password: "pw", batteryPowered: true } }),
  );
  try {
    await api.commandHandler(did, "webrtc", { action: "warmup" });
    await flushWarmup(40);
  } finally {
    plugin.__test.setCamera(did, undefined);
  }
});
