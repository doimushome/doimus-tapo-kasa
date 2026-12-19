const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-tapo-snapshot-test-"));
process.env.DOIMUS_DATA = dataDir;

const plugin = require("../index.js");
plugin.__test.setLog(() => {});

const DID = "camera-snapshot-test";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

function fakeApi() {
  return {
    mjpeg: [],
    images: [],
    sendMjpegFrame(...args) {
      this.mjpeg.push(args);
    },
    updateDeviceImage(...args) {
      this.images.push(args);
    },
  };
}

function fakeClient() {
  return {
    calls: 0,
    async getSnapshot() {
      this.calls++;
      return JPEG;
    },
  };
}

test("a still snapshot never enters the live MJPEG relay", async () => {
  const api = fakeApi();
  const client = fakeClient();
  await plugin.__test.captureAndStoreSnapshot(DID, { privacyOn: false }, client, api);

  assert.equal(client.calls, 1);
  assert.equal(api.mjpeg.length, 0, "the live stream carries decoded video frames only");
  assert.deepEqual(
    api.images.map(([, key]) => key),
    ["snapshot_latest", "snapshot_live"],
  );
});

test("a masked camera produces no picture at all", async () => {
  const api = fakeApi();
  const client = fakeClient();
  await plugin.__test.captureAndStoreSnapshot(DID, { privacyOn: true }, client, api);

  assert.equal(client.calls, 0, "do not even ask a masked camera for an image");
  assert.equal(api.mjpeg.length, 0);
  assert.equal(api.images.length, 0);
});
