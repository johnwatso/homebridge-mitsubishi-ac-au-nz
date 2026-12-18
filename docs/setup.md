# Setup guide

Full installation, configuration, and troubleshooting for **homebridge-mitsubishi-ac-au-nz**, which publishes each Mitsubishi unit as a **native Matter** air conditioner. For an overview see the [README](../README.md); for how this fork differs from the original see [modernization](modernization.md).

## Contents
- [Requirements](#requirements)
- [How it works](#how-it-works)
- [Installation](#installation)
- [Enabling Matter](#enabling-matter)
- [Running in a child bridge](#running-in-a-child-bridge)
- [Configuration](#configuration)
- [Migrating from the HAP version](#migrating-from-the-hap-version)
- [Known limitations](#known-limitations)
- [Network notes](#network-notes)
- [Troubleshooting](#troubleshooting)
- [Local development](#local-development)

## Requirements
- **Homebridge** `>= 2.5.0` with **Matter enabled** on the bridge this plugin runs on (see [Enabling Matter](#enabling-matter))
- **Node.js** `22` or `24`
- A **Mitsubishi Wi-Fi Control / MELView** account with your units already added in the app
- Network reachability from the Homebridge host to each unit's LAN IP (see [Network notes](#network-notes))

> [!NOTE]
> Capabilities (modes, fan stages, dry) are read per-unit from MELView, so the controls you see match what each unit actually supports. Known-working hardware includes MSZ-GL71VGD, MSZ-GL35VGD, and MSZ-AP25VGD with the MAC-568IF-E Wi-Fi module; other models in the Wi-Fi Control app are likely to work too.

## How it works
Commands and status go one of two ways:

- **ECHONET Lite, locally.** On MAC-568 and MAC-578 adaptors with EchonetLite switched on, power, mode, whole-degree setpoints and fan speed go straight to the unit and apply at once, and the unit is read every 5 seconds. See [Network notes](#network-notes).
- **MELView, through the cloud.** The fallback, and the route for what ECHONET Lite cannot do (half-degree setpoints). MELView delivers a command on the unit's next check-in, about 30 seconds later. The plugin polls it for what ECHONET Lite does not report (a half-degree setpoint, which way Auto is running, faults): at `pollInterval`, or once a minute while the unit answers locally. Setpoint limits, the indoor model and the adaptor firmware come from MELView at startup, and energy every 15 minutes. While the unit answers locally, its own meter keeps the energy total current, and MELView's energy report only fills in when it cannot be read.

Every MELView call carries `v: 5`, the API version the Wi-Fi Control app sends. This is load-bearing, not cosmetic: MELView accepts an older `v` on a command, answers `error: "ok"`, and then never delivers it to the unit.

Like the Wi-Fi Control app, the plugin also asks MELView for a local command token with each MELView command, and posts it to the unit:

```text
http://<unit-local-ip>/smart
```

The adaptor takes that only from a device on its own subnet. From anywhere else, including requests a router relays for you, it answers `HTTP 403 Forbidden`, even to a plain `GET`. A refusal is settled rather than transient, so the plugin stops asking for that unit until the bridge restarts. A timeout or `ECONNREFUSED` means the host cannot reach the unit at all; the plugin pauses for 15 minutes and tries again. Either way the command still arrives through MELView.

To confirm it is the adaptor answering, and not a firewall or some other device holding that IP, compare a path that cannot exist:

```bash
curl -i http://<unit-local-ip>/nope
curl -i http://<unit-local-ip>/smart
```

The adaptor answers the unknown path `404 Not Found` as `text/plain`, and `/smart` `403 Forbidden` as `text/html`, with no `Server` header. A firewall or proxy would usually announce itself in a `Server` header.

The plugin exposes each unit as a Matter `RoomAirConditioner` (OnOff + Thermostat + FanControl), plus an optional `TemperatureSensor` for outdoor temperature.

New accessories use your room/unit name from MELView. If the available names
are blank, the unit ID, or a MAC address, the default is **Heat Pump**.
The outdoor sensor adds
**Outdoor** to that name. Set distinct room names in the Mitsubishi app if you
have multiple units. Already-paired tiles may retain their existing names in
Home; you can rename those in Home's accessory settings.

## Installation
**Config UI (recommended)**
1. Install [Homebridge](https://homebridge.io/) `2.5+`.
2. Search for **`homebridge-mitsubishi-ac-au-nz`** and install it.
3. Enter your Mitsubishi Wi-Fi Control account credentials.
4. [Enable Matter](#enabling-matter) and restart Homebridge.

**Command line**
```bash
npm install -g homebridge-mitsubishi-ac-au-nz
```

## Enabling Matter
This plugin publishes Matter accessories, so Matter must be enabled on the bridge it runs on. If it isn't, the plugin logs `Matter is not enabled for this bridge…` and exposes nothing.

1. Add a `matter` block to the Homebridge **bridge** config — or, if the plugin runs in its own child bridge, to that bridge's `_bridge` block (see [Running in a child bridge](#running-in-a-child-bridge)). Homebridge then starts a Matter server.
2. Restart Homebridge. A **Matter pairing code** appears in the Homebridge log and Config UI.
3. Add that code to Apple Home (or Google Home / Alexa / SmartThings) like any Matter accessory.

See the [Homebridge Matter docs](https://github.com/homebridge-plugins/homebridge-matter/wiki/Enabling-Matter). Homebridge's Matter support is still **experimental**.

## Running in a child bridge
This plugin works in its own **child bridge** as-is — nothing extra to install or enable on the plugin side. It is a tidy option if you'd rather keep its Matter pairing separate from everything else on your bridge, or want it to restart independently.

Turn it on from the Config UI (the plugin's **⋮ → Bridge Settings**), or add a `_bridge` block to the platform config yourself. The important part: when the plugin runs in a child bridge, the `matter` block goes **inside `_bridge`** — a `matter` block on the main bridge does not reach it, and the plugin will log `Matter is not enabled for this bridge…`.

```json
{
  "platform": "MitsubishiAUNZ",
  "user": "user@example.com",
  "password": "your-password",
  "_bridge": {
    "name": "Mitsubishi AC",
    "username": "0E:1A:2B:3C:4D:5E",
    "pin": "031-45-154",
    "matter": {}
  }
}
```

The child bridge then advertises its **own Matter pairing code**, separate from the main bridge's — pair that one into Apple Home and the units appear under it.

- `username` must be unique across your Homebridge install; the Config UI generates one for you.
- This plugin publishes nothing over HAP, so you can add `"hap": { "enabled": false }` next to `matter` to stop the child bridge advertising an empty HomeKit bridge.
- Moving an **already-paired** setup into a child bridge is a re-pair: the Matter bridge identity changes, so the old tiles disappear and room assignments, names, and automations need setting up again. Do it before pairing if you can.

## Configuration
Add the platform to your Homebridge `config.json`:

```json
{
  "platform": "MitsubishiAUNZ",
  "user": "user@example.com",
  "password": "your-password",
  "dry": false,
  "outdoorTemperature": false,
  "pollInterval": 10,
  "energy": true
}
```

| Setting | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `platform` | Yes | — | Must be `MitsubishiAUNZ`. |
| `user` | Yes | — | Mitsubishi Wi-Fi Control / MELView account email. |
| `password` | Yes | — | Mitsubishi Wi-Fi Control / MELView account password. |
| `autoMode` | No | `false` | Offer the unit's Auto mode in Home. Off by default because Apple Home sends a choice of Auto on an air conditioner as Cool (see [Known limitations](#known-limitations)). |
| `ignoreTurnOnFullFan` | No | `true` | Apple Home sends a fan speed of 100% with every turn-on, whatever the fan was set to. While on, the plugin leaves that out and the fan stays as it was. Set `false` if a future Home update stops sending it (see [Known limitations](#known-limitations)). |
| `halfDegrees` | No | `true` | Keep half-degree setpoints on units that take them. Local control has whole degrees only, so a half degree goes through MELView, which is slower. Set `false` to round every setpoint to the nearest whole degree (21.5° becomes 22°), so it applies at once over ECHONET Lite. |
| `dry` | No | `false` | Map supported units' dry mode to Matter `SystemMode.Dry` (best-effort; see [Known limitations](#known-limitations)). |
| `outdoorTemperature` | No | `false` | Expose a separate Matter outdoor temperature sensor. Missing readings show as unknown; the tile persists across restarts. Leave disabled for units without an outdoor reading. |
| `pollInterval` | No | `10` | Seconds between MELView state refreshes (range `5`–`120`). Commands update instantly, so this only catches changes made outside Apple Home (e.g. the wall remote). Higher is gentler on the MELView API. While a unit answers ECHONET Lite, it is read locally every 5 seconds and MELView only once a minute. |
| `energy` | No | `true` | Publish cumulative Matter energy usage for units that report MELView Energy Monitoring, and live power for units under local control. See [energy-reporting.md](energy-reporting.md). |

> [!TIP]
> **Outdoor temperature tile:** Apple Home pools every temperature sensor in a room into that room's climate summary. If the outdoor sensor sits in the same room as the indoor unit, it pulls that room's average toward the outdoor reading. Assign the outdoor tile to a different room if that bothers you — the AC's own current-temperature reading is unaffected either way.

## Migrating from the HAP version
Earlier versions of this plugin published over HAP. On the first launch after upgrading, the plugin **removes its old HAP accessories automatically** and republishes each unit over Matter.

> [!IMPORTANT]
> Because Matter is a separate pairing, this is a **breaking change**: the old AC tiles disappear and you must pair the Matter bridge and re-add the units. Room assignments, names, and automations that referenced the old HAP accessories need to be set up again.

## Known limitations
- **Matter is experimental** — Homebridge's Matter support is still stabilising; behaviour may change with Homebridge updates.
- **Swing / vane direction is not exposed** — Homebridge's Matter FanControl wrapper has no swing (`rockSetting`) control handler, so swing was dropped in the Matter migration.
- **Dry mode is best-effort** — maps to Matter `SystemMode.Dry`; how Apple Home renders it is not guaranteed across iOS versions.
- **Auto mode is hidden by default.** Apple Home treats a Matter air conditioner as a heater-cooler with no Auto, and sends a choice of Auto as Cool (Apple feedback FB25164477). A unit put in auto at the wall or in the app is shown as heating or cooling, whichever it is doing. With `"autoMode": true`, Mitsubishi auto keeps one setpoint, so Home shows equal heating and cooling setpoints, and moving either sets that one target. Auto mode and Auto fan need Homebridge 2.5+, and only appear on units that report them.
- **Changing what an accessory offers re-registers it.** Turning Auto on or off, or live power (local control with energy on), changes the accessory's shape, and Homebridge registers it again under the same identity and endpoint, so Home keeps it as the same accessory, in its room and with its name. Apple Home also keeps the controls it learned when it first added the accessory: after updating to a version that hides Auto, Home still offers Auto on an accessory it already had, until that accessory is added again. On Homebridge 2.5.0, the first start after such a change can stop the bridge's Matter server (`Required dependency NodeActivity is not available` in the log); restart once more and it comes up normally. Homebridge 2.5.1 does not have this problem.
- **Home sends 100% fan with every turn-on.** Apple Home follows turning the unit on with a fan speed of 100% of its own. The plugin leaves that one out so the fan stays as it was; to run at full speed from off, turn the unit on first, then move the slider. If a later Home update stops sending it, set `"ignoreTurnOnFullFan": false`.
- **Units without auto fan** use the lowest supported speed when the slider is set to 0%; use the AC power control to turn the unit off.
- **Energy moves in 0.1 kWh steps, and live power is an average** — under local control, usage and power come from the unit's meter, which counts in 0.1 kWh steps, so they update every few minutes rather than every second. Without it, usage comes from MELView and lags by up to an hour, and there is no live power. Bridged accessories may only count toward the whole-home total in Apple Home. Disable with `"energy": false`. See [energy-reporting.md](energy-reporting.md).
- **Internet required** — MELView authentication is needed for normal operation; this is not offline-only control.

## Network notes
### Local control (ECHONET Lite)
MAC-568 and MAC-578 Wi-Fi adaptors speak ECHONET Lite, an open local protocol. With it, the plugin sends power, mode, whole-degree setpoints and fan speed straight to the unit, where they apply at once, and reads the unit every 5 seconds. Through MELView, a change waits for the unit's next check-in, about 30 seconds.

To use it:
1. In the Wi-Fi Control app, open the unit's **Edit unit** page and switch **EchonetLite** on.
2. Leave **Local Control (ECHONET Lite)** on in the plugin settings (the default). The plugin listens on UDP port 3610, so no other app on the Homebridge host may use it.

At startup, the log has one line per unit: the name Home shows, its MELView unit ID and room, where local control aims, and whether energy is reported, for example `Heat Pump (unit 277082, "8c:53:e6:33:9a:90" in MELView): local control over ECHONET Lite to mac578 at 10.11.3.251; energy reported to Home; half-degree setpoints.` Then `Talking to <name> directly over ECHONET Lite` once the unit answers, or why not. The rest of the log names units the way Home does. MELView is still used for login, discovery, setpoint limits, which way Auto is running, faults and energy, and it takes over whenever the unit stops answering locally. While the unit answers, MELView is polled once a minute, and what it still sends skips the `/smart` shortcut described above. ECHONET Lite has whole-degree setpoints only, so a half-degree setpoint goes through MELView, while the rest of the same change goes locally; the log says so when it happens. To keep every setpoint local, set `"halfDegrees": false` and setpoints round to the nearest whole degree.

### Homebridge and the unit on different networks
The adaptor only answers requests from its own subnet. It ignores ECHONET Lite from other subnets, and it refuses MELView's direct LAN command (`/smart`, HTTP 403) from anywhere but a real device on its subnet, including requests your router relays for you. If Homebridge and the units are on different VLANs, there are two ways to get local control:

- **Give the Homebridge host an address on the units' network** (a second interface or VLAN). Everything works, but devices on that network can then reach the host directly.
- **Relay ECHONET Lite through the router.** Three rules, shown here for UniFi, with Homebridge at `10.11.1.240`, the unit at `10.11.3.251` and the router's address on the units' network `10.11.3.254`:
  1. A **masquerade** (source NAT) rule on the units' network for UDP from Homebridge to the unit, port 3610, so the request seems to come from the unit's own subnet.
  2. A **destination NAT** rule on the units' network for UDP from the unit to the router, port 3610, translated to Homebridge, port 3610. The adaptor answers from port 49153 rather than the port it was asked on, so the router cannot match the answer to the request by itself.
  3. A **firewall** rule allowing UDP from the unit to Homebridge, port 3610.

Without local control, everything goes through MELView, which works on any network but is slower.

## Troubleshooting
- **`Matter is not enabled for this bridge`** — add a `matter` block to the bridge this plugin runs on; see [Enabling Matter](#enabling-matter). If the plugin is in a child bridge, the block must go inside its `_bridge` settings, not on the main bridge — see [Running in a child bridge](#running-in-a-child-bridge).
- **The AC doesn't appear after pairing** — confirm the Homebridge Matter bridge is paired into your ecosystem, and that the log shows `Adding new Matter accessory`. Give it a moment to publish.
- **"Plugin has not been configured"** — add your MELView `user` and `password` in the plugin config.
- **"Unable to refresh … from MELView" / "Unable to access unit … via direct LAN interface"** — usually network reachability: confirm the Homebridge host can reach the unit's LAN IP, and check VLAN/firewall rules. The message names the unit and the cause (HTTP status, timeout, or a socket error such as `ECONNREFUSED`). The command itself is not lost: the log then shows it being re-sent for MELView to deliver, and local commands pause for 15 minutes. Commands keep working without the LAN path, just less snappily.
- **Home accepts a change but the unit never responds** — the cause was a stale API version: commands went out as `v: 2`, which MELView answers `ok` to and then never delivers. Fixed by sending `v: 5` (and the current login `appversion`) as the Wi-Fi Control app does. If you still see it, enable `-D` and confirm the `cmd:` line carries `"v":5`.
- **Login fails / auth token errors** — verify the credentials work in the Mitsubishi Wi-Fi Control app; you may need to reset your password with Mitsubishi. The session is refreshed automatically before it expires, and re-established once if MELView rejects it mid-session, so a bridge restart shouldn't be needed.
- **A unit disappeared** — the plugin only removes accessories MELView genuinely stops reporting; a one-off empty/erroring response is ignored. If a unit was removed in MELView, it is removed here too.
- **The unit did something you did not ask for** — each change from Home is logged as it arrived, above what was sent to the unit: `Home asked Heat Pump for on, fan 100% (+26 ms).` then `Applied PW1 to Heat Pump directly over ECHONET Lite.` Compare the two to see whether Home sent it or the plugin did. A value marked `(its own value, ignored)` was Home repeating what the plugin had just given it.
- **More detail** — enable Homebridge debug logging (`-D`) to see per-command and per-poll diagnostics.

## Releasing

Publishing runs from [release.yml](../.github/workflows/release.yml) when a
GitHub Release is created, using npm trusted publishing over OIDC — there is no
`NPM_TOKEN` to store. It needs two things set up once:

1. A trusted publisher registered on npmjs.com for this package, naming this
   repository and the workflow file `release.yml`.
2. GitHub Actions enabled for this repository. It is a fork, so workflows stay
   dormant until enabled by hand from the **Actions** tab; until then pushes and
   releases trigger nothing.

A GitHub **prerelease** publishes under the `beta` dist-tag, so existing installs
are not offered it; a full release takes `latest`. Install a beta explicitly with
`npm install -g homebridge-mitsubishi-ac-au-nz@beta`.

## Local development

For the pre-use review, installation of the locally fixed build, and checks to
perform with your own unit, see [Readiness review](readiness-review.md).

```bash
npm install      # install dependencies
npm run build    # compile TypeScript to dist/
npm run lint     # eslint (zero warnings)
npm test         # unit tests (node:test)
npm audit        # dependency audit
npm link         # symlink for local Homebridge testing
npm run watch    # build, link, then recompile and restart Homebridge on edits
```

After `npm link`, Homebridge loads the plugin from your working tree. Homebridge runs the compiled `dist/`, so re-run `npm run build` after source edits and restart Homebridge. `npm run watch` does both for you: it keeps `tsc --watch` running and uses Node's own `--watch-path=./dist` to restart Homebridge (`-I -D`) whenever a rebuild lands. Press Ctrl-C once to stop both. Tests cover the pure mapping logic (fan-stage mapping, MELView↔Matter mapping, setpoint clamping, command-response merging) and the MELView client (session handling, retries, error reporting) against a stubbed `fetch`; please keep `build`, `lint`, and `test` green.
