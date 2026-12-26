const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The plugin keeps its per-camera privacy record in the data directory, so
// point it at a scratch one: the suite must never touch the real one.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-tapo-test-"));
process.env.DOIMUS_DATA = dataDir;

const plugin = require("../index.js");
const {
  wakeCycle,
  cameraUpdates,
  resolvePrivacyFromStatus,
  batteryWakeIntervalMs,
  batterySleepIntervalMs,
  batterySaverActive,
  applyPrivacy,
} = plugin.__test;

plugin.__test.setLog(() => {});

const DID = "camera-test";
const IP = "192.168.1.50";

// A fake camera: the two calls the wake path may make, counted.
function makeCamState(overrides = {}) {
  const camState = {
    config: {
      name: "Test Cam",
      ipAddress: IP,
      batteryPowered: true,
      disableBatteryReporting: false,
      wakeWindowMs: 0,
    },
    status: { eyes: true },
    isBatteryPowered: true,
    privacyOn: false,
    _lastWakeReachable: undefined,
    _needsBaseline: false,
    client: {
      batteryCalls: 0,
      statusCalls: 0,
      detectionCalls: 0,
      snapshotCalls: 0,
      detectionEvents: [{ start_time: 1 }],
      async getWakeSnapshot({ startTime = null, endTime = null } = {}) {
        this.snapshotCalls += 1;
        const status = await this.getStatus();
        const battery = await this.getBatteryInfo();
        const clockSeconds = await this.getClockSeconds();
        let detections = null;
        if (startTime != null && endTime != null) {
          try {
            detections = await this.searchDetectionList(startTime, endTime);
          } catch (_) {
            detections = null;
          }
        }
        return { status, battery, clockSeconds, detections };
      },
      async getClockSeconds() {
        return Math.floor(Date.now() / 1000);
      },
      async searchDetectionList() {
        this.detectionCalls += 1;
        return this.detectionEvents;
      },
      async getBatteryInfo() {
        this.batteryCalls += 1;
        return { percent: 77, low: false };
      },
      async getStatus() {
        this.statusCalls += 1;
        return { eyes: true };
      },
    },
  };
  return Object.assign(camState, overrides);
}

function fakeApi() {
  return {
    published: [],
    updateDeviceState(deviceId, state) {
      this.published.push({ deviceId, ...state });
    },
  };
}

// Replaces the TCP probe with a fake socket, so the suite counts the probes
// instead of opening them. `reachable` is what the camera answers.
function fakeNet(reachable) {
  const calls = [];
  const original = net.createConnection;
  net.createConnection = (options) => {
    calls.push(options);
    const handlers = {};
    return {
      on(event, handler) {
        handlers[event] = handler;
        const fired = event === "connect" ? reachable : !reachable;
        if (fired) setImmediate(() => handler());
        return this;
      },
      destroy() {},
    };
  };
  return {
    calls,
    restore() {
      net.createConnection = original;
    },
  };
}

// The battery read on a wake is fire-and-forget, so let its promise settle.
async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function unrefPulse(camState) {
  if (camState._wakeMotionTimer) camState._wakeMotionTimer.unref();
}

test("a masked camera is not probed at all", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ privacyOn: true, _lastMaskedCheck: Date.now() });
  t.after(() => unrefPulse(camState));

  const delay = await wakeCycle({ did: DID, camState, api, cfg: {} });

  assert.equal(probe.calls.length, 0, "a masked camera must not be contacted");
  assert.ok(delay >= 60000, "the loop sleeps until the next rare re-check");
  assert.deepEqual(api.published, [], "a masked camera publishes nothing");
});

test("a camera that wakes up publishes motion once and reads its battery", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ _lastWakeReachable: false });
  t.after(() => unrefPulse(camState));

  await wakeCycle({ did: DID, camState, api, cfg: {} });
  await flush();

  assert.equal(probe.calls.length, 1);
  const motions = api.published.filter((p) => p.motion === true);
  assert.equal(motions.length, 1, "a wake-up publishes motion exactly once");
  assert.equal(camState.client.batteryCalls, 1, "the awake camera is asked for its battery");
});

test("a wake check reads status, battery, clock and detections in one request", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ _lastWakeReachable: false });
  t.after(() => unrefPulse(camState));

  await wakeCycle({ did: DID, camState, api, cfg: {} });
  await flush();

  assert.equal(camState.client.snapshotCalls, 1, "one combined camera request");
  assert.equal(camState.client.statusCalls, 1);
  assert.equal(camState.client.batteryCalls, 1);
  assert.equal(camState.client.detectionCalls, 1);
});

