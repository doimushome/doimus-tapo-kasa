// SPDX-License-Identifier: Apache-2.0
//
// Ported from homebridge-kasa-hub (Apache-2.0) — https://github.com/zmx264/homebridge-kasa-hub
// Modified for Doimus: The connect module was adapted to the Doimus plugin lifecycle and the modern tapo-connect key handshake.
// KLAP (v1/v2) support added for hubs whose firmware (encrypt_type=KLAP) no longer
// accepts the legacy AES handshake.
//
// Full attribution and the upstream licence text: see NOTICE.

const crypto = require("crypto");
const http = require("http");
const { createHash, createCipheriv, createDecipheriv, generateKeyPairSync } = crypto;

function aesEncrypt(plaintext, key, iv) {
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  let encrypted = cipher.update(plaintext, "utf8", "hex");
  encrypted += cipher.final("hex");
  return Buffer.from(encrypted, "hex");
}

function aesDecrypt(encrypted, key, iv) {
  const decipher = createDecipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

function generateKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKey, privateKey };
}

function extractPublicKey(pem) {
  const lines = pem.split("\n");
  const keyData = lines.filter((l) => !l.startsWith("-----") && l.trim()).join("");
  return Buffer.from(keyData, "base64");
}

function checkError(responseData) {
  const errorCode = responseData?.error_code;
  if (errorCode) {
    switch (errorCode) {
      case -1010:
        throw new Error("Invalid public key length");
      case -1012:
        throw new Error("Invalid terminal UUID");
      case -1501:
        throw new Error("Invalid request or credentials");
      case -1002:
        throw new Error("Incorrect request");
      case -1003:
      case 1003:
        throw new Error("JSON format error");
      case -20601:
        throw new Error("Incorrect email or password");
      case -20675:
        throw new Error("Cloud token expired or invalid");
      case 9999:
        throw new Error("Device token expired or invalid");
      default:
        throw new Error(`Unexpected Error Code: ${errorCode} (${responseData?.msg})`);
    }
  }
}

async function postJson(url, body, { timeout, headers } = {}) {
  const response = await fetch(url, {
    method: "post",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) {
    throw new Error(`Request failed with status code ${response.status}`);
  }
  return { data: await response.json(), headers: response.headers };
}

// Binary POST using http module (fetch/undici mishandles the raw body for these hubs)
function postBinary(host, path, body, { timeout = 20000, cookies } = {}) {
  return new Promise((resolve, reject) => {
    const h = { "Content-Length": body.length };
    if (cookies) h["Cookie"] = cookies;
    const req = http.request(
      { hostname: host, port: 80, path, method: "POST", headers: h, timeout },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const setCookie = res.headers["set-cookie"];
          resolve({ status: res.statusCode, body: buf, setCookie: Array.isArray(setCookie) ? setCookie[0] : setCookie });
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(new Error("timeout")); });
    req.write(body);
    req.end();
  });
}

// ── KLAP helpers ────────────────────────────────────────────────────────

function md5(buf) { return createHash("md5").update(buf).digest(); }
function sha1(buf) { return createHash("sha1").update(buf).digest(); }
function sha256(buf) { return createHash("sha256").update(buf).digest(); }

function klapAuthHashV2(username, password) {
  return sha256(Buffer.concat([sha1(Buffer.from(username)), sha1(Buffer.from(password))]));
}
function klapAuthHashV1(username, password) {
  return md5(Buffer.concat([md5(Buffer.from(username)), md5(Buffer.from(password))]));
}

class KlapSession {
  constructor(localSeed, remoteSeed, authHash) {
    this.localSeed = localSeed;
    this.remoteSeed = remoteSeed;
    this.authHash = authHash;
    this.key = sha256(Buffer.concat([Buffer.from("lsk"), localSeed, remoteSeed, authHash])).subarray(0, 16);
    const ivFull = sha256(Buffer.concat([Buffer.from("iv"), localSeed, remoteSeed, authHash]));
    this.ivBase = ivFull.subarray(0, 12);
    this.seq = ivFull.subarray(12, 16).readInt32BE(0);
    this.sig = sha256(Buffer.concat([Buffer.from("ldk"), localSeed, remoteSeed, authHash])).subarray(0, 28);
  }

