<h1 align="center">Homebridge Mitsubishi AC AU/NZ</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-mitsubishi-ac-au-nz"><img src="https://img.shields.io/npm/v/homebridge-mitsubishi-ac-au-nz.svg" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-22%20%7C%2024-339933.svg" alt="Node.js"></a>
  <a href="https://homebridge.io/"><img src="https://img.shields.io/badge/homebridge-%3E%3D2.5-purple.svg" alt="Homebridge"></a>
  <a href="#features"><img src="https://img.shields.io/badge/Matter-Air%20Conditioner-0f7fff.svg" alt="Matter AC"></a>
  <a href="docs/setup.md#network-notes"><img src="https://img.shields.io/badge/control-ECHONET%20Lite%20%2B%20MELView-success.svg" alt="Local ECHONET Lite control with MELView fallback"></a>
</p>

<p align="center">
  <img src="assets/homebridge-mitsubishi-ac-au-nz.png" alt="Homebridge Mitsubishi AC AU/NZ" width="320">
</p>

Bring your Mitsubishi Electric **Wi-Fi Control** air conditioners and heat pumps into Apple Home — and Google Home, Alexa, and SmartThings. Each unit is published as a **native Matter air conditioner** via Homebridge 2.0's Matter support, with heat, cool, fan speed, heating/cooling/idle status, optional Auto and dry modes, energy reporting with live power, and an optional outdoor-temperature sensor.

A modernized fork of [`aurc/melview-mitsubishi-au-nz`](https://github.com/aurc/melview-mitsubishi-au-nz), rebuilt for Homebridge 2.0 and **migrated from HAP to native Matter** — see [what changed](docs/modernization.md).

This is a **personal fork** that I maintain for my own use — to keep the plugin current with Homebridge and Node, and to adjust it to work the way I want (for example, adding an outdoor-temperature tile). The original plugin still works well; this just lets me manage my own updates and additions. It's shared in case it's useful to others, but it isn't trying to replace the upstream project.

> [!IMPORTANT]
> **Matter required.** This plugin publishes over Matter, not HAP. You must enable a `matter` block on the Homebridge bridge it runs on, then pair the Matter bridge into Apple Home (or another ecosystem). Upgrading from the HAP version is a one-time **re-pair**. See the [Setup guide](docs/setup.md).

> [!NOTE]
> **Region:** Built for Mitsubishi Electric units in Australia and New Zealand that pair with the **Mitsubishi Wi-Fi Control** app (MELView). If your unit shows up in that app, it's a good candidate.

## Why this fork?
The original [`aurc/melview-mitsubishi-au-nz`](https://github.com/aurc/melview-mitsubishi-au-nz) pioneered MELView control but left gaps this fork closes:

- **Native Matter** — one real `RoomAirConditioner`, usable across Apple Home, Google, Alexa, and SmartThings (the original was Apple-only HAP).
- **Capability-matched fan speed** — Matter FanControl with the slider's steps matched to each unit's *real* fan stages, plus Low/Medium/High and Auto fan on units that have it.
- **It feels instant** — state snaps to the new value the moment you send a command, instead of lagging until the next poll.
- **Built for current Homebridge** — Homebridge 2.5+ and Node 22/24.
- **Harder to break** — discovery won't drop your accessories on a flaky MELView response, polling is gentle on the API, and re-authentication is handled cleanly.

Full breakdown: [what changed vs the original](docs/modernization.md).

## Features
- **Native Matter Air Conditioner** — Apple Home renders it as an AC/thermostat tile.
- **Local control** over ECHONET Lite on MAC-568 and MAC-578 adaptors: changes apply at once and the unit is read every 5 seconds, with MELView as the fallback. See [Network notes](docs/setup.md#network-notes).
- **Power** and **mode** (heat / cool), matched to each unit's real capabilities. **Auto** is off by default, because Apple Home sends a choice of Auto on an air conditioner as Cool; turn it on with `"autoMode": true`. A unit put in auto elsewhere shows whether it is heating or cooling.
- **Heating, cooling or idle** — Home sees what the unit is doing, including idle while it defrosts or warms up.
- **No Response when it really is unreachable** — when neither ECHONET Lite nor MELView can reach the unit, Home shows it as not responding instead of its last known state.
- **Fan speed** via the Matter FanControl cluster: the slider, the Low/Medium/High fan modes (the unit's lowest, middle and highest stage), and Auto fan on units that have it. Turning the unit on from Home keeps the fan as it was, though Home sends 100% with every turn-on (`"ignoreTurnOnFullFan": false` passes it on).
- **Target & room temperature** within each unit's supported range.
- **Energy** — usage and live power from the unit's own meter under local control, a few minutes behind the unit; MELView's hourly report otherwise. See [energy-reporting.md](docs/energy-reporting.md).
- **Accessory details like a factory accessory** — Home shows the indoor unit's model and the Wi-Fi adaptor's firmware.
- **Outdoor temperature** *(optional)* — as a separate Matter temperature-sensor tile.
- **Dry mode** *(optional)* — maps to Matter `SystemMode.Dry` (best-effort).
- **Multi-ecosystem** — share the same accessory with Google Home, Alexa, and SmartThings.

Native Matter device types only — no custom characteristics, no "pretend" fan accessory.

> [!NOTE]
> **Swing is not exposed.** Homebridge's Matter FanControl wrapper has no swing (`rockSetting`) control handler, so swing was dropped in the move to Matter. See [Known limitations](docs/setup.md#known-limitations).

## Quick start
1. Install [Homebridge](https://homebridge.io/) `2.5+` on Node `22`/`24`, and **enable Matter** on the bridge (a `matter` block in the bridge config).
2. In the Homebridge Config UI, install **`homebridge-mitsubishi-ac-au-nz`** and enter your MELView credentials.
3. Restart Homebridge, then **pair the Matter bridge** into Apple Home using the code shown in the Homebridge UI.

Minimal `config.json`:

```json
{
  "platform": "MitsubishiAUNZ",
  "user": "user@example.com",
  "password": "your-password"
}
```

> [!TIP]
> Want this plugin's Matter pairing kept separate from the rest of Homebridge? It runs in its own **child bridge** with no extra setup — just put the `matter` block inside `_bridge`. See [Running in a child bridge](docs/setup.md#running-in-a-child-bridge).

➡️ **Enabling Matter, all config options, pairing, migration, and troubleshooting: [Setup guide](docs/setup.md).**

## Documentation
- **[Setup guide](docs/setup.md)** — requirements, enabling Matter, installation, config options, migrating from HAP, network notes, troubleshooting, and local development.
- **[What changed vs the original](docs/modernization.md)** — how this fork differs from `aurc/melview-mitsubishi-au-nz`, and the HAP→Matter move.
- **[Energy reporting](docs/energy-reporting.md)** — where MELView's energy data comes from and how it reaches Apple Home.
- **[Changelog](CHANGELOG.md)** — what changed in each release.

## Energy reporting
Units with MELView Energy Monitoring report cumulative energy to iOS 27's Apple Home **Energy** view via the Matter Electrical Energy Measurement cluster. Under local control, the total and live power come from the unit's own meter, so they are minutes behind the unit rather than an hour. See [docs/energy-reporting.md](docs/energy-reporting.md) for data-source and display caveats.

## Credits & license
Builds on [`aurc/melview-mitsubishi-au-nz`](https://github.com/aurc/melview-mitsubishi-au-nz) and the MELView reverse-engineering notes from [`NovaGL/diy-melview`](https://github.com/NovaGL/diy-melview). Licensed under [Apache-2.0](LICENSE).