test("a wake with no recorded detection publishes no motion", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ _lastWakeReachable: false });
  camState.client.detectionEvents = [];
  t.after(() => unrefPulse(camState));

  await wakeCycle({ did: DID, camState, api, cfg: {} });
  await flush();

  // The probe itself can wake a sleeping battery camera; that is not motion.
  assert.equal(camState.client.detectionCalls, 1, "the awake camera is asked for its detections");
  assert.equal(
    api.published.filter((p) => p.motion === true).length,
    0,
    "a wake with no camera-recorded detection must not report motion",
  );
  assert.equal(camState.client.batteryCalls, 1, "the state refresh still runs");
});

test("a wake whose detection check fails does not report motion", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ _lastWakeReachable: false });
  camState.client.searchDetectionList = async () => {
    throw new Error("searchDetectionList failed (-71105)");
  };
  t.after(() => unrefPulse(camState));

  await wakeCycle({ did: DID, camState, api, cfg: {} });
  await flush();

  assert.equal(
    api.published.filter((p) => p.motion === true).length,
    0,
    "an unverifiable wake stays silent",
  );
});

test("the battery level read on a wake reaches the app", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ _lastWakeReachable: false });
  t.after(() => unrefPulse(camState));
  plugin.__test.setCamera(DID, camState);
  t.after(() => plugin.__test.setCamera(DID, undefined));

  await wakeCycle({ did: DID, camState, api, cfg: {} });
  await flush();

  const battery = api.published.find((p) => p.battery !== undefined);
  assert.ok(battery, "the battery level is published");
  assert.equal(battery.battery, 77);
  assert.equal(battery.battery_low, false);
});

test("a wake refreshes the toggles the camera actually reports", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ _lastWakeReachable: false });
  t.after(() => unrefPulse(camState));
  camState.client.getStatus = async () => ({
    eyes: true,
    alarm: false,
    notifications: true,
    motionDetection: true,
    led: false,
  });

  await wakeCycle({ did: DID, camState, api, cfg: {} });
  await flush();

  const refreshed = api.published.find((p) => p.battery === 77);
  assert.ok(refreshed, "the awake camera is asked for its state");
  assert.equal(refreshed.notifications, true, "notifications are on in the app");
  assert.equal(refreshed.motion_detection, true, "motion detection is on in the app");
  assert.equal(refreshed.privacy_mode, false);
  assert.equal(refreshed.alarm, false);
  assert.equal(refreshed.led, false);
});

test("an offline registration publishes no guessed toggle state", () => {
  const config = { name: "Test Cam", batteryPowered: true };
  assert.deepEqual(
    cameraUpdates(config, {}),
    {},
    "a camera that did not answer contributes no values",
  );
  assert.deepEqual(
    cameraUpdates(config, { notifications: true, motionDetection: true }),
    { notifications: true, motion_detection: true },
    "only values the camera reported are published",
  );
  assert.deepEqual(
    cameraUpdates({ ...config, disableNotificationsToggle: true }, { notifications: true }),
    {},
    "a disabled toggle is still left out",
  );
});

test("lifting the mask takes a baseline instead of faking a motion", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ privacyOn: true, _lastMaskedCheck: Date.now() });
  t.after(() => unrefPulse(camState));

  // Masked: the camera is not contacted.
  await wakeCycle({ did: DID, camState, api, cfg: {} });
  assert.equal(probe.calls.length, 0);

  // The user lifts the mask.
  applyPrivacy(DID, camState, api, false);
  assert.equal(camState.privacyOn, false);
  assert.equal(camState._needsBaseline, true);

  // The first probe afterwards records the baseline: no motion, even though
  // the camera is awake and the edge detector only knows "was not reachable".
  await wakeCycle({ did: DID, camState, api, cfg: {} });
  assert.equal(
    api.published.filter((p) => p.motion === true).length,
    0,
    "unmasking must not fake a motion",
  );

  // The next wake-up is a real one.
  camState._lastWakeReachable = false;
  await wakeCycle({ did: DID, camState, api, cfg: {} });
  await flush();
  assert.equal(api.published.filter((p) => p.motion === true).length, 1);
});