  _generateCipher() {
    const seqBuf = Buffer.alloc(4);
    seqBuf.writeInt32BE(this.seq, 0);
    const iv = Buffer.concat([this.ivBase, seqBuf]);
    this._cipher = createCipheriv("aes-128-cbc", this.key, iv);
    this._cipher.setAutoPadding(false);
    this._decipher = createDecipheriv("aes-128-cbc", this.key, iv);
    this._decipher.setAutoPadding(false);
  }

  encrypt(msg) {
    this.seq += 1;
    this._generateCipher();
    const msgBuf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg, "utf8");
    const blockSize = 16;
    const padLen = blockSize - (msgBuf.length % blockSize);
    const padded = Buffer.concat([msgBuf, Buffer.alloc(padLen, padLen)]);
    let ct = this._cipher.update(padded);
    ct = Buffer.concat([ct, this._cipher.final()]);
    const seqBuf = Buffer.alloc(4);
    seqBuf.writeInt32BE(this.seq, 0);
    const signature = sha256(Buffer.concat([this.sig, seqBuf, ct]));
    return { payload: Buffer.concat([signature, ct]), seq: this.seq };
  }

  decrypt(msg) {
    const ct = msg.subarray(32);
    this._generateCipher();
    let dp = this._decipher.update(ct);
    dp = Buffer.concat([dp, this._decipher.final()]);
    const padLen = dp[dp.length - 1];
    const plaintext = dp.subarray(0, dp.length - padLen);
    return plaintext.toString("utf8");
  }
}

class TapoConnect {
  constructor(log, email, password, deviceIp) {
    this.log = log;
    this.email = email;
    this.password = password;
    this.deviceIp = deviceIp;
    this.sessionCookie = undefined;
    this.deviceKey = {};
    this.token = undefined;
    this.CONNECT_TIMEOUT = 20000;
    this.useKlap = false;
    this.klapSession = null;
    this.klapAuthHash = null;
  }

  // ── Legacy AES protocol ──────────────────────────────────────────────

  async handshakePassThrough() {
    const { publicKey, privateKey } = generateKeyPair();
    const publicKeyBuf = extractPublicKey(publicKey);

    const handshakeRequest = {
      method: "handshake",
      params: { key: publicKeyBuf.toString("base64") },
    };

    let data, headers;
    try {
      const r = await postJson(
        `http://${this.deviceIp}/app`,
        handshakeRequest,
        { timeout: this.CONNECT_TIMEOUT },
      );
      data = r.data; headers = r.headers;
    } catch (e) {
      this.log("debug", `Legacy handshake error: ${e.message}`);
      this.useKlap = true;
      return this.klapHandshake();
    }

    if (data?.error_code === 1003 || data?.error_code === -1003) {
      this.log("debug", "Legacy handshake rejected (1003) — switching to KLAP");
      this.useKlap = true;
      return this.klapHandshake();
    }

    checkError(data);

    const setCookieHeader = headers.get("set-cookie");
    if (setCookieHeader) {
      this.sessionCookie = setCookieHeader.substring(0, setCookieHeader.indexOf(";"));
    }

    const deviceKeyBuf = Buffer.from(data.result.key, "base64");
    this.deviceKey.key = deviceKeyBuf.subarray(0, 16);
    this.deviceKey.iv = deviceKeyBuf.subarray(16, 32);
  }

  async loginPassThrough() {
    if (this.useKlap) return;

    const loginDeviceRequest = {
      method: "login_device",
      params: {
        username: createHash("sha1").update(this.email, "utf8").digest().toString("base64"),
        password: Buffer.from(this.password).toString("base64"),
      },
      requestTimeMils: 0,
    };

    const loginDeviceResponse = await this.send(loginDeviceRequest);
    this.token = loginDeviceResponse.token;
  }

