// SPDX-License-Identifier: Apache-2.0 AND ISC
//
// Ported from homebridge-tapo-camera (ISC) — https://github.com/kopiro/homebridge-tapo-camera
// Copyright (c) 2020 Andreas Bauer
// Modified for Doimus: The HomeKit camera accessory layer was replaced by the Doimus native plugin API. The login, stok refresh, encryption and snapshot methods were adapted to the Doimus plugin lifecycle.
//
// Full attribution and the upstream licence text: see NOTICE.

const crypto = require("crypto");
const EventEmitter = require("events");

const ERROR_CODES_MAP = {
  "-40401": "Invalid stok value",
  "-40209": "Invalid login credentials",
  "-40413": "Invalid device confirm",
};

// Request fragments shared by the individual getters and the combined
// wake-check request, so one awake camera cycle is one HTTP round trip.
const STATUS_REQUESTS = [
  {
    method: "getAlertConfig",
    params: { msg_alarm: { name: "chn1_msg_alarm_info" } },
  },
  {
    method: "getLensMaskConfig",
    params: { lens_mask: { name: "lens_mask_info" } },
  },
  {
    method: "getMsgPushConfig",
    params: { msg_push: { name: "chn1_msg_push_info" } },
  },
  {
    method: "getDetectionConfig",
    params: { motion_detection: { name: "motion_det" } },
  },
  { method: "getLedStatus", params: { led: { name: "config" } } },
];
const BATTERY_INFO_REQUEST = {
  method: "getBatteryInfo",
  params: { battery_info: { name: ["battery_info"] } },
};
const BASIC_INFO_REQUEST = {
  method: "getDeviceInfo",
  params: { device_info: { name: ["basic_info"] } },
};
const CLOCK_REQUEST = {
  method: "getClockStatus",
  params: { system: { name: "clock_status" } },
};

// The cloud password hashed the way the camera asks for it: MD5 (or SHA-256
// on newer firmware), upper-case hex.
function hashPassword(password, method) {
  return crypto
    .createHash(method)
    .update(password)
    .digest("hex")
    .toUpperCase();
}

class TapoCameraClient {
  constructor(log, config) {
    this.log = log;
    this.config = config;
    this.cnonce = crypto.randomBytes(8).toString("hex").toUpperCase();
    this.hashedPassword = hashPassword(config.password, "md5");
    this.hashedSha256Password = hashPassword(config.password, "sha256");
    this.passwordEncryptionMethod = null;
    this.isSecureConnectionValue = null;
    this.stok = undefined;
    this.lsk = undefined;
    this.ivb = undefined;
    this.seq = undefined;
    this.stokPromise = null;
    this.pendingAPIRequests = new Map();
    this.MAX_LOGIN_RETRIES = 2;
    this.onvifEvents = null;
    this.lastMotionValue = false;
    this.httpsAgent = null;
    this.SERVICE_MAP = {
      eyes: (value) => ({
        method: "setLensMaskConfig",
        params: {
          lens_mask: {
            lens_mask_info: { enabled: value ? "off" : "on" },
          },
        },
      }),
      alarm: (value) => ({
        method: "setAlertConfig",
        params: {
          msg_alarm: {
            chn1_msg_alarm_info: { enabled: value ? "on" : "off" },
          },
        },
      }),
      notifications: (value) => ({
        method: "setMsgPushConfig",
        params: {
          msg_push: {
            chn1_msg_push_info: {
              notification_enabled: value ? "on" : "off",
              rich_notification_enabled: value ? "on" : "off",
            },
          },
        },
      }),
      motionDetection: (value) => ({
        method: "setDetectionConfig",
        params: {
          motion_detection: {
            motion_det: { enabled: value ? "on" : "off" },
          },
        },
      }),
      led: (value) => ({
        method: "setLedStatus",
        params: {
          led: {
            config: { enabled: value ? "on" : "off" },
          },
        },
      }),
    };
  }