test("masking a camera clears the motion it had pending", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ _lastWakeReachable: false });
  t.after(() => unrefPulse(camState));

  await wakeCycle({ did: DID, camState, api, cfg: {} });
  assert.equal(api.published.filter((p) => p.motion === true).length, 1);

  applyPrivacy(DID, camState, api, true);
  assert.equal(camState.privacyOn, true);
  assert.equal(camState._wakeMotionTimer, null, "the pending motion pulse is dropped");
  assert.ok(
    api.published.some((p) => p.motion === false),
    "a masked camera is not left showing motion",
  );
  assert.ok(
    api.published.some((p) => p.privacy_mode === true),
    "the app is told the lens is covered",
  );
});

test("a masked camera is re-checked rarely, and picks up an unmask", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  // The re-check is due (_lastMaskedCheck far in the past) and the camera
  // answers that its lens is open.
  const camState = makeCamState({ privacyOn: true, _lastMaskedCheck: 0 });
  t.after(() => unrefPulse(camState));

  await wakeCycle({ did: DID, camState, api, cfg: {} });

  assert.equal(probe.calls.length, 1, "the re-check probes the camera");
  assert.equal(camState.client.statusCalls, 1, "the awake camera is asked about its lens");
  assert.equal(camState.privacyOn, false, "the plugin learns the mask was lifted");
  assert.equal(camState._needsBaseline, true, "and resumes with a baseline");
});

test("a pending unmask wakes a masked battery camera now instead of waiting for the rare re-check", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({
    privacyOn: true,
    _lastMaskedCheck: Date.now(),
    _pendingLensMask: true,
  });
  t.after(() => unrefPulse(camState));
  camState.client.setCalls = 0;
  camState.client.status = { eyes: false };
  camState.client.getStatus = async function () {
    this.statusCalls += 1;
    return { ...this.status };
  };
  camState.client.setStatus = async function (service, value) {
    assert.equal(service, "eyes");
    this.setCalls += 1;
    this.status = { ...this.status, eyes: value };
  };

  await wakeCycle({ did: DID, camState, api, cfg: {} });
  await flush();

  assert.equal(probe.calls.length, 1, "the outstanding unmask wakes the camera now");
  assert.equal(camState.client.setCalls, 1, "the lens-mask change is delivered in that wake");
  assert.equal(camState.privacyOn, false, "the plugin adopts the confirmed unmask");
  assert.ok(
    api.published.some((p) => p.privacy_mode === false),
    "the confirmed state reaches the hub",
  );
  assert.equal(
    api.published.filter((p) => p.motion === true).length,
    0,
    "delivering the unmask is a baseline, not a motion",
  );
});

test("a lens-mask change a sleeping camera could not take is persisted and cleared once taken", async () => {
  const api = fakeApi();
  const camState = makeCamState({ privacyOn: true, _pendingLensMask: true });
  let attempts = 0;
  camState.client.setStatus = async (service, value) => {
    attempts += 1;
    if (attempts === 1) throw new Error("camera is asleep");
    assert.equal(service, "eyes");
    assert.equal(value, true);
  };

  const first = await plugin.__test.pushPendingLensMask(camState, DID, api);
  assert.equal(first, false, "the sleeping camera did not take the change");
  let saved = JSON.parse(
    fs.readFileSync(path.join(dataDir, "doimus-tapo-kasa-privacy.json"), "utf8"),
  );
  assert.equal(saved[DID].pendingEyes, true, "the intent survives a restart");

  const second = await plugin.__test.pushPendingLensMask(camState, DID, api);
  assert.equal(second, true, "the awake camera took the change");
  saved = JSON.parse(
    fs.readFileSync(path.join(dataDir, "doimus-tapo-kasa-privacy.json"), "utf8"),
  );
  assert.equal(saved[DID].pendingEyes, undefined, "the delivered intent is cleared");
  assert.equal(saved[DID].privacyOn, false, "the confirmed unmask is recorded");
  assert.equal(camState.privacyOn, false);
  assert.ok(
    api.published.some((p) => p.privacy_mode === false),
    "the confirmed state reaches the hub",
  );
});

test("concurrent delivery requests share one camera attempt", async () => {
  const api = fakeApi();
  const camState = makeCamState({ privacyOn: true, _pendingLensMask: true });
  let attempts = 0;
  let release;
  camState.client.setStatus = () => {
    attempts += 1;
    return new Promise((resolve) => {
      release = resolve;
    });
  };

  const first = plugin.__test.pushPendingLensMask(camState, DID, api);
  const second = plugin.__test.pushPendingLensMask(camState, DID, api);
  assert.equal(attempts, 1, "the command and the wake cycle share one attempt");
  release();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(camState._pendingLensMask, null, "the confirmed intent is cleared");
});

