# How it works

The technical side: how the plugin reaches each unit, and what it gives Home. Setting it up is in [Set it up](setup.md).

## Two ways to the unit
- **ECHONET Lite, locally.** On MAC-568 and MAC-578 adaptors with EchonetLite switched on, power, mode, whole-degree setpoints and fan speed go straight to the unit over UDP port 3610 and apply at once. The unit is read every 5 seconds, including its lifetime energy meter. See [Turn on local control](setup.md#turn-on-local-control).
- **MELView, through the cloud.** The fallback, and the route for what ECHONET Lite can't do (half-degree setpoints). MELView delivers a command on the unit's next check-in, about 30 seconds later.

The plugin checks MELView for what ECHONET Lite doesn't report (a half-degree setpoint, which way Auto is running, faults): every `pollInterval` seconds, or once a minute while the unit answers locally. At startup it reads the units, their capabilities and setpoint limits, the indoor model and the adaptor's firmware from MELView. It reads the energy report every 15 minutes. While the unit answers locally, its own meter keeps the energy total current, and MELView's report only fills in while it can't be read.

A value just sent is held in Home until the unit reports it, so a reading that hasn't caught up can't flip Home back. If neither route reaches a unit, Home shows it as not responding.

## MELView's API version
Every MELView call carries `v: 5`, the API version the Wi-Fi Control app sends. This matters: MELView accepts an older `v` on a command, answers `error: "ok"`, and then never delivers it to the unit.

## MELView's LAN shortcut
Like the Wi-Fi Control app, the plugin asks MELView for a local command token with each MELView command, and posts it to the unit:

```text
http://<unit-local-ip>/smart
```

The adaptor takes that only from a device on its own subnet. From anywhere else, including requests a router relays for you, it answers `HTTP 403 Forbidden`, even to a plain `GET`. A refusal is settled rather than transient, so the plugin stops asking for that unit until the bridge restarts. A timeout or `ECONNREFUSED` means the host can't reach the unit at all; the plugin pauses for 15 minutes and tries again. Either way the command still arrives through MELView. While a unit answers over ECHONET Lite, MELView commands skip the shortcut, as it has nothing to add.

To confirm it's the adaptor answering, and not a firewall or some other device holding that address, compare a path that can't exist:

```bash
curl -i http://<unit-local-ip>/nope
curl -i http://<unit-local-ip>/smart
```

The adaptor answers the unknown path `404 Not Found` as `text/plain`, and `/smart` `403 Forbidden` as `text/html`, with no `Server` header. A firewall or proxy would usually announce itself in a `Server` header.

## What Home sees
Each unit is a Matter **Room Air Conditioner** with On/Off, Thermostat and Fan Control.

- **Thermostat:** Heat and Cool (plus Auto with `autoMode`), setpoints within the unit's own limits, the room temperature, and whether it's heating, cooling or idle.
- **Fan Control:** fan speeds matched to the unit's real stages, and Auto fan on units that have it (Homebridge 2.5 or later).
- **Energy:** with energy on, the same accessory is also an **Electrical Sensor**, with Electrical Energy Measurement (the running total) and, under local control, Electrical Power Measurement (live power). See [Energy reporting](energy-reporting.md).
- **Details:** the indoor unit's model, the adaptor's firmware, and the unit ID as serial number.
- **Outdoor temperature:** with `outdoorTemperature`, a separate Matter **Temperature Sensor**.

Only standard Matter device types and clusters, with no custom ones.
