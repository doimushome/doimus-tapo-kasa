const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-tapo-thermostat-test-"));
process.env.DOIMUS_DATA = dataDir;

const plugin = require("../index.js");
plugin.__test.setLog(() => {});

async function withCommandHandler(fn) {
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
  await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    return await fn(api);
  } finally {
    plugin.stop();
  }
}

function hubState(frostProtectionOn, calls) {
  return {
    device: {
      deviceType: "thermostat",
      uniqueId: "trv-child-1",
      currentTemp: 16.3,
      targetTemp: 17.5,
      frostProtectionOn,
    },
    tapoConnect: {
      async setTempOn(...args) {
        calls.push(args);
      },
    },
  };
}

test("a setpoint write leaves the valve's frost state alone", async () => {
  await withCommandHandler(async (api) => {
    const did = "trv-on";
    const calls = [];
    plugin.__test.setHubDevice(did, hubState(false, calls));
    await api.commandHandler(did, "target_temp", 18.5);
    assert.deepEqual(calls, [[18.5, true, "trv-child-1"]]);
    plugin.__test.setHubDevice(did, undefined);
  });
});

test("a setpoint write never silently takes a frosted valve out of frost", async () => {
  await withCommandHandler(async (api) => {
    const did = "trv-frost";
    const calls = [];
    plugin.__test.setHubDevice(did, hubState(true, calls));
    await api.commandHandler(did, "target_temp", 18.5);
    assert.deepEqual(calls, [[18.5, false, "trv-child-1"]]);
    plugin.__test.setHubDevice(did, undefined);
  });
});

test("a mode change is remembered for the next setpoint write", async () => {
  await withCommandHandler(async (api) => {
    const did = "trv-mode";
    const calls = [];
    const state = hubState(true, calls);
    plugin.__test.setHubDevice(did, state);

    await api.commandHandler(did, "heating_state", 1);
    await api.commandHandler(did, "target_temp", 18.5);
    assert.deepEqual(calls, [
      [17.5, 1, "trv-child-1"],
      [18.5, true, "trv-child-1"],
    ]);

    calls.length = 0;
    await api.commandHandler(did, "heating_state", 0);
    await api.commandHandler(did, "target_temp", 19);
    assert.deepEqual(calls, [
      [18.5, 0, "trv-child-1"],
      [19, false, "trv-child-1"],
    ]);
    plugin.__test.setHubDevice(did, undefined);
  });
});
