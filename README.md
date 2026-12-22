# doimus-tapo-kasa

Doimus plugin for TP-Link Tapo/Kasa hubs (sensors) and Tapo cameras, including battery models and doorbells.

## Setup

1. Install the plugin from the app (or `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-tapo-kasa", "source": "github", "native": true`).
2. Enter your TP-Link account email and password. Hubs and cameras are discovered automatically — no IP addresses needed.
3. For RTSP streaming, enable Third-Party Compatibility in the Tapo app. Live view works without it over the plugin's P2P relay.

## Config

The only required settings are `hubs.email` and `hubs.password`. Everything else has sensible defaults and is hidden under Advanced.

| Field | Default | What it does |
|---|---|---|
| `hubs.devices` | auto | Hub IP addresses, if you want to set them manually |
| `cloud.localOnly` | `true` | Only list cameras on this network |
| `cloud.discoverCameras` | `true` | Auto-list cameras from your account |
| `batteryWakeInterval` | 60000 | How often an active or recently awake battery camera is checked (ms; lower = faster alerts, more battery use) |
| `batterySleepInterval` | 600000 | Ceiling the check interval backs off to while a battery camera keeps staying asleep (ms; higher = less battery use, slower alerts) |
| `batterySaverPercent` | 20 | At or below this battery percentage, background checks always use the sleeping interval (0 disables) |
| `notifications.batteryMotionCooldownMs` | 300000 | Minimum gap between motion pushes (ms; 5 minutes by default) |

Advanced settings cover polling intervals, manual camera entries, RTSP credentials, and per-camera tuning.

## Devices

- **Sensors** (via hub): temperature, humidity, contact, leak, motion, battery low.
- **Cameras**: live view, motion, privacy mode, alarm, notifications, motion detection, status LED, battery level. Doorbells also expose a press event.

Battery cameras sleep between events. Their battery level is read whenever they wake; the last image stays on the card so you can recognise the camera at a glance. A wake-up is reported as motion only when the camera recorded a detection — a reachability probe waking the camera is not motion.

Checking a sleeping battery camera wakes it for a while (each packet wakes its WiFi radio, and the camera answers its control port a few seconds later), so every check waits for the camera to answer and reads its status, battery, clock and detection list in one request during that same wake. The interval then adapts to activity: `batteryWakeInterval` while active, doubling on each quiet check up to `batterySleepInterval` (10 minutes by default), resetting when a detection is found or the app interacts with the camera. Detections are read from the camera's own detection list over the whole elapsed window and de-duplicated, so a slower cadence delays the alert but does not drop the event. Masked cameras are only re-checked every few hours, and below `batterySaverPercent` background checks stay on the sleeping cadence.

### Battery camera live view

A sleeping battery camera answers the stream handshake before its video encoder is ready, so the first frames can be null packets. The plugin keeps the session open through that warm-up and uses a deep ffmpeg probe for battery models. Opening a camera sheet does not wake the camera; the first stream after a sleep starts cold. Clients can still send an explicit `{action:"warmup"}` signal before playback if they prefer a warm start. No LED toggling or other visible side effects.

## License

Released under the [Apache License 2.0](LICENSE.md).
Based on [homebridge-kasa-hub](https://github.com/zmx264/homebridge-kasa-hub) (Apache-2.0) and [homebridge-tapo-camera](https://github.com/kopiro/homebridge-tapo-camera) (ISC); protocol references [pytapo](https://github.com/JurajNyiri/pytapo) and [go2rtc](https://github.com/AlexxIT/go2rtc) (MIT).
The Doimus name and logo are trademarks and are not licensed under this license.
