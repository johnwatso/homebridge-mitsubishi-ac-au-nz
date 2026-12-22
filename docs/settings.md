# Settings

Every setting appears in the plugin's settings in the Homebridge UI. In `config.json` they go in the plugin's platform block:

```json
{
  "platform": "MitsubishiAUNZ",
  "user": "you@example.com",
  "password": "your-password",
  "echonet": true,
  "energy": true,
  "outdoorTemperature": false,
  "autoMode": false,
  "ignoreTurnOnFullFan": true,
  "halfDegrees": true,
  "dry": false,
  "pollInterval": 10
}
```

Only `platform`, `user` and `password` are needed. Everything else has a default. For the `_bridge` block that runs the plugin in its own bridge, see [Set it up → Turn on Matter](setup.md#turn-on-matter).

| Setting | Default | What it does |
| :--- | :--- | :--- |
| `platform` | | Must be `MitsubishiAUNZ`. |
| `user` | | Your Mitsubishi Wi-Fi Control (MELView) account email. |
| `password` | | Your Mitsubishi Wi-Fi Control (MELView) account password. |
| `echonet` | `true` | Control and read MAC-568 and MAC-578 adaptors directly over your network, so changes apply at once. Needs EchonetLite switched on for the unit in the Wi-Fi Control app. See [Turn on local control](setup.md#turn-on-local-control). |
| `energy` | `true` | Report energy use and live power to Home, on units with Energy Monitoring. See [Energy](#energy). |
| `outdoorTemperature` | `false` | Add an outdoor temperature sensor for each unit. See [Outdoor temperature](#outdoor-temperature). |
| `autoMode` | `false` | Offer the unit's Auto mode in Home. See [Auto mode](#auto-mode). |
| `ignoreTurnOnFullFan` | `true` | Leave out the 100% fan speed Apple Home adds to every turn-on. See [Fan at turn-on](#fan-at-turn-on). |
| `halfDegrees` | `true` | Keep half-degree setpoints on units that take them. See [Half degrees](#half-degrees). |
| `dry` | `false` | Allow Dry mode on units that report it. Experimental: it maps to Matter's Dry mode, and how Apple Home shows that may change between iOS versions. |
| `pollInterval` | `10` | Seconds between MELView checks, from `5` to `120`. See [Poll interval](#poll-interval). |

## Energy
On units with Energy Monitoring in the Wi-Fi Control app, Home's Energy view (iOS 27 and later) gets the unit's energy use, plus its live power under local control.

- **With local control**, both come from the unit's own meter, which counts in 0.1 kWh steps, so they update every few minutes. Live power is the average over the last step.
- **Without it**, usage comes from MELView's hourly report and can run up to an hour behind, with no live power.

Turn it off with `"energy": false`. For where the numbers come from and what Home shows, see [Energy reporting](energy-reporting.md).

## Outdoor temperature
Adds a separate temperature sensor for each unit, from the outdoor unit's reading in MELView. If readings go missing, the sensor stays and shows an unknown temperature until they come back. Turn it on only for units that report an outdoor temperature in the Wi-Fi Control app.

Put the sensor in a different room from the heat pump in Home; see [Add it to Home](setup.md#add-it-to-home).

## Auto mode
Off by default, because Apple Home sends a choice of Auto on a Matter air conditioner as Cool (Apple feedback FB25164477). With it off, a unit put in Auto at the wall or in the app still shows in Home as heating or cooling, whichever it's doing.

With `"autoMode": true`, Home offers Auto on units that have it. Mitsubishi's Auto keeps a single setpoint, so Home shows equal heating and cooling setpoints, and moving either one sets that target. Auto mode and Auto fan need Homebridge 2.5 or later.

Changing this setting changes what the heat pump offers, and Home keeps the controls it learned when it added the accessory; see [Good to know](troubleshooting.md#good-to-know).

## Fan at turn-on
Apple Home follows every turn-on with a fan speed of 100% of its own, a few milliseconds before or after the "on", whatever the fan was set to. Passed on, that would run the unit at top speed every time it's turned on from Home.

While `ignoreTurnOnFullFan` is on, a 100% that arrives within half a second of turning the unit on from off is left out, and the fan stays as it was. A speed you pick while the unit runs, any other speed, or a named fan mode sent with the turn-on still goes through. To start at full fan, turn the unit on first, then move the slider.

Set it to `false` if a later Home update stops sending the 100%. The log shows whether it still does; see [Reading the log](troubleshooting.md#reading-the-log).

## Half degrees
ECHONET Lite only takes whole degrees, so a half-degree setpoint goes through MELView and waits for the unit's next check-in, about 30 seconds. With `"halfDegrees": false`, setpoints round to the nearest whole degree (21.5° becomes 22°) and apply at once under local control.

## Poll interval
How often the plugin checks MELView for changes made outside Home, such as at the wall. Changes from Home show at once whatever this is set to. While a unit answers over ECHONET Lite, it is read locally every 5 seconds and MELView only once a minute, so this mostly matters for units without local control. Higher values are gentler on the MELView API.