  async send(deviceRequest) {
    if (this.useKlap) return this.klapSend(deviceRequest);

    const encryptedRequest = aesEncrypt(JSON.stringify(deviceRequest), this.deviceKey.key, this.deviceKey.iv);
    const securePassthroughRequest = {
      method: "securePassthrough",
      params: { request: encryptedRequest.toString("base64") },
    };

    const { data } = await postJson(
      `http://${this.deviceIp}/app?token=${this.token}`,
      securePassthroughRequest,
      {
        timeout: this.CONNECT_TIMEOUT,
        headers: this.sessionCookie ? { Cookie: this.sessionCookie } : undefined,
      },
    );

    checkError(data);

    const decryptedResponse = JSON.parse(
      aesDecrypt(
        Buffer.from(data.result.response, "base64"),
        this.deviceKey.key,
        this.deviceKey.iv,
      ).toString("utf8"),
    );
    checkError(decryptedResponse);

    return decryptedResponse.result;
  }

  async login() {
    await this.handshakePassThrough();
    await this.loginPassThrough();
  }

  // ── KLAP protocol ───────────────────────────────────────────────────

  async klapHandshake() {
    this.useKlap = true;
    this.log("debug", "Starting KLAP handshake...");

    const localSeed = crypto.randomBytes(16);

    const h1Res = await postBinary(this.deviceIp, "/app/handshake1", localSeed, { timeout: this.CONNECT_TIMEOUT });
    if (h1Res.status !== 200) throw new Error(`KLAP handshake1 HTTP ${h1Res.status}`);
    const h1Buf = h1Res.body;
    if (h1Buf.length < 48) throw new Error(`KLAP handshake1 short response: ${h1Buf.length} bytes`);

    const remoteSeed = h1Buf.subarray(0, 16);
    const serverHash = h1Buf.subarray(16);

    if (h1Res.setCookie) {
      this.sessionCookie = h1Res.setCookie.split(";")[0];
    }

    // Candidate credentials
    const candidates = [
      { username: this.email, password: this.password, label: "user" },
      { username: "", password: "", label: "blank" },
    ];

    // Try v2 first, then v1
    const tryVersion = (isV2) => {
      const authFn = isV2 ? klapAuthHashV2 : klapAuthHashV1;
      const seedFn = isV2
        ? (ls, rs, ah) => sha256(Buffer.concat([ls, rs, ah]))
        : (ls, rs, ah) => sha256(Buffer.concat([ls, ah]));
      for (const cand of candidates) {
        const ah = authFn(cand.username, cand.password);
        const computed = seedFn(localSeed, remoteSeed, ah);
        if (computed.equals(serverHash)) {
          return { authHash: ah, label: cand.label, isV2 };
        }
      }
      return null;
    };

    let result = tryVersion(true);
    if (!result) result = tryVersion(false);
    if (!result) {
      throw new Error("KLAP handshake1: no matching auth hash (check credentials)");
    }

    this.klapAuthHash = result.authHash;
    this.log("debug", `KLAP handshake1 matched credentials: ${result.label} (${result.isV2 ? "v2" : "v1"})`);

    const handshake2Hash = result.isV2
      ? sha256(Buffer.concat([remoteSeed, localSeed, result.authHash]))
      : sha256(Buffer.concat([remoteSeed, result.authHash]));

    const h2Res = await postBinary(this.deviceIp, "/app/handshake2", handshake2Hash, {
      timeout: this.CONNECT_TIMEOUT,
      cookies: this.sessionCookie,
    });
    if (h2Res.status !== 200) {
      throw new Error(`KLAP handshake2 failed: HTTP ${h2Res.status}`);
    }

    this.klapSession = new KlapSession(localSeed, remoteSeed, result.authHash);
    this.log("debug", "KLAP handshake complete");
  }