test("a camera with no address keeps its loop alive", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({
    config: { name: "Test Cam", ipAddress: null, batteryPowered: true },
  });
  t.after(() => unrefPulse(camState));

  const delay = await wakeCycle({ did: DID, camState, api, cfg: {} });

  assert.equal(probe.calls.length, 0);
  assert.ok(delay > 0, "the loop is re-armed, so a later address is picked up");
});

test("the wake interval comes from the camera, then the global value, then the default", () => {
  assert.equal(batteryWakeIntervalMs({}, { batteryWakeInterval: 15000 }), 15000);
  assert.equal(
    batteryWakeIntervalMs({ batteryWakeInterval: 45000 }, { batteryWakeInterval: 15000 }),
    15000,
    "a per-camera value wins",
  );
  assert.equal(
    batteryWakeIntervalMs({ batteryWakeInterval: 45000 }, { batteryWakeInterval: 0 }),
    45000,
    "0 on the camera inherits the global value",
  );
  assert.equal(batteryWakeIntervalMs({ batteryWakeInterval: 45000 }, {}), 45000);
  assert.equal(batteryWakeIntervalMs({}, {}), 60000, "the default is one probe a minute");
});

test("a camera that keeps sleeping backs off to the sleeping interval and resets on a wake", async (t) => {
  const original = net.createConnection;
  let reachable = false;
  net.createConnection = () => {
    const handlers = {};
    return {
      on(event, handler) {
        handlers[event] = handler;
        const fired = event === "connect" ? reachable : !reachable;
        if (fired) setImmediate(() => handler());
        return this;
      },
      destroy() {},
    };
  };
  t.after(() => {
    net.createConnection = original;
  });

  const api = fakeApi();
  const camState = makeCamState({ _lastWakeReachable: false });
  camState.client.detectionEvents = [];
  t.after(() => unrefPulse(camState));

  const delays = [];
  for (let i = 0; i < 5; i++) {
    delays.push(await wakeCycle({ did: DID, camState, api, cfg: {} }));
  }
  assert.deepEqual(delays, [120000, 240000, 480000, 600000, 600000]);

  reachable = true;
  assert.equal(
    await wakeCycle({ did: DID, camState, api, cfg: {} }),
    600000,
    "a check with nothing recorded stays on the slow cadence",
  );

  camState.client.detectionEvents = [{ start_time: 999, alarm_type: 2 }];
  assert.equal(
    await wakeCycle({ did: DID, camState, api, cfg: {} }),
    60000,
    "a fresh detection resets the cadence to fast",
  );
  assert.equal(camState._quietChecks, 0);

  reachable = false;
  assert.equal(
    await wakeCycle({ did: DID, camState, api, cfg: {} }),
    120000,
    "the backoff restarts from the fast interval",
  );
});

test("the asleep ceiling is configurable and inherits per camera, then global", () => {
  assert.equal(batterySleepIntervalMs({}, {}), 600000);
  assert.equal(batterySleepIntervalMs({ batterySleepInterval: 300000 }, {}), 300000);
  assert.equal(
    batterySleepIntervalMs(
      { batterySleepInterval: 300000 },
      { batterySleepInterval: 120000 },
    ),
    120000,
    "a per-camera value wins",
  );
  assert.equal(
    batterySleepIntervalMs({ batterySleepInterval: 300000 }, { batterySleepInterval: 0 }),
    300000,
    "0 on the camera inherits the global value",
  );
});

test("the battery saver uses the sleeping interval below its threshold", async (t) => {
  const probe = fakeNet(false);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ _lastWakeReachable: false, _batteryPercent: 15 });
  camState.client.detectionEvents = [];
  t.after(() => unrefPulse(camState));

  assert.equal(batterySaverActive(camState, { batterySaverPercent: 20 }), true);
  assert.equal(batterySaverActive(camState, { batterySaverPercent: 10 }), false);
  assert.equal(batterySaverActive(camState, { batterySaverPercent: 0 }), false);

  assert.equal(
    await wakeCycle({ did: DID, camState, api, cfg: { batterySaverPercent: 20 } }),
    600000,
    "background checks stay on the sleeping cadence",
  );
});

