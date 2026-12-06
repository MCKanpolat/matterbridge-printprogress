# matterbridge-printprogress

See your 3D printers in Apple Home, live: print progress as a normal Matter dimmable light, status and finished sensors for automations, and optionally the printer camera with the progress written on the picture. Works with Klipper (Moonraker) printers and Creality WebSocket printers, any number of them.

![Data flow from the printers through the plugin to Apple Home](docs/architecture.svg)

## Why this exists

The goal is simple: open the Home app and see how far a print is, run an automation when a print ends, and look at the printer.

Matter has no "print progress" device, so the plugin uses standard ones:

- a **dimmable light** whose brightness is the percentage done
- a **contact sensor** that tells you whether a print is running
- a second **contact sensor** that opens only when a print finishes successfully

Matter 1.5 has a camera device, but Apple Home does not support it yet. The optional camera is therefore published as a **HomeKit camera** next to the Matter devices, see [Camera](#camera-optional).

This plugin grew out of [printpercent](https://github.com/MCKanpolat/printpercent), which published the same two accessories through the SONOFF iHost Matter Bridge. That bridge does not forward brightness changes from third-party devices, so Apple Home kept showing a stale value. Matterbridge talks Matter itself, and Apple Home updates live.

## What you get

For every printer you configure:

| Device             | Type           | Meaning                                                                                             |
| ------------------ | -------------- | --------------------------------------------------------------------------------------------------- |
| **Print Progress** | Dimmable light | Brightness equals percent complete. On while printing, off when idle.                               |
| **Print Status**   | Contact sensor | **Open** while a print is running or paused. **Closed** when idle, finished, cancelled or in error. |
| **Print Finished** | Contact sensor | **Opens** when a print completes successfully. **Closes** when the next print starts.               |
| **Camera**         | HomeKit camera | Optional. Live view and still picture, with the progress written on it if you want. Off by default. |

![Idle, printing and finished states](docs/progress-mapping.svg)

The three Matter devices appear in Matterbridge and in Apple Home together. The camera does not, it is added separately. The light is read-only. If someone taps it in Apple Home, the plugin puts the real value back within a moment. Controls have no effect on the printer.

### Status sensor states

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: print starts
    Open --> Open: paused
    Open --> Closed: finished, cancelled or error
```

### Print finished automation

Build the automation in Apple Home with **A Sensor Detects Something**, then choose **Print Finished** and **Opens**. It fires only after a successful print. Cancelled prints and errors do not trigger it.

Print Finished opens only when the plugin sees a print go from running to completed. Restarting Matterbridge, or a printer that was already finished at startup, never fires it.

To react to any end of print, including cancelled ones, use **Print Status** and **Closes** instead.

## Supported printers

Support depends on the printer's API, not on the model. Any printer that speaks one of these works, and you can mix them.

| Printer API            | `type`      | `url` example            | Typical printers                                                           | Camera picture                                                |
| ---------------------- | ----------- | ------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Klipper with Moonraker | `moonraker` | `http://192.168.1.50`    | Snapmaker U1, Voron and other machines that run Klipper with Moonraker     | The webcam stream Moonraker lists, or the stock U1's pictures |
| Creality WebSocket API | `creality`  | `ws://192.168.1.51:9999` | Creality printers on stock firmware that expose port 9999, such as the K1C | `http://<printer>:8080/?action=stream` (MJPEG)                |

The "typical printers" are examples of firmware families. Tested so far on a **Snapmaker U1** (Moonraker) and a **Creality K1C** (WebSocket). The camera has been tried only on the Snapmaker U1; the Creality camera address is untested. If your printer works or does not, an issue report helps.

Moonraker progress follows the position in the G-code file, so it matches what the printer shows.

## Requirements

- Matterbridge 3.10 or newer, running on Node 22.12 or newer
- Printers reachable on your network from the Matterbridge host
- For the camera only: internet access while installing, so that ffmpeg can be downloaded (see [ffmpeg](#ffmpeg))

## Install

In the Matterbridge web UI, type `matterbridge-printprogress` in the plugin field, press **Install**, then restart Matterbridge.

From a terminal on the Matterbridge host:

```bash
matterbridge -add matterbridge-printprogress
```

To install a build from source instead, run `npm install`, `npm run build` and `npm pack`, then press **Upload** in Matterbridge and choose the tarball.

## Configure

Open the plugin's settings in Matterbridge, or edit `matterbridge-printprogress.config.json`.

```json
{
  "name": "matterbridge-printprogress",
  "type": "DynamicPlatform",
  "printers": [
    {
      "id": "u1",
      "name": "Snapmaker U1",
      "type": "moonraker",
      "url": "http://192.168.1.112",
      "manufacturer": "Snapmaker",
      "model": "U1"
    },
    {
      "id": "k1c",
      "name": "Creality K1C",
      "type": "creality",
      "url": "ws://192.168.1.78:9999"
    }
  ],
  "pollingInterval": 5,
  "idlePollingInterval": 15
}
```

| Setting               | Default     | Meaning                                                                                                    |
| --------------------- | ----------- | ---------------------------------------------------------------------------------------------------------- |
| `printers[].id`       | required    | Unique id, letters, numbers and hyphens. It becomes the device serial, so changing it creates new devices. |
| `printers[].name`     | required    | Base name. Devices are called `<name> Print Progress`, `<name> Print Status` and `<name> Print Finished`.  |
| `printers[].type`     | `moonraker` | `moonraker` or `creality`.                                                                                 |
| `printers[].url`      | required    | `http(s)` for Moonraker, `ws(s)` for Creality.                                                             |
| `printers[].apiKey`   | none        | Moonraker API key, only if your instance needs one.                                                        |
| `pollingInterval`     | `5`         | Seconds between reads while a printer is printing.                                                         |
| `idlePollingInterval` | `15`        | Seconds between reads while idle or offline.                                                               |

Camera settings live in the same file, see [Camera](#camera-optional).

## Camera (optional)

The plugin can also show each printer's camera in Apple Home. Matter 1.5 has a camera device, but Apple Home does not support it yet, so the camera is published as a **HomeKit camera** next to the Matter devices. It has its own setup code and is added to Apple Home separately.

It is off by default. To turn it on, add a `camera` block to a printer and restart Matterbridge:

```json
{
  "id": "u1",
  "name": "Snapmaker U1",
  "type": "moonraker",
  "url": "http://192.168.1.112",
  "camera": { "enabled": true, "video": true, "fps": 4, "maxWidth": 1280 }
}
```

It needs ffmpeg, which the plugin brings along, see [ffmpeg](#ffmpeg).

### What has been tested

- **Tested:** a Snapmaker U1 on stock firmware, still pictures (also with the progress label) and a live stream sent to a local receiver, where packets flow.
- **Tested:** a SONOFF iHost (Linux arm), where the bundled ffmpeg downloads and runs, and the camera appears in Apple Home under **Add Accessory**, **More options**.
- **Not tested:** live video playing in the Home app, the Creality camera address, Moonraker webcam streams, and the progress label inside live video (only checked on still pictures).

### Add the camera in Apple Home

The camera is a separate HomeKit accessory. It is **not** in Matterbridge's Devices list and it is not part of the Matter pairing, so it does not show up on its own in Apple Home. Add it by hand once:

1. In the Home app, tap **+** and choose **Add Accessory**.
2. Tap **More options**. The camera appears there as `<printer name> Camera`.
3. Select it and enter the setup code when asked.
4. Choose a room and finish.

The setup code is `homekitPin` if you set one. Otherwise a random code was made on first start and is written to the Matterbridge log (`add it in Apple Home with the setup code ...`) until the camera is paired. To know the code in advance, set `homekitPin` to something like `031-45-154` (not an easy code like `111-11-111`) and restart Matterbridge.

Each printer with a camera is its own accessory with the same setup code, so repeat the steps for every printer. The Mac, iPhone or Apple TV you add it from must be on the same network as the Matterbridge host.

### Camera settings

| Setting                            | Default     | Meaning                                                                                                                                                                                                                                  |
| ---------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `camera.enabled`                   | `false`     | Publish this printer's camera.                                                                                                                                                                                                           |
| `camera.video`                     | `true`      | Live video. Turn it off to keep only the still picture: no stream is ever started.                                                                                                                                                       |
| `camera.fps`                       | automatic   | Frames per second to send. Empty means 15 for a real video stream and 4 for the Snapmaker U1's pictures. The plugin offers up to 30. A source that makes fewer pictures only gets copies of them, which costs CPU and shows nothing new. |
| `camera.maxWidth`                  | `1280`      | Widest picture offered: 320, 640, 1280 or 1920. Lower is lighter on a small gateway.                                                                                                                                                     |
| `camera.maxMinutes`                | `30`        | A live stream is closed after this long. `0` means no limit.                                                                                                                                                                             |
| `camera.streamUrl`                 | none        | An MJPEG or RTSP stream that replaces automatic discovery.                                                                                                                                                                               |
| `camera.overlay.enabled`           | `false`     | Write the print progress over the picture while a print runs.                                                                                                                                                                            |
| `camera.overlay.position`          | `top-right` | `top-right`, `top-left`, `bottom-right` or `bottom-left`.                                                                                                                                                                                |
| `camera.overlay.fontSize`          | `36`        | Digit height in pixels on a 720 px tall picture. It scales with the picture.                                                                                                                                                             |
| `camera.overlay.color`             | `#ffffff`   | Text colour.                                                                                                                                                                                                                             |
| `camera.overlay.background`        | `#000000`   | Colour of the box behind the text.                                                                                                                                                                                                       |
| `camera.overlay.backgroundOpacity` | `0.45`      | Box opacity from 0 to 1.                                                                                                                                                                                                                 |
| `camera.overlay.showWhenIdle`      | `false`     | Also show the last value when no print is running.                                                                                                                                                                                       |
| `maxStreams`                       | `2`         | Most live streams at once across all printers. Further ones are refused. Still pictures use a separate slot, so they never block a stream.                                                                                               |
| `homekitPin`                       | random      | Setup code like `031-45-154`. If empty, a random one is created once and written to the log.                                                                                                                                             |

### Where the picture comes from

- **Moonraker with a webcam:** the stream that `/server/webcams/list` reports.
- **Stock Snapmaker U1 firmware:** it lists no webcam and has no video stream. The plugin asks the printer to renew its camera picture and polls it. The U1 makes about **4 pictures a second while idle and about 1 while printing**, so the video is slow, not smooth.
- **Creality:** `http://<printer>:8080/?action=stream`. Set `camera.streamUrl` if your firmware differs.

### Progress on the picture

With `camera.overlay.enabled` the percentage is drawn in a corner of the picture, for the live video and for the still picture in the Home app. It uses a small built-in digit font, so it needs no font file and works with any ffmpeg build. The usual `drawtext` filter is missing from many builds, including Homebrew's default one.

With the label on, live video starts later: in tests on a Snapmaker U1 that was printing, the first picture took about 13 seconds with the label and about 7 without.

Measured cost: about 4 to 5 percent more encoding time, measured on an Apple Silicon Mac, not on a gateway. The label is a tiny image that ffmpeg lays over each picture, and the plugin rewrites it only when the percentage changes.

```json
"camera": {
  "enabled": true,
  "overlay": { "enabled": true, "position": "top-right", "fontSize": 40, "color": "#ffffff" }
}
```

### ffmpeg

You do not need to install ffmpeg. The plugin lists the optional package [`ffmpeg-for-homebridge`](https://github.com/homebridge/ffmpeg-for-homebridge) as a dependency. When the plugin is installed, that package downloads a static ffmpeg build for the machine (Linux arm, arm64 and x64, and macOS) from its GitHub releases. The macOS build is about 50 MB; I did not measure the others. It needs internet access during the install.

The plugin uses the build that came with it. If that is missing it tries `ffmpeg` on PATH, and writes `Using ffmpeg ...` to the log. If neither runs, the log says `cameras are disabled` and the printer devices keep working.

**SONOFF iHost.** Matterbridge runs there as a Docker add-on (`el404/matterbridge-for-ihost`), which has no shell in the iHost web UI. Update or reinstall the plugin from the Matterbridge web UI and the ffmpeg build is fetched during that install. A plugin installed before ffmpeg was added must be updated once.

**If the download did not happen.** That package has no checksum check of its own and runs an install script. Installs that turn install scripts off (for example npm 11 with install scripts not approved), offline installs and unsupported CPUs end up without it. Then install ffmpeg yourself so that it is on PATH.

### Nothing runs unless someone asks

The plugin never contacts the camera on its own. A printer is asked for a picture only when Apple Home asks for a still (recent ones are reused for 8 seconds) or opens live video, and everything is released when the stream closes. The printer status polling is separate and unchanged.

### Protections against overload

- One ffmpeg process per stream, started at low priority, and at most `maxStreams` at once.
- A stream ends when Apple Home stops answering, when the printer stops answering for 15 seconds, or after `camera.maxMinutes`.
- After three failures within a minute, the camera pauses for 30 seconds instead of retrying in a loop.
- A printer that does not answer is retried with growing pauses, up to 5 seconds.
- Network sources time out after 10 seconds without data.
- Only `http`, `https`, `rtsp` and `rtsps` addresses are used, including ones a printer reports. The printer's API key is sent only to the printer.
- Passwords inside stream addresses are hidden in logs and error messages.
- The setup code is printed only until the camera is paired. The folder with the pairing keys is private to the Matterbridge user.

Check the host's CPU on a small gateway before leaving a camera open. 720p at 4 fps is much lighter than 1080p. The encoder is the only heavy part.

## Light on the CPU

Built to run on a small gateway such as the SONOFF iHost.

- The Creality printer keeps **one WebSocket open**. A read costs no network round trip, and the plugin reconnects with backoff if it drops.
- Reads slow down to every 15 seconds when nothing is printing.
- Moonraker file metadata is fetched once per file, not on every read.
- Matter attributes are written only when a value actually changes.
- The camera costs nothing until Apple Home asks for a picture or opens live video, see [Nothing runs unless someone asks](#nothing-runs-unless-someone-asks).

## Troubleshooting

| Symptom                                 | What to check                                                                                                                                                                           |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Devices show as not responding          | The plugin cannot reach the printer. Check the `url` and that the printer is on. The plugin logs one warning when it loses a printer.                                                   |
| New devices do not appear in Apple Home | Restart Matterbridge, then check that the plugin is enabled and its status is Running.                                                                                                  |
| Progress looks stale                    | Confirm the plugin version is current and that Matterbridge is paired with Apple Home.                                                                                                  |
| A Creality printer always reads 0%      | The printer must expose its WebSocket API, usually on port 9999. Some firmware does not.                                                                                                |
| Camera says `cameras are disabled`      | The log line tells why. `ffmpeg not found` means the bundled build is missing and none is on PATH: see [ffmpeg](#ffmpeg). The printer devices are not affected.                         |
| I cannot find the camera in Apple Home  | It is not in Matterbridge's Devices list on purpose. In the Home app tap **+**, **Add Accessory**, **More options**: see [Add the camera in Apple Home](#add-the-camera-in-apple-home). |
| A Klipper printer fails to read         | Open `http://<printer>/printer/objects/query?print_stats=state` in a browser. If it does not answer, Moonraker is not reachable at that `url`.                                          |

## Development

```bash
npm install
npm install --no-save --no-package-lock matterbridge@^3.10.0
npm run verify
```

`verify` runs the type check, build, lint, format check and tests.

## Related

- [printpercent](https://github.com/MCKanpolat/printpercent): the original iHost bridge this plugin replaces
- [Matterbridge](https://github.com/Luligu/matterbridge)

## License

Apache-2.0
