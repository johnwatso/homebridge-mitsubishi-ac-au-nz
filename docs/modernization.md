# What changed vs the original

This plugin is a modernized fork of [`aurc/melview-mitsubishi-au-nz`](https://github.com/aurc/melview-mitsubishi-au-nz). It keeps the original's MELView-assisted control approach but replaces the output layer with **native Matter**, adds the controls that were missing, and hardens the runtime. This page summarizes the differences.

## At a glance

| Area | Original (`aurc/melview-mitsubishi-au-nz`) | This fork |
| :--- | :--- | :--- |
| Protocol | HAP (Apple Home only) | **Native Matter** (Apple Home, Google, Alexa, SmartThings) |
| Accessory | Single thermostat-style HAP accessory | Matter `RoomAirConditioner` (+ optional outdoor sensor) |
| Homebridge / Node | Unspecified | Homebridge `2.5+`, Node `22`/`24` |
| Modes | Auto / heat / cool / experimental dry | Heat / cool / experimental dry, matched to each unit's capabilities, with Heating, Cooling or Idle shown. Auto is off by default, because Apple Home sends a choice of Auto on an air conditioner as Cool; a unit in auto shows as heating or cooling |
| Fan speed | Controllable | Matter FanControl, with steps matched to the unit's real fan stages, Low/Medium/High, and auto fan where supported; turning on from Home keeps the fan as it was, though Home sends 100% with every turn-on |
| Swing | "Coming soon" | Not exposed (Homebridge's Matter wrapper has no swing handler) |
| Dry mode | Experimental, no fan control | Optional, mapped to Matter `SystemMode.Dry` (best-effort) |
| Outdoor temperature | — | Optional separate Matter temperature-sensor tile, placeholder readings hidden |
| Energy reporting | — | Cumulative Matter energy on supported units, and live power under local control |
| Local control | Cloud-authorised `/smart` shortcut only | ECHONET Lite: commands apply at once, unit read every 5 s, MELView as fallback |
| Command feedback | Wait for next poll | State applied immediately from the command response |
| Polling | Fixed | Configurable interval, staggered across units |
| Resilience | — | Per-unit isolation, de-duped re-auth, empty-listing guard, No Response when the unit is unreachable |
| Tests | — | Unit tests for the pure mapping logic |

## Platform & tooling
- Targets **Homebridge 2.3+** and **Node 22/24**, building against the current Homebridge 2 Matter API (`api.matter`).
- Registers Matter accessories once and restores them from cache cleanly (`configureMatterAccessory`); removes the old HAP accessories from previous versions automatically on first launch.
- Stricter TypeScript, refreshed dependencies and lockfile, and a small unit-test suite (`npm test`).

## Matter model
- **Native Matter device types only** — each unit is a `RoomAirConditioner` (OnOff + Thermostat + FanControl). No "pretend" fan accessory, no custom characteristics that only render in third-party apps.
- **Capability-aware** — modes, fan stages, and dry are read per-unit from MELView, so the exposed controls match what each unit actually supports (cool-only units are detected; the fan steps match the unit's real fan stages).
- **Outdoor temperature** is a separate Matter `TemperatureSensor` when enabled and available, with implausible/placeholder readings hidden.
- **Multi-ecosystem** — because it's Matter, the same accessory works in Apple Home, Google Home, Alexa, and SmartThings.

## Responsiveness & reliability
Runtime behaviours this fork adds on top of the original:

- **Commands actually arrive** — the original sends commands as API version `v: 2`, captured from a 2021 build of the Wi-Fi Control app. MELView still accepts that version and answers `error: "ok"`, then never passes the command to the unit. The original does not notice, because it also fires a direct LAN request carrying the token MELView returned, and on a flat network that request is what applies the command. Where the LAN request cannot land — units on a separate VLAN or subnet, or an adaptor that refuses the local endpoint — the original's only working delivery path is gone and commands vanish silently: the tile moves, the unit never responds, and the log shows one warning about the LAN interface. This fork sends `v: 5` (and the current login `appversion`) as the app does, so MELView delivers on the unit's own poll, and the LAN request is a genuine accelerator rather than the only thing holding control up.
- **A failed LAN request is not ignored** — the original's local POST is fire-and-forget, with no `response.ok` check, no return value and no fallback; it POSTs to `http://undefined/smart` when no local IP is known. This fork checks the outcome, re-sends through MELView, reports refusals apart from unreachability, and stops asking an adaptor that has refused.
- **Local control over ECHONET Lite** — on MAC-568 and MAC-578 adaptors with EchonetLite switched on, power, mode, whole-degree setpoints and fan speed go straight to the unit and apply at once, and the unit is read locally every 5 seconds. MELView becomes the fallback, and is then polled only once a minute. The original has no local read path and no control without MELView. See [Set it up → Turn on local control](setup.md#turn-on-local-control).
- **Instant command feedback** — after every command the plugin applies the unit's authoritative returned state and refreshes immediately, instead of waiting for the next poll.
- **Relaxed, staggered polling** — units poll on a configurable interval (`pollInterval`, default 10s) with a random offset so they don't all hit MELView on the same tick, avoiding self-inflicted rate-limiting.
- **Resilient discovery** — each unit is set up independently, so one flaky unit can't abort discovery for the rest; a transient empty MELView listing will **not** wipe your existing accessories.
- **Smart re-authentication** — token refreshes are awaited and de-duplicated, so many polling units near token expiry don't trigger a login stampede.
- **Clear fault logging** — MELView fault/error states are logged when they change (not spammed every poll), and obviously-bad outdoor readings are treated as a fault rather than shown.
- **Clean shutdown** — polling timers are cleared on Homebridge shutdown.

## Still shared with the original
- MELView for sign-in, discovery, setpoint limits, faults and energy, so an internet connection is still required — this is not offline-only control.
- MELView's direct-to-unit LAN fast path (`/smart`), for units without ECHONET Lite. Its request carries a token only MELView can issue, so each command still needs a cloud round-trip first. Units under ECHONET Lite control skip it. See [How it works → MELView's LAN shortcut](how-it-works.md#melviews-lan-shortcut).

## Trade-offs of the Matter move
- **Swing dropped** — Homebridge's Matter FanControl wrapper exposes no swing (`rockSetting`) handler, so swing isn't controllable until Homebridge adds it. The HAP version had a swing on/off toggle.
- **Dry mode** is best-effort (`SystemMode.Dry`); Apple Home's rendering isn't guaranteed across iOS versions.
- **Re-pair required** — Matter is a separate pairing, so upgrading from the HAP version means re-adding the units. See [Setup → Migrating from the HAP version](setup.md#migrating-from-the-hap-version).
- **Experimental** — Homebridge's Matter support is still stabilising.

## Energy reporting
- **Cumulative usage** — supported units publish MELView's hourly `energyreport.aspx` data through the Matter Electrical Energy Measurement cluster. The persisted total never decreases and can be disabled in config. See [energy-reporting.md](energy-reporting.md).
- **From the unit's own meter** — under ECHONET Lite control, the total follows the unit's energy meter, minutes behind it instead of an hour, and live power is averaged from the same meter through Electrical Power Measurement.
