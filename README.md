<h1 align="center">Homebridge Mitsubishi AC AU/NZ</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-mitsubishi-ac-au-nz"><img src="https://img.shields.io/npm/v/homebridge-mitsubishi-ac-au-nz.svg" alt="npm version"></a>
  <a href="https://homebridge.io/"><img src="https://img.shields.io/badge/homebridge-%3E%3D2.5-purple.svg" alt="Homebridge 2.5 or later"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-22%20%7C%2024-339933.svg" alt="Node.js 22 or 24"></a>
  <a href="#what-you-get"><img src="https://img.shields.io/badge/Matter-Room%20Air%20Conditioner-0f7fff.svg" alt="Matter Room Air Conditioner"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
</p>

<p align="center">
  <img src="assets/homebridge-mitsubishi-ac-au-nz.png" alt="Homebridge Mitsubishi AC AU/NZ" width="320">
</p>

Your Mitsubishi Electric heat pump in Apple Home, working like it came from the factory with Matter built in. Each unit you have in the **Mitsubishi Wi-Fi Control** app becomes a native Matter air conditioner: change it from Home, Siri or Control Center and it responds straight away, over your own network.

It works with Google Home, Alexa and SmartThings too, because it's plain Matter.

## What you get

- **Instant control.** On MAC-568 and MAC-578 Wi-Fi adaptors, changes go straight to the unit over your network (ECHONET Lite) and apply at once. The unit is read every 5 seconds, so changes at the wall show up in Home quickly too. Mitsubishi's cloud (MELView) is the fallback, and takes over by itself if the unit stops answering locally.
- **A proper air conditioner tile.** Power, Heat and Cool, the target temperature within your unit's own range, and the room temperature. Home shows whether it's heating, cooling or idle, including while it defrosts.
- **Fan speed that matches your unit.** The slider steps through your unit's real fan stages, with Auto fan on units that have it. Turning the unit on from Home keeps the fan as you left it.
- **Energy in Home's Energy view.** Usage from the unit's own meter, a few minutes behind the unit, and live power in watts. Needs a unit with Energy Monitoring in the Wi-Fi Control app, and iOS 27.
- **Outdoor temperature** *(optional)*, as its own sensor.
- **The real model and firmware** in the accessory's settings, like a factory accessory.
- **"No Response" only when it's true.** If neither your network nor MELView can reach the unit, Home says so, instead of showing old values.

Native Matter only: no custom characteristics, and no extra switches pretending to be features.

## What you need

- Mitsubishi Electric units that work in the **Mitsubishi Wi-Fi Control** app (MELView, Australia and New Zealand), and that account's email and password.
- **Homebridge 2.5.1 or later** on Node.js 22 or 24, with Matter turned on for the bridge this plugin runs on.
- For instant local control: a **MAC-568 or MAC-578** Wi-Fi adaptor, on a network Homebridge can reach. Without it, everything still works through MELView, just slower (about 30 seconds per change).
- For energy: Energy Monitoring on the unit in the Wi-Fi Control app, and iOS 27 or later.

Known to work: MSZ-AP71VG with a MAC-578, and MSZ-GL71VGD, MSZ-GL35VGD and MSZ-AP25VGD with a MAC-568IF-E. Other models in the Wi-Fi Control app should work too.

## Get started

1. Install **`homebridge-mitsubishi-ac-au-nz`** from the Homebridge UI, and sign in with your Wi-Fi Control email and password.
2. Turn on Matter for the plugin, ideally in its own child bridge.
3. Switch **EchonetLite** on for each unit in the Wi-Fi Control app, for instant local control.
4. Restart Homebridge and add the bridge in Apple Home with its Matter code.

The full walkthrough, with the config and what to pick in Home, is in **[Set it up](docs/setup.md)**.

## Documentation

- **[Set it up](docs/setup.md)**: requirements, install, Matter and child bridges, local control (including across VLANs), adding it to Home, and moving from the HomeKit (HAP) version.
- **[Settings](docs/settings.md)**: every option, and what Auto mode, energy, the outdoor sensor and the turn-on fan setting do.
- **[Troubleshooting](docs/troubleshooting.md)**: what to expect from Apple Home, how to read the log, and fixes for common problems.
- **[Energy reporting](docs/energy-reporting.md)**: where the numbers come from and what Home shows.
- **[How it works](docs/how-it-works.md)**: the local and cloud routes, and what Home is given.
- **[What changed from the original](docs/modernization.md)** and the **[changelog](CHANGELOG.md)**.
- **[Development](docs/development.md)**: building, testing and releasing.

## About

This is a fork of [aurc/melview-mitsubishi-au-nz](https://github.com/aurc/melview-mitsubishi-au-nz), rebuilt for Homebridge 2.5 and native Matter, with local control over ECHONET Lite. It also draws on the MELView notes in [NovaGL/diy-melview](https://github.com/NovaGL/diy-melview). It's not affiliated with Mitsubishi Electric. Licensed under [Apache-2.0](LICENSE).