  async klapSend(deviceRequest) {
    if (!this.klapSession) await this.klapHandshake();

    const reqStr = JSON.stringify(deviceRequest);
    const { payload, seq } = this.klapSession.encrypt(reqStr);

    const res = await postBinary(this.deviceIp, `/app/request?seq=${seq}`, payload, {
      timeout: this.CONNECT_TIMEOUT,
      cookies: this.sessionCookie,
    });
    if (res.status !== 200) throw new Error(`KLAP request failed: HTTP ${res.status}`);

    const respBuf = res.body;
    const decrypted = this.klapSession.decrypt(respBuf);
    const json = JSON.parse(decrypted);
    checkError(json);
    return json.result;
  }

  // ── Shared methods ───────────────────────────────────────────────────

  static getControlChild(deviceId, request) {
    return {
      method: "control_child",
      params: {
        device_id: deviceId,
        requestData: {
          method: "multipleRequest",
          params: { requests: [request] },
        },
      },
    };
  }

  async getChildDeviceList(startIndex = 0) {
    const request = {
      method: "get_child_device_list",
      params: { start_index: startIndex },
    };
    return await this.send(request);
  }

  async getChildTriggerLogs(deviceId) {
    const req = TapoConnect.getControlChild(deviceId, {
      method: "get_trigger_logs",
      params: { start_id: 0, page_size: 1 },
    });
    return await this.send(req);
  }

  async setTempOn(targetTemp, on, deviceId) {
    const cmdRequest = TapoConnect.getControlChild(deviceId, {
      method: "set_device_info",
      params: {
        frost_protection_on: !on,
        target_temp: targetTemp,
        temp_unit: "celsius",
      },
    });
    return await this.send(cmdRequest);
  }

  static parseDevices(devices, tapoConnect, log) {
    const deviceList = [];
    for (const device of devices.child_device_list ?? []) {
      if (device.status !== "online") continue;

      let deviceType = null;
      log?.("debug", `Found device ${device.device_id} category=${device.category}`);

      switch (device.category) {
        case "subg.trigger.temp-hmdt-sensor":
          deviceType = "temperature_humidity_sensor";
          break;
        case "subg.trigger.temp-sensor":
          deviceType = "temperature_sensor";
          break;
        case "subg.trigger.hmdt-sensor":
          deviceType = "humidity_sensor";
          break;
        case "subg.trv":
          deviceType = "thermostat";
          break;
        case "subg.trigger.contact-sensor":
          deviceType = "contact_sensor";
          break;
        case "subg.trigger.water-leak-sensor":
          deviceType = "leak_sensor";
          break;
        case "subg.trigger.motion-sensor":
          deviceType = "motion_sensor";
          break;
      }

      if (deviceType === null) {
        try {
          const nickname = device.nickname ? Buffer.from(device.nickname, "base64").toString() : "unknown";
          log?.("debug", `Skipping unsupported device ${device.device_id} (${nickname}) category=${device.category}`);
        } catch {
          // ignore decode errors
        }
        continue;
      }

      const nickname = device.nickname ? Buffer.from(device.nickname, "base64").toString() : "unknown";

      deviceList.push({
        tapoConnect,
        name: nickname,
        uniqueId: device.device_id,
        model: device.model,
        deviceType,
        currentTemp: device.current_temp,
        currentHumidity: device.current_humidity,
        targetTemp: device.target_temp,
        frostProtectionOn: device.frost_protection_on,
        minControlTemp: device.min_control_temp,
        maxControlTemp: device.max_control_temp,
        atLowBattery: device.at_low_battery,
        contactOpen:
          typeof device.open === "boolean" ? device.open :
          device.open === 1 || device.open === "1" ? true :
          device.open === 0 || device.open === "0" ? false : undefined,
        leakDetected:
          typeof device.water_leak_status === "string" ? device.water_leak_status.toLowerCase() === "water_leak" :
          typeof device.in_alarm === "boolean" ? device.in_alarm : undefined,
        motionDetected: typeof device.detected === "boolean" ? device.detected : undefined,
      });
    }
    return deviceList;
  }
}

module.exports = { TapoConnect, aesDecrypt };