  async getEventEmitter() {
    if (this.onvifEvents) {
      return this.onvifEvents;
    }

    const { Cam } = require("onvif");

    return new Promise((resolve, reject) => {
      const device = new Cam(
        {
          hostname: this.config.ipAddress,
          username: this.config.streamUser,
          password: this.config.streamPassword,
          port: 2020,
        },
        (err) => {
          if (err) return reject(err);
          this.onvifEvents = new EventEmitter();

          device.on("event", (event) => {
            const topic = event?.topic?._ ?? "";
            const value = event?.message?.message?.data?.simpleItem?.$?.Value;
            if (topic.match(/RuleEngine\/CellMotionDetector\/Motion$/)) {
              const motion = value === true || value === "true" || value === "1" || value === 1;
              if (motion !== this.lastMotionValue) {
                this.lastMotionValue = motion;
                this.onvifEvents.emit("motion", this.lastMotionValue);
              }
            }
            if (topic.match(/RuleEngine\/FieldDetector\/Field$/)) {
              this.onvifEvents.emit("doorbell", value === true || value === "true" || value === "1" || value === 1);
            }
          });

          resolve(this.onvifEvents);
        },
      );
    });
  }

  getUsername() {
    return this.config.username || "admin";
  }

  static getHeaders(ipAddress) {
    return {
      Host: `https://${ipAddress}`,
      Referer: `https://${ipAddress}`,
      Accept: "application/json",
      "Accept-Encoding": "gzip, deflate",
      "User-Agent": "Tapo CameraClient Android",
      Connection: "close",
      requestByApp: "true",
      "Content-Type": "application/json; charset=UTF-8",
    };
  }

  getHashedPassword() {
    if (this.passwordEncryptionMethod === "md5") {
      return this.hashedPassword;
    } else if (this.passwordEncryptionMethod === "sha256") {
      return this.hashedSha256Password;
    } else {
      throw new Error("Unknown password encryption method");
    }
  }

