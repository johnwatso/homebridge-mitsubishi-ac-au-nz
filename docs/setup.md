# Set it up

From installing the plugin to the heat pump showing up in Apple Home. For what each setting does see [Settings](settings.md), and if something isn't working see [Troubleshooting](troubleshooting.md).

## Contents
- [Requirements](#requirements)
- [Install the plugin](#install-the-plugin)
- [Sign in](#sign-in)
- [Turn on Matter](#turn-on-matter)
- [Turn on local control](#turn-on-local-control)
- [Add it to Home](#add-it-to-home)
- [Migrating from the HAP version](#migrating-from-the-hap-version)

## Requirements
- **Mitsubishi Electric units in the Mitsubishi Wi-Fi Control app** (MELView, Australia and New Zealand), and that account's email and password.
- **Homebridge 2.5.1 or later** on **Node.js 22 or 24**. Homebridge 2.5.0 works, with one known problem (see [Troubleshooting → Good to know](troubleshooting.md#good-to-know)).
- **Matter turned on** for the bridge the plugin runs on (see [Turn on Matter](#turn-on-matter)).
- **For instant local control:** a MAC-568 or MAC-578 Wi-Fi adaptor that the Homebridge host can reach, and UDP port 3610 free on that host. Without it, everything goes through MELView, about 30 seconds per change.
- **For energy:** Energy Monitoring on the unit in the Wi-Fi Control app, and iOS 27 or later.
- **An internet connection.** MELView is still used to sign in and find your units, even with local control, so this is not offline-only.

> [!NOTE]
> Each unit's capabilities (modes, fan stages, dry, temperature range) are read from MELView, so the controls in Home match what that unit supports. Known to work: MSZ-AP71VG(D/KD)2 with a MAC-578, and MSZ-GL71VGD, MSZ-GL35VGD and MSZ-AP25VGD with a MAC-568IF-E. Other models in the Wi-Fi Control app should work too.

## Install the plugin
In the Homebridge UI, search for **`homebridge-mitsubishi-ac-au-nz`** and install it. Or from the command line:

```bash
npm install -g homebridge-mitsubishi-ac-au-nz
```

## Sign in
Enter your Mitsubishi Wi-Fi Control email and password in the plugin's settings (`user` and `password` in `config.json`). Until they're set, the log says `Plugin has not been configured`.

## Turn on Matter
The plugin publishes only Matter accessories, so Matter must be on for the bridge it runs on. If it isn't, the log says `Matter is not enabled for this bridge…` and nothing appears. Homebridge's Matter support is still marked experimental; see the [Homebridge Matter docs](https://github.com/homebridge-plugins/homebridge-matter/wiki/Enabling-Matter).

### In its own child bridge (recommended)
A child bridge keeps the heat pump's Matter pairing separate from the rest of Homebridge, and lets it restart on its own. Turn it on from the plugin's **⋮ → Bridge Settings** in the Homebridge UI, or add a `_bridge` block yourself:

```json
{
  "platform": "MitsubishiAUNZ",
  "user": "you@example.com",
  "password": "your-password",
  "_bridge": {
    "name": "Heatpump",
    "username": "0E:1A:2B:3C:4D:5E",
    "matter": {},
    "hap": { "enabled": false }
  }
}
```

- The `matter` block goes **inside `_bridge`**. A `matter` block on the main bridge doesn't reach a child bridge.
- `"hap": { "enabled": false }` stops the child bridge also advertising an empty HomeKit bridge. The plugin publishes nothing over HomeKit (HAP), so there's nothing to lose.
- `username` must be unique across your Homebridge install. The Homebridge UI makes one up for you.
- The child bridge has its **own Matter pairing code**, separate from the main bridge's.
- Moving a setup that's already paired into a child bridge means pairing again: the bridge's identity changes, so the old accessories disappear, and their rooms, names and automations need setting up again. Choose before you pair if you can.

### On the main bridge
Add a `matter` block to the Homebridge `bridge` settings, and the heat pump appears under the main bridge's Matter pairing.

## Turn on local control
MAC-568 and MAC-578 Wi-Fi adaptors speak ECHONET Lite, an open local protocol. With it, power, mode, whole-degree setpoints and fan speed go straight to the unit and apply at once, and the unit is read every 5 seconds, so changes made at the wall reach Home quickly too. Through MELView, a change waits for the unit's next check-in, about 30 seconds.

1. In the Wi-Fi Control app, open the unit's **Edit unit** page and switch **EchonetLite** on.
2. Leave **Local Control (ECHONET Lite)** on in the plugin's settings (`echonet`, on by default). The plugin listens on UDP port 3610, so no other app on the Homebridge host may use it.

At startup the log has one line per unit: the name Home shows, its MELView unit ID and room, where local control aims, whether energy is reported, and whether setpoints keep half degrees. Then `Talking to <name> directly over ECHONET Lite` once the unit answers, or why it can't.

MELView is still used to sign in, find your units, and read setpoint limits, which way Auto is running, faults and energy. It takes over by itself whenever the unit stops answering locally. While the unit answers, MELView is checked only once a minute. ECHONET Lite takes whole degrees only, so a half-degree setpoint goes through MELView, while the rest of the same change goes locally. To keep every setpoint local, turn off [half degrees](settings.md#half-degrees).

### Homebridge and the unit on different networks
The adaptor only answers requests from its own subnet. It ignores ECHONET Lite from other subnets, and it refuses MELView's direct LAN command (`/smart`, HTTP 403) from anywhere but a real device on its subnet, including requests your router relays for you. If Homebridge and the units are on different VLANs, there are two ways to get local control:

- **Give the Homebridge host an address on the units' network** (a second interface or VLAN). Everything works, but devices on that network can then reach the host directly.
- **Relay ECHONET Lite through the router.** Three rules, shown here for UniFi, with Homebridge at `10.11.1.240`, the unit at `10.11.3.251` and the router's address on the units' network `10.11.3.254`:
  1. A **masquerade** (source NAT) rule on the units' network for UDP from Homebridge to the unit, port 3610, so the request seems to come from the unit's own subnet.
  2. A **destination NAT** rule on the units' network for UDP from the unit to the router, port 3610, translated to Homebridge, port 3610. The adaptor answers from port 49153 rather than the port it was asked on, so the router cannot match the answer to the request by itself.
  3. A **firewall** rule allowing UDP from the unit to Homebridge, port 3610.

Without local control, everything goes through MELView, which works on any network but is slower.

## Add it to Home
1. Restart Homebridge. The bridge's Matter code appears in the Homebridge UI and the log.
2. In Apple Home, tap **+** → **Add Accessory**, and scan the code or type it in. Google Home, Alexa and SmartThings add it the same way, as a Matter device.
3. If Home lists the bridge twice, choose the one with the **house icon**, named after the bridge. The one named like `Heatpump 4029`, with the **bridge icon**, is the bridge's empty HomeKit side; `"hap": { "enabled": false }` removes it.

Each unit is named after its room in the Wi-Fi Control app. If that name is blank, the unit ID or a MAC address, it's called **Heat Pump**, and its outdoor sensor **Heat Pump Outdoor**. Give each unit its own room name in the app if you have more than one. You can rename them in Home at any time.

> [!TIP]
> Put the outdoor sensor in a different room from the heat pump. Apple Home averages every temperature sensor in a room into that room's temperature, so an outdoor sensor in the same room pulls it toward the outdoor reading. The heat pump's own room temperature isn't affected either way.

## Migrating from the HAP version
Earlier versions of this plugin published over HAP. On the first launch after upgrading, the plugin **removes its old HAP accessories automatically** and republishes each unit over Matter.

> [!IMPORTANT]
> Because Matter is a separate pairing, this is a **breaking change**: the old AC tiles disappear and you must pair the Matter bridge and re-add the units. Room assignments, names, and automations that referenced the old HAP accessories need to be set up again.