test("a long asleep gap is covered by the detection lookback", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ _lastWakeReachable: false });
  t.after(() => unrefPulse(camState));
  const lastCheck = Date.now() - 2 * 60 * 60 * 1000;
  camState._lastDetectionCheckAt = lastCheck;
  let seenStart = null;
  camState.client.searchDetectionList = async (start) => {
    seenStart = start;
    return [];
  };

  await wakeCycle({ did: DID, camState, api, cfg: {} });

  assert.ok(seenStart <= Math.floor((lastCheck - 300000) / 1000) + 2, "the window reaches back to the last check");
  assert.ok(seenStart < Math.floor((Date.now() - 60 * 60 * 1000) / 1000), "not clamped to five minutes");
});

test("a repeated awake probe still checks for detections and de-duplicates them", async (t) => {
  const probe = fakeNet(true);
  t.after(probe.restore);
  const api = fakeApi();
  const camState = makeCamState({ _lastWakeReachable: true });
  t.after(() => unrefPulse(camState));
  camState.client.detectionEvents = [{ start_time: 12345, alarm_type: 2 }];

  await wakeCycle({ did: DID, camState, api, cfg: {} });
  await flush();
  assert.equal(api.published.filter((p) => p.motion === true).length, 1);

  await wakeCycle({ did: DID, camState, api, cfg: {} });
  await flush();
  assert.equal(camState.client.detectionCalls, 2, "already-awake probes keep checking");
  assert.equal(
    api.published.filter((p) => p.motion === true).length,
    1,
    "the same detection is not announced twice",
  );
});

test("a lens mask the camera did not take is pushed the next time it answers", async () => {
  const api = fakeApi();
  const camState = makeCamState();
  let attempts = 0;
  camState.client.setStatus = async (service, value) => {
    attempts += 1;
    if (attempts === 1) throw new Error("camera is asleep");
    assert.equal(service, "eyes");
    assert.equal(value, false, "the mask is written as the camera's eyes flag");
  };
  // The user asked for the lens to be covered; the camera was asleep.
  camState._pendingLensMask = false;

  plugin.__test.pushPendingLensMask(camState);
  await flush();
  assert.equal(attempts, 1);
  assert.equal(
    camState._pendingLensMask,
    false,
    "a camera that did not take the change keeps the intent",
  );

  // The camera answers now.
  plugin.__test.pushPendingLensMask(camState);
  await flush();
  assert.equal(attempts, 2);
  assert.equal(camState._pendingLensMask, null, "the intent is delivered and cleared");
});

test("the privacy state is never guessed", () => {
  assert.equal(resolvePrivacyFromStatus({ eyes: false }), true, "lens covered");
  assert.equal(resolvePrivacyFromStatus({ eyes: true }), false, "lens open");
  assert.equal(resolvePrivacyFromStatus({}), null, "nobody answered");
  assert.equal(resolvePrivacyFromStatus(undefined), null);
});

test("ffmpeg resolves without a system binary (npm installer fallback)", () => {
  // The container image carries no ffmpeg by design; the resolver must pick
  // a binary path instead of the bare name that spawns ENOENT.
  const resolved = plugin.__test.ffmpegBinary();
  assert.equal(typeof resolved, "string");
  assert.ok(resolved.length > 0, "resolver returns a binary name or path");
  // On a machine with a system ffmpeg this is the bare name; in the
  // container it must be an absolute installer path that exists.
  if (resolved !== "ffmpeg") {
    assert.ok(
      fs.existsSync(resolved),
      `resolved installer binary exists: ${resolved}`,
    );
  }
});

test("a confirmed unmask nudges the wake probe instead of waiting out the masked interval", async () => {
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
  plugin.start({ cameras: [], cloud: { discoveryInterval: 0 } }, api);
  assert.ok(api.commandHandler, "start() installs a command handler");
  await new Promise((resolve) => setTimeout(resolve, 500));

  const did = "camera-unmask";
  let nudged = 0;
  const camState = makeCamState({
    privacyOn: true,
    _pendingLensMask: true,
    _wakeCheck: () => {
      nudged += 1;
    },
  });
  camState.client.setStatus = async (service, value) => {
    assert.equal(service, "eyes");
    assert.equal(value, true, "unmask means the lens opens");
  };
  plugin.__test.setCamera(did, camState);
  try {
    await api.commandHandler(did, "privacy_mode", false);
    assert.equal(camState.privacyOn, false, "the confirmed unmask is adopted");
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal(nudged, 1, "the wake probe is nudged after a confirmed unmask");
  } finally {
    plugin.__test.setCamera(did, undefined);
    plugin.stop();
  }
});

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});