  async fetch(url, data) {
    const https = require("https");
    // One agent per client, reused for its lifetime. Rebuilding it on every
    // request forced a fresh TLS context per poll; a shared agent lets Node
    // pool/reuse the connection state instead.
    if (!this.httpsAgent) {
      this.httpsAgent = new https.Agent({
        keepAlive: true,
        rejectUnauthorized: false,
        // Old Tapo cameras need TLSv1-era CBC ciphers; newer ones negotiate
        // modern suites. List the old ones first, keep the rest available.
        ciphers:
          "AES256-SHA:AES128-SHA:AES128-GCM-SHA256:AES256-GCM-SHA384:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384",
        secureOptions:
          require("constants").SSL_OP_ALL |
          require("constants").SSL_OP_NO_SSLv3,
      });
    }

    const headers = {
      ...TapoCameraClient.getHeaders(this.config.ipAddress),
      ...(data?.headers || {}),
    };
    const body = data?.body;
    if (body && !headers["Content-Length"] && !headers["content-length"]) {
      headers["Content-Length"] = Buffer.byteLength(body);
    }

    // Generous timeout: battery cameras wake slowly and may take >5s to
    // answer the HTTPS control API right after a TDP discovery probe.
    const TIMEOUT_MS = 15000;

    return await new Promise((resolve, reject) => {
      const req = https.request(
        url,
        { method: "POST", headers, agent: this.httpsAgent, timeout: TIMEOUT_MS },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed = null;
            if (text) {
              try {
                parsed = JSON.parse(text);
              } catch (_) {
                parsed = text;
              }
            }
            resolve({
              data: parsed,
              status: res.statusCode,
              statusText: res.statusMessage,
              headers: res.headers,
            });
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.on("timeout", () => {
        req.destroy(new Error("Request timed out"));
      });
      if (body) req.write(body);
      req.end();
    });
  }

  generateEncryptionToken(tokenType, nonce) {
    const hashedKey = crypto
      .createHash("sha256")
      .update(this.cnonce + this.getHashedPassword() + nonce)
      .digest("hex")
      .toUpperCase();
    return crypto
      .createHash("sha256")
      .update(tokenType + this.cnonce + nonce + hashedKey)
      .digest()
      .slice(0, 16);
  }

  validateDeviceConfirm(nonce, deviceConfirm) {
    this.passwordEncryptionMethod = null;

    const hashedNoncesWithSHA256 = crypto
      .createHash("sha256")
      .update(this.cnonce + this.hashedSha256Password + nonce)
      .digest("hex")
      .toUpperCase();
    if (deviceConfirm === hashedNoncesWithSHA256 + nonce + this.cnonce) {
      this.passwordEncryptionMethod = "sha256";
      return true;
    }

    const hashedNoncesWithMD5 = crypto
      .createHash("md5")
      .update(this.cnonce + this.hashedPassword + nonce)
      .digest("hex")
      .toUpperCase();
    if (deviceConfirm === hashedNoncesWithMD5 + nonce + this.cnonce) {
      this.passwordEncryptionMethod = "md5";
      return true;
    }

    return this.passwordEncryptionMethod !== null;
  }

  async refreshStok(loginRetryCount = 0) {
    this.log("debug", "refreshStok: Refreshing stok...");

    const isSecureConnection = await this.isSecureConnection();

    let fetchParams;
    if (isSecureConnection) {
      fetchParams = {
        body: JSON.stringify({
          method: "login",
          params: {
            cnonce: this.cnonce,
            encrypt_type: "3",
            username: this.getUsername(),
          },
        }),
      };
    } else {
      fetchParams = {
        body: JSON.stringify({
          method: "login",
          params: {
            username: this.getUsername(),
            password: this.hashedPassword,
            hashed: true,
          },
        }),
      };
    }

    const responseLogin = await this.fetch(
      `https://${this.config.ipAddress}`,
      fetchParams,
    );
    const responseLoginData = responseLogin.data;

    if (!responseLoginData) {
      throw new Error("Empty response login data");
    }

    if (
      responseLogin.status === 401 &&
      responseLoginData.result?.data?.code === -40411
    ) {
      throw new Error("Invalid credentials");
    }

    let response, responseData;

    if (isSecureConnection) {
      const nonce = responseLoginData.result?.data?.nonce;
      const deviceConfirm = responseLoginData.result?.data?.device_confirm;

      if (
        nonce &&
        deviceConfirm &&
        this.validateDeviceConfirm(nonce, deviceConfirm)
      ) {
        const digestPasswd = crypto
          .createHash("sha256")
          .update(this.getHashedPassword() + this.cnonce + nonce)
          .digest("hex")
          .toUpperCase();

        const digestPasswdFull = `${digestPasswd}${this.cnonce}${nonce}`;

        response = await this.fetch(`https://${this.config.ipAddress}`, {
          body: JSON.stringify({
            method: "login",
            params: {
              cnonce: this.cnonce,
              encrypt_type: "3",
              digest_passwd: digestPasswdFull,
              username: this.getUsername(),
            },
          }),
        });

        responseData = response.data;

        if (responseData.result?.start_seq) {
          if (responseData.result?.user_group !== "root") {
            throw new Error("Incorrect user_group detected");
          }

          this.lsk = this.generateEncryptionToken("lsk", nonce);
          this.ivb = this.generateEncryptionToken("ivb", nonce);
          this.seq = responseData.result.start_seq;
        }
      } else {
        if (
          responseLoginData.error_code === -40413 &&
          loginRetryCount < this.MAX_LOGIN_RETRIES
        ) {
          return this.refreshStok(loginRetryCount + 1);
        }
        throw new Error("Invalid device confirm");
      }
    } else {
      this.passwordEncryptionMethod = "md5";
      response = responseLogin;
      responseData = responseLoginData;
    }

    if (
      responseData.result?.data?.sec_left &&
      responseData.result.data.sec_left > 0
    ) {
      throw new Error(
        `Temporary Suspension: Try again in ${responseData.result.data.sec_left} seconds`,
      );
    }

    if (responseData?.result?.stok) {
      this.stok = responseData.result.stok;
      return;
    }

    if (
      responseData?.error_code === -40413 &&
      loginRetryCount < this.MAX_LOGIN_RETRIES
    ) {
      return this.refreshStok(loginRetryCount + 1);
    }

    throw new Error("Invalid authentication data");
  }

  async isSecureConnection() {
    if (this.isSecureConnectionValue === null) {
      const response = await this.fetch(`https://${this.config.ipAddress}`, {
        body: JSON.stringify({
          method: "login",
          params: {
            encrypt_type: "3",
            username: this.getUsername(),
          },
        }),
      });
      const responseData = response.data;

      this.isSecureConnectionValue =
        responseData?.error_code == -40413 &&
        String(responseData.result?.data?.encrypt_type || "").includes("3");
    }

    return this.isSecureConnectionValue;
  }

  async getStok(loginRetryCount = 0) {
    if (this.stok) {
      return this.stok;
    }

    if (!this.stokPromise) {
      this.stokPromise = this.refreshStok(loginRetryCount);
    }

    try {
      await this.stokPromise;
      if (!this.stok) {
        throw new Error("STOK not found");
      }
      return this.stok;
    } finally {
      this.stokPromise = null;
    }
  }

  encryptRequest(request) {
    // Node pads with PKCS7 automatically, so no manual padding is needed.
    const cipher = crypto.createCipheriv("aes-128-cbc", this.lsk, this.ivb);
    let ctBytes = cipher.update(request, "utf8", "hex");
    ctBytes += cipher.final("hex");
    return Buffer.from(ctBytes, "hex");
  }

  decryptResponse(response) {
    // Node's decipher strips PKCS7 padding automatically on final(); the
    // legacy manual unpadding below it used to throw "Invalid padding" on
    // already-unpadded output. Rely on Node's default unpadding instead.
    const decipher = crypto.createDecipheriv("aes-128-cbc", this.lsk, this.ivb);
    let decrypted = decipher.update(response, "base64", "utf8");
    decrypted += decipher.final("utf8");
    return decrypted;
  }

  getTapoTag(request) {
    const tag = crypto
      .createHash("sha256")
      .update(this.getHashedPassword() + this.cnonce)
      .digest("hex")
      .toUpperCase();
    return crypto
      .createHash("sha256")
      .update(tag + JSON.stringify(request) + this.seq.toString())
      .digest("hex")
      .toUpperCase();
  }

  async apiRequest(req, loginRetryCount = 0) {
    const reqJson = JSON.stringify(req);

    if (this.pendingAPIRequests.has(reqJson)) {
      return this.pendingAPIRequests.get(reqJson);
    }

    const promise = (async () => {
      try {
        const isSecureConnection = await this.isSecureConnection();
        const token = await this.getStok(loginRetryCount);
        const url = `https://${this.config.ipAddress}/stok=${token}/ds`;

        let fetchParams;

        if (this.seq && isSecureConnection) {
          const encryptedRequest = {
            method: "securePassthrough",
            params: {
              request: this.encryptRequest(JSON.stringify(req)).toString(
                "base64",
              ),
            },
          };
          fetchParams = {
            body: JSON.stringify(encryptedRequest),
            headers: {
              ...TapoCameraClient.getHeaders(this.config.ipAddress),
              Tapo_tag: this.getTapoTag(encryptedRequest),
              Seq: this.seq.toString(),
            },
          };
          this.seq += 1;
        } else {
          fetchParams = { body: JSON.stringify(req) };
        }

        const response = await this.fetch(url, fetchParams);
        let responseData;

        if (isSecureConnection) {
          const encryptedResponse = response.data;
          if (encryptedResponse?.result?.response) {
            const decryptedResponse = this.decryptResponse(
              encryptedResponse.result.response,
            );
            responseData = JSON.parse(decryptedResponse);
          }
        } else {
          responseData = response.data;
        }

        if (isSecureConnection && response.status === 500) {
          this.stok = undefined;
        }

        if (responseData && responseData.error_code !== 0) {
          const errorCode = String(responseData.error_code);
          const errorMessage = ERROR_CODES_MAP[errorCode] || "Unknown error";
          this.log(
            "debug",
            `API request failed with error code ${errorCode}: ${errorMessage}`,
          );
        }

        if (
          !responseData ||
          responseData.error_code === -40401 ||
          responseData.error_code === -1
        ) {
          this.stok = undefined;
          return this.apiRequest(req, loginRetryCount + 1);
        }

        return responseData;
      } finally {
        this.pendingAPIRequests.delete(reqJson);
      }
    })();

    this.pendingAPIRequests.set(reqJson, promise);
    return promise;
  }

  async setStatus(service, value) {
    const request = this.SERVICE_MAP[service](value);
    const responseData = await this.apiRequest({
      method: "multipleRequest",
      params: {
        requests: [request],
      },
    });

    if (responseData.error_code !== 0) {
      throw new Error(`Failed to perform ${service} action`);
    }

    const method = request.method;
    const operation = responseData.result.responses.find(
      (e) => e.method === method,
    );
    if (operation?.error_code !== 0) {
      throw new Error(`Failed to perform ${service} action`);
    }

    return operation.result;
  }

  // The camera's own recorded detections in [startTime, endTime] (Unix seconds).
  // A battery camera can be woken by any packet delivered to its sleeping WiFi
  // radio (including our own reachability probe), so a reachability edge alone
  // is not evidence of motion — the camera's detection list is.
  async searchDetectionList(startTime, endTime) {
    const responseData = await this.apiRequest({
      method: "multipleRequest",
      params: {
        requests: [
          {
            method: "searchDetectionList",
            params: {
              playback: {
                search_detection_list: {
                  start_index: 0,
                  channel: 0,
                  start_time: startTime,
                  end_time: endTime,
                  end_index: 999,
                },
              },
            },
          },
        ],
      },
    });
    const op = responseData.result?.responses?.[0];
    if (op?.error_code !== 0) {
      throw new Error(
        `searchDetectionList failed (${op?.error_code ?? responseData.error_code})`,
      );
    }
    const list = op?.result?.playback?.search_detection_list;
    return Array.isArray(list) ? list : [];
  }

  // The camera's own Unix timestamp (seconds), for turning a host-time event
  // window into the camera's clock. Returns null when the camera does not
  // report it.
  async getClockSeconds() {
    const responseData = await this.apiRequest({
      method: "multipleRequest",
      params: {
        requests: [
          {
            method: "getClockStatus",
            params: { system: { name: "clock_status" } },
          },
        ],
      },
    });
    const seconds =
      responseData.result?.responses?.[0]?.result?.system?.clock_status
        ?.seconds_from_1970;
    return Number.isFinite(seconds) ? seconds : null;
  }

  async getBasicInfo() {
    const responseData = await this.apiRequest({
      method: "multipleRequest",
      params: {
        requests: [
          {
            method: "getDeviceInfo",
            params: {
              device_info: { name: ["basic_info"] },
            },
          },
        ],
      },
    });

    const info = responseData.result.responses[0];
    return info.result.device_info.basic_info;
  }

  async getSnapshot() {
    const responseData = await this.apiRequest({
      method: "multipleRequest",
      params: {
        requests: [{ method: "getSnapshot", params: { name: ["snapshot"] } }],
      },
    });
    const op = responseData.result?.responses?.[0];
    if (op?.result?.snapshot) {
      return Buffer.from(op.result.snapshot, "base64");
    }
    return null;
  }

  async getBatteryInfo() {
    try {
      const responseData = await this.apiRequest({
        method: "multipleRequest",
        params: {
          requests: [
            {
              method: "getBatteryInfo",
              params: { battery_info: { name: ["battery_info"] } },
            },
          ],
        },
      });
      const op = responseData.result?.responses?.[0];
      if (op?.error_code === 0 && op?.result?.battery_info) {
        return {
          percent:
            op.result.battery_info.battery_percent ??
            op.result.battery_info.percent,
          low:
            (op.result.battery_info.battery_percent ??
              op.result.battery_info.percent ??
              100) <= 20,
        };
      }
    } catch (_) {
      // Dedicated battery endpoint not available — fall through to basic_info.
    }
    // Battery cameras (C4xx/D2xx) carry the level in basic_info instead of
    // exposing a battery endpoint: getBatteryInfo answers -40210 there while
    // basic_info reports battery_percent + low_battery directly.
    try {
      const info = await this.getBasicInfo();
      const percent = info?.battery_percent;
      if (typeof percent === "number") {
        const low =
          typeof info?.low_battery === "boolean"
            ? info.low_battery
            : percent <= 20;
        return { percent, low };
      }
    } catch (_) {
      // Battery info endpoint not available — camera is likely mains-powered
    }
    return null;
  }

  async getDeviceType() {
    try {
      const info = await this.getBasicInfo();
      const model = (info?.device_model || info?.model || "").toLowerCase();
      // Detect doorbell cameras by model prefix
      if (/^(d230|d235|d210|d130)/i.test(model)) {
        return "doorbell";
      }
      return "camera";
    } catch (_) {
      return "camera";
    }
  }

  statusFromOperations(operations) {
    const ops = Array.isArray(operations) ? operations : [];
    const find = (method) => ops.find((r) => r.method === method);
    const alert = find("getAlertConfig");
    const lensMask = find("getLensMaskConfig");
    const notifications = find("getMsgPushConfig");
    const motionDetection = find("getDetectionConfig");
    const led = find("getLedStatus");

    return {
      alarm: alert?.result?.msg_alarm?.chn1_msg_alarm_info
        ? alert.result.msg_alarm.chn1_msg_alarm_info.enabled === "on"
        : undefined,
      eyes: lensMask?.result?.lens_mask?.lens_mask_info
        ? lensMask.result.lens_mask.lens_mask_info.enabled === "off"
        : undefined,
      notifications: notifications?.result?.msg_push?.chn1_msg_push_info
        ? notifications.result.msg_push.chn1_msg_push_info
            .notification_enabled === "on"
        : undefined,
      motionDetection: motionDetection?.result?.motion_detection?.motion_det
        ? motionDetection.result.motion_detection.motion_det.enabled === "on"
        : undefined,
      led: led?.result?.led?.config
        ? led.result.led.config.enabled === "on"
        : undefined,
    };
  }

  batteryFromOperations(operations) {
    const ops = Array.isArray(operations) ? operations : [];
    const batteryOp = ops.find((o) => o.method === "getBatteryInfo");
    if (batteryOp?.error_code === 0 && batteryOp.result?.battery_info) {
      const info = batteryOp.result.battery_info;
      const percent = info.battery_percent ?? info.percent;
      if (percent != null) {
        return { percent, low: (percent ?? 100) <= 20 };
      }
    }
    const deviceOp = ops.find((o) => o.method === "getDeviceInfo");
    const info = deviceOp?.result?.device_info?.basic_info;
    const percent = info?.battery_percent;
    if (typeof percent === "number") {
      const low =
        typeof info?.low_battery === "boolean"
          ? info.low_battery
          : percent <= 20;
      return { percent, low };
    }
    return null;
  }

  // Everything one battery-camera wake needs, in a single HTTP round trip:
  // toggles, battery, clock and (when a window is given) the detection list.
  // Every extra request extends how long the camera stays awake.
  async getWakeSnapshot({ startTime = null, endTime = null } = {}) {
    const requests = [
      ...STATUS_REQUESTS,
      BATTERY_INFO_REQUEST,
      BASIC_INFO_REQUEST,
      CLOCK_REQUEST,
    ];
    const wantDetections = startTime != null && endTime != null;
    if (wantDetections) {
      requests.push({
        method: "searchDetectionList",
        params: {
          playback: {
            search_detection_list: {
              start_index: 0,
              channel: 0,
              start_time: startTime,
              end_time: endTime,
              end_index: 999,
            },
          },
        },
      });
    }
    const responseData = await this.apiRequest({
      method: "multipleRequest",
      params: { requests },
    });
    const operations = responseData?.result?.responses;
    const ops = Array.isArray(operations) ? operations : [];
    const clockOp = ops.find((o) => o.method === "getClockStatus");
    const clockSeconds = Number.isFinite(
      clockOp?.result?.system?.clock_status?.seconds_from_1970,
    )
      ? clockOp.result.system.clock_status.seconds_from_1970
      : null;
    let detections = null;
    if (wantDetections) {
      const detectionOp = ops.find((o) => o.method === "searchDetectionList");
      if (detectionOp?.error_code === 0) {
        const list = detectionOp?.result?.playback?.search_detection_list;
        detections = Array.isArray(list) ? list : [];
      }
    }
    return {
      status: this.statusFromOperations(ops),
      battery: this.batteryFromOperations(ops),
      clockSeconds,
      detections,
    };
  }

  async getStatus() {
    const responseData = await this.apiRequest({
      method: "multipleRequest",
      params: { requests: STATUS_REQUESTS },
    });
    return this.statusFromOperations(responseData?.result?.responses);
  }
}

module.exports = { TapoCameraClient };
