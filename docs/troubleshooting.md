# Troubleshooting

What to expect from Apple Home and Homebridge, how to read the plugin's log, and fixes for common problems.

## Good to know
- **Auto mode is hidden by default.** Apple Home sends a choice of Auto on a Matter air conditioner as Cool (Apple feedback FB25164477). A unit put in Auto at the wall or in the app still shows as heating or cooling, whichever it's doing. See [Settings → Auto mode](settings.md#auto-mode).
- **Home remembers an accessory's controls from when it was added.** When an update or a setting changes what the heat pump offers (Auto shown or hidden, energy or live power added), Homebridge registers it again under the same identity, so Home keeps it in its room with its name. Home keeps showing the controls it learned first, though, until the bridge is removed from Home and added again. Restarting the Apple TV doesn't refresh them.
- **On Homebridge 2.5.0**, the first start after such a change can stop the bridge's Matter server (`Required dependency NodeActivity is not available` in the log). Restart once more and it comes up normally. Homebridge 2.5.1 doesn't have this problem.
- **Apple Home sends 100% fan with every turn-on.** The plugin leaves it out, so the fan stays as it was. To start at full fan, turn the unit on first, then move the slider. See [Settings → Fan at turn-on](settings.md#fan-at-turn-on).
- **Energy moves in 0.1 kWh steps.** That's how the unit's meter counts, so usage and live power update every few minutes, not every second. Home counts use from when it added the heat pump. Without local control, usage comes from MELView and runs up to an hour behind, with no live power. Apple Home may count an accessory that comes through a bridge only toward the whole-home total. See [Energy reporting](energy-reporting.md).
- **Half-degree setpoints go through MELView.** ECHONET Lite only takes whole degrees, so a half degree takes about 30 seconds to reach the unit. To round to whole degrees instead, see [Half degrees](settings.md#half-degrees).
- **Swing isn't available.** Homebridge's Matter fan control has no swing (`rockSetting`) handler, so swing was dropped in the move to Matter.
- **Units without Auto fan** use their lowest speed when the slider is at 0%. Turn the unit off with its power control.
- **Dry mode is best-effort.** It maps to Matter's Dry mode, and how Apple Home shows that isn't guaranteed across iOS versions.
- **Matter in Homebridge is still experimental**, so behaviour may change with Homebridge updates.
- **An internet connection is needed.** MELView is still used to sign in and find the units, even with local control.

## Reading the log
Each change from Home is logged as it arrived, above what was sent to the unit:

```text
Home asked Heat Pump for on, fan 100% (+26 ms).
Home added a 100% fan to turning Heat Pump on, as it does by itself - keeping the fan as it was ("ignoreTurnOnFullFan").
Applied PW1 to Heat Pump directly over ECHONET Lite.
```

- **`Home asked`** lists what Home sent for one change, each part with its delay after the first. A part marked `(its own value, ignored)` was Home repeating what the plugin had just given it.
- **`Home sent a mode along with turning … off`** means a scene or automation turned the unit off and sent its saved mode too. The mode is left out, because a mode would turn the unit on.
- **`Applied`** is what went to the unit over ECHONET Lite: `PW` power, `MD` mode, `TS` setpoint, `FS` fan speed.
- **`MELView accepted`** is the same for a change sent through MELView, which the unit applies on its next check-in.

Compare the lines to tell whether something came from Home or from the plugin. For more detail on every command and poll, turn on Homebridge debug logging (`-D`).

## Common problems
- **`Matter is not enabled for this bridge`.** Add a `matter` block to the bridge the plugin runs on. In a child bridge it goes inside `_bridge`, not on the main bridge. See [Turn on Matter](setup.md#turn-on-matter).
- **The heat pump doesn't appear after pairing.** Check you added the Matter bridge, not its empty HomeKit side (see [Add it to Home](setup.md#add-it-to-home)), and that the log shows the accessory being registered. Give it a moment to publish.
- **Home won't add the bridge, or stays on "connecting".** The bridge takes a new pairing only when it has none. Removing the bridge from Home can leave behind the iPhone keychain's own pairing, and then the bridge still counts as paired. Remove it under **Settings → General → Matter Accessories** on the iPhone too. If that doesn't clear it, unpair the bridge's Matter pairing in the Homebridge UI's settings, restart the bridge, and add it again.
- **`Plugin has not been configured`.** Add your Wi-Fi Control `user` and `password` in the plugin's settings.
- **Sign-in fails, or token errors.** Check the email and password work in the Wi-Fi Control app; you may need to reset the password with Mitsubishi. The session is renewed automatically before it expires, and once more if MELView rejects it mid-session, so restarting the bridge shouldn't be needed.
- **No local control (`Could not reach … over ECHONET Lite`, or no `Talking to … directly` line at startup).** Check EchonetLite is on for the unit in the Wi-Fi Control app, that the Homebridge host can reach the unit, and that nothing else on the host uses UDP port 3610. If they're on different networks, see [Homebridge and the unit on different networks](setup.md#homebridge-and-the-unit-on-different-networks). Everything still works through MELView meanwhile, just slower.
- **`Unable to refresh … from MELView` or `Unable to access unit … via direct LAN interface`.** Usually network reachability between the Homebridge host and the unit: check VLAN and firewall rules. The message names the unit and the cause (an HTTP status, a timeout, or a socket error such as `ECONNREFUSED`). The command isn't lost: the log shows it re-sent for MELView to deliver. See [How it works → MELView's LAN shortcut](how-it-works.md#melviews-lan-shortcut) to check what is answering at the unit's address.
- **Home accepts a change but the unit never responds.** MELView silently drops commands sent with an old API version. Turn on debug logging (`-D`) and check the `cmd:` line carries `"v":5`. See [How it works → MELView's API version](how-it-works.md#melviews-api-version).
- **A unit disappeared.** The plugin removes an accessory only when MELView really stops reporting the unit; a one-off empty or failed response is ignored. If a unit was removed in the Wi-Fi Control app, it's removed here too.
