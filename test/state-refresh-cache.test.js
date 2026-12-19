const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-tapo-cache-"));
process.env.DOIMUS_DATA = dataDir;

const plugin = require("../index.js");

plugin.__test.setLog(() => {});

function makeState() {
  const reads = { status: 0, battery: 0, updates: 0 };
  const camState = {
    config: { name: "Garage C410", batteryPowered: true },
    status: { eyes: true },
    isBatteryPowered: true,
    privacyOn: false,
    client: {
      getStatus: async () => {
        reads.status++;
        return { eyes: true };
      },
      getBatteryInfo: async () => {
        reads.battery++;
        return { percent: 21, low: false };
      },
      setStatus: async () => {},
    },
  };
  const api = {
    updateDeviceState: () => {
      reads.updates++;
    },
  };
  return { camState, api, reads };
}

test("a second refresh inside the cache window does not touch the camera", async () => {
  const { camState, api, reads } = makeState();

  await plugin.__test.refreshCameraState("camera-garage", camState, api);
  await plugin.__test.refreshCameraState("camera-garage", camState, api);

  assert.equal(reads.status, 1);
  assert.equal(reads.battery, 1);
  assert.equal(reads.updates, 1);
});

test("an expired cache allows another read", async () => {
  const { camState, api, reads } = makeState();

  await plugin.__test.refreshCameraState("camera-garage", camState, api);
  camState._lastStateRefresh = Date.now() - 4 * 60 * 1000;
  await plugin.__test.refreshCameraState("camera-garage", camState, api);

  assert.equal(reads.status, 2);
  assert.equal(reads.battery, 2);
});

test("a wake edge forces a fresh read while the cache is warm", async () => {
  const { camState, api, reads } = makeState();

  await plugin.__test.refreshCameraState("camera-garage", camState, api);
  await plugin.__test.refreshCameraState("camera-garage", camState, api, { force: true });

  assert.equal(reads.status, 2);
  assert.equal(reads.battery, 2);
});

test("a failed refresh does not cache the failure", async () => {
  const { camState, api, reads } = makeState();
  camState.client.getStatus = async () => {
    reads.status++;
    throw new Error("camera asleep");
  };

  await plugin.__test.refreshCameraState("camera-garage", camState, api);
  assert.equal(camState._lastStateRefresh, 0);

  camState.client.getStatus = async () => {
    reads.status++;
    return { eyes: true };
  };
  await plugin.__test.refreshCameraState("camera-garage", camState, api);

  assert.equal(reads.status, 2);
  assert.equal(reads.battery, 1);
});
