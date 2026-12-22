# Changelog

All notable changes to this project are documented here. This project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.8.2] - 2026-12-23

A Home automation that turns the heat pump off no longer turns it on when it is
already off.

### Fixed
- **A "turn off" automation no longer turns the heat pump on.** Home sends the
  mode and temperature saved with a scene or automation along with the off, and
  the plugin took the mode as a request to turn on. With the unit already off,
  it started. A mode that arrives within half a second of an off is now left
  out, so the off stands.

### Changed
- **A new README and docs, one topic per page.** The README is now a front
  page: what you get, what you need, a four-step start, and an index. The old
  setup guide is split into [Set it up](docs/setup.md) (requirements to adding
  it in Home, including which of the two entries to pick and local control
  across VLANs), [Settings](docs/settings.md) (every option, with Auto mode,
  energy, the outdoor sensor and the turn-on fan explained),
  [Troubleshooting](docs/troubleshooting.md) (what to expect from Apple Home,
  reading the log, common problems), [How it works](docs/how-it-works.md) and
  [Development](docs/development.md). The setup guide keeps its
  "Migrating from the HAP version" section where older links expect it.
- **Up-to-date descriptions** for the package on npm (it said "Apple
  HomeKit") and for the `energy` and `pollInterval` settings, which predated
  energy from the unit's meter and local reads.

## [1.8.1] - 2026-12-18

The log names units the way Home does and says less, more usefully, and
setpoints can be kept to whole degrees so every change stays local.

### Added
- **Whole-degree setpoints, to keep every change local.** ECHONET Lite has
  whole degrees only, so a half-degree setpoint has to go through MELView and
  waits for the unit's next check-in. With `"halfDegrees": false`, setpoints
  round to the nearest whole degree (21.5° becomes 22°) and apply at once over
  ECHONET Lite. On by default, as before.

### Changed
- **The log names units the way Home does.** A unit with no room name in
  MELView was logged by its Wi-Fi adaptor's MAC address, while Home showed it
  as Heat Pump. Every line now uses the name Home shows, MELView's own messages
  included, which said `unit 277082`.
- **One startup line per unit.** The `ENERGY Capability: … [REPORTING TO HOME]`
  and `Local control: …` lines are one, which also gives the unit ID and
  MELView room once and whether setpoints keep half degrees. The building line
  reads `Found MELView building "Building" [96831] with 1 unit.`
- **A half degree sent through MELView says why.** While the unit answers
  locally, a slow setpoint looked like local control failing; the log now says
  ECHONET Lite takes whole degrees only, and names `halfDegrees`.
- **Home's 100% turn-on fan is explained once.** It comes with every turn-on
  from Home, so the line saying it was left out is logged once, then at debug
  level.
- **MELView failing while the unit answers locally is a warning.** Control and
  readings carry on over ECHONET Lite, so it is no longer logged as an error.

## [1.8.0] - 2026-12-17

Turning the heat pump on from Home no longer runs the fan at full speed, and
the Energy view keeps up with the unit, within minutes instead of an hour.

### Added
- **Energy use within minutes, from the unit's own meter.** Under local control
  the energy total Home is given now follows the unit's lifetime meter, read
  every 5 seconds, so the Energy view moves a few minutes after the unit uses
  it rather than an hour later through MELView. It carries on from the total
  Home already had. While the unit cannot be read locally, MELView's hourly
  report carries the total, and the meter does not count that time twice when
  it is back. A meter that goes backwards or jumps impossibly is counted on
  from, adding nothing.
- **Accessory details like a factory accessory.** Home's accessory settings
  show the indoor unit's model (for example `MSZ-AP71VG(D/KD)2`, as set in the
  Wi-Fi Control app) instead of the Wi-Fi adaptor's, and the adaptor's firmware
  version, read once at startup from the app's Edit unit page. On an accessory
  Home already has, the firmware shows from the second restart after updating:
  Homebridge builds a restored accessory from its cache, which only learns the
  firmware on the first.
- **What Home asked for, in the log.** Each change from Home is logged as it
  arrived, for example `Home asked Heat Pump for on, fan 100% (+26 ms).`,
  above the line that says what was sent to the unit, so the two can be
  compared when the unit does something unexpected.

### Fixed
- **Turning the unit on from Home no longer runs the fan at full speed.**
  Apple Home follows a turn-on with a fan speed of 100% of its own, about 26 ms
  later, whatever the fan was set to (captured live). The plugin sent it, so
  every turn-on from Home put the fan at its top speed. A 100% that arrives
  within half a second of turning the unit on from off is now left out, and the
  fan stays as it was, auto or a set speed. A speed picked in Home while the
  unit runs, a different speed, or a named fan mode with the turn-on is still
  sent. The `ignoreTurnOnFullFan` setting (on by default) turns this off, for
  a Home update that stops sending it.

## [1.7.0] - 2026-12-17

The first stable release since 1.4.0. Coming from 1.4.x, this is the move from
HAP to native Matter: the plugin removes its old HAP accessories, and the Matter
bridge has to be paired in Apple Home. See [1.5.0](#150---2026-10-19) and
[Migrating from the HAP version](docs/setup.md#migrating-from-the-hap-version).

### Added
- **Local control over ECHONET Lite.** MAC-568 and MAC-578 adaptors with
  EchonetLite switched on (Wi-Fi Control app, Edit unit) now get power, mode,
  whole-degree setpoints and fan speed straight over the network, where they
  apply at once instead of on the unit's next MELView check-in, about 30 s
  later. The unit is read locally every 5 seconds, so changes made at the wall
  reach Home quickly too. MELView stays the fallback: it takes over when the
  unit stops answering, and it carries half-degree setpoints, which ECHONET
  Lite cannot express. A value just sent is held in Home until the unit reports
  it, so a reading that has not caught up cannot flip Home back. On by default;
  turn it off with `"echonet": false`. See the setup guide for units on another
  VLAN.
- **Less MELView traffic while a unit answers locally.** MELView is then asked
  for the unit's state once a minute instead of every `pollInterval`, as it
  only adds what ECHONET Lite does not read (a half-degree setpoint, which way
  Auto is running, faults). What MELView still sends skips its `/smart` LAN
  shortcut, which has nothing to add and which a unit on another subnet
  refuses with a needless warning. Both return to normal if the unit stops
  answering locally.
- **Live power in Home's energy view.** A unit under local control reports its
  own energy meter, and the plugin publishes the draw it shows as Matter
  ElectricalPowerMeasurement: 0 W while off, otherwise the average of the
  meter's last 0.1 kWh step over the time it took, so it moves every few
  minutes. It is unknown until the meter has stepped twice after switching on,
  and while the unit cannot be read. Off with `"energy": false`.
- **Heating, cooling or idle.** The thermostat now reports what the unit is
  doing (Matter thermostatRunningState), and idle while MELView says it holds
  off, as when it defrosts or warms up.
- **No Response when the unit cannot be reached.** When the unit answers
  neither ECHONET Lite nor MELView (three failed polls in a row, or MELView
  reporting `COMM`, "This unit is not communicating"), the heat pump and its
  outdoor sensor are marked unreachable, which Home shows as not responding,
  instead of the last known state. They come back as soon as either answers.

### Changed
- **Auto mode is hidden by default.** Apple Home sends a choice of Auto on an
  air conditioner as Cool (FB25164477), so the thermostat no longer offers it.
  A unit put in auto elsewhere shows as heating or cooling, from MELView's
  `automode`. Bring Auto back with `"autoMode": true`. Auto fan stays.
- **Home's changes are sent as one command.** Apple Home sends one tap as
  several writes (on, then Heat, then 22°). They are now collected for 0.8 s
  and sent together, so the unit gets `PW1,MD1,TS22` once instead of three
  commands, and Home is answered at once rather than after MELView replies. A
  command that fails is logged, and Home is shown the unit's real state again.

### Upgrading
- Hiding Auto, and live power on a unit under local control, change the
  accessory's shape, so Homebridge registers it again under the same identity.
  Apple Home keeps the modes it learned when it first added the accessory, so
  Auto stays in Home's mode list on an existing accessory until it is added
  again. On Homebridge 2.5.0,
  the first start after updating can stop the bridge's Matter server
  (`Required dependency NodeActivity is not available`); restart once more.
  Homebridge 2.5.1 does not have this problem.

### Fixed
- **Auto fan shown at 20% coming back from Home was taken as a request for the
  lowest speed.** It is now recognised as the plugin's own state.
- **Apple Home greyed out the fan speed with the fan on Auto.** Auto fan was
  published with no set speed (null), as the Matter spec asks, and Apple Home
  then disables its fan control, leaving no way to pick a speed. Auto fan is now
  shown at the lowest speed, as the original plugin showed it, and the control
  stays usable. Moving it to 0% selects auto fan again. Found in a live test.
- **A burst of fan writes from Apple Home could run the unit at full speed.**
  Apple Home sends one fan change as several writes. Turning the fan to Auto
  arrives as High, then 100%, then Auto, and each was sent to the unit. Only
  the last one is now sent.

## [1.6.0] - 2026-12-16

### Added
- **Auto mode.** Units that can run in auto now offer it in Home, using the
  Thermostat AutoMode feature Homebridge 2.5 added to air conditioners. Mitsubishi
  auto keeps a single target, so Home shows equal heating and cooling setpoints
  (a deadband of 0), and moving either one sets that target, clamped to the
  unit's auto range. The thermostat also reports whether the unit is currently
  heating or cooling (`thermostatRunningMode`, from MELView's `automode`).
- **Auto fan.** Units with auto fan show it as the Matter Auto fan mode, rather
  than as 0%. Choosing Auto, or 0% on the slider, selects it.

### Fixed
- **Low, Medium and High fan modes did nothing.** They were left to a percentage
  change that Matter never sends, so asking Siri or a controller for "low" was
  ignored. They now select the unit's lowest, middle and highest stage.
- **Auto fan looked like a fan that was off, which could send the unit to full
  speed.** In Matter a fan percentage of 0 means the fan is off, and 1.5.x
  showed auto fan as fan mode Off at 0%. A controller that "turns the fan on"
  from there asks for a speed, by default 100%, which the plugin sent as the
  unit's top stage. This is the most likely cause of reports that the plugin
  set the heat pump to maximum fan. Auto fan is now the Auto fan mode with a
  null percentage, as the spec requires, and a running unit's current speed
  shows as its lowest stage rather than 0.
- **The deprecated On fan mode selects auto fan** on units that have it,
  rather than the top speed.
- **A null fan percentage write no longer changes the unit.** The spec says it
  means "no change"; it used to select auto fan.
- **One temperature change could be sent twice.** With AutoMode, Matter keeps
  the cooling setpoint at or above the heating one, so raising heating past
  cooling moves cooling too, and that second change became a second command. A
  setpoint the unit already has is no longer sent again.
- **A three-stage unit's medium speed read as High.** Fan modes are now worked
  out by stage instead of by percentage, so 67% is Medium.

### Changed
- **Requires Homebridge 2.5.0 or newer** (was 2.3.0). Both Auto features are
  composed by the plugin: Homebridge 2.5 does not add fan Auto to an air
  conditioner, whose fan cluster is optional, and skips its own thermostat
  AutoMode step once a device type is composed. On Homebridge without the
  requirements to compose them, the plugin offers neither feature rather than
  failing to register.
- Upgrading from 1.5.x rebuilds the air conditioner once in the new shape, on
  the first start. Verified against a real 1.5.4 cache: it keeps its Matter
  endpoint, so Apple Home should keep its room and automations, and from the
  next start it is restored from cache with both features.
- The plugin's own guard against echoing its state pushes back as commands
  stays. Homebridge 2.5.1 filters those echoes itself, but 2.5.0 does not;
  on 2.5.0 the guard caught every echo in testing and nothing looped.

## [1.5.4] - 2026-10-20

### Fixed
- **An unbounded command loop against MELView.** Homebridge's Matter behaviours
  react to attribute `$Changed` events, and those fire for this plugin's own
  `updateAccessoryState` writes exactly as they do for a controller's. So
  pushing state called the change handlers, each handler sent a command, and
  the command pushed state again: `PW0`, `PW1,MD3`, `PW1,MD1`, round and round
  at ten to twenty MELView calls a second, indefinitely. A single state push
  echoed back as three commands.

  The plugin now records what it pushes and refuses to turn a matching change
  into a command. The match is consumed, one write earning one suppression, and
  a real request clears any outstanding expectation, so a quick on-then-off is
  still obeyed in full.

  This loop predates 1.5.3 and is very likely the cause of the sluggishness
  reported against earlier versions: genuine commands queued behind hundreds of
  spurious ones, and the unit was being told to switch mode and power
  continuously. It went unnoticed because accepted commands were not logged
  above debug level until 1.5.3 made them visible.

## [1.5.3] - 2026-10-20

### Added
- **Startup names where the LAN fast path will aim**, as one info line per
  unit giving the adaptor type and local address, or saying that MELView
  reported no local address. That address is what a unit refusing local
  commands has to be probed at, and finding it should not require debug logs.
- **Accepted commands are logged.** A successful change produced nothing in the
  log above debug level, so there was no sign it had gone through. Each
  accepted command now logs one info line naming the delivery route - applied
  over the LAN, or accepted by MELView for the unit's next poll, which also
  explains why a cloud-delivered change is not instant.

### Changed
- **A refused local endpoint is no longer retried every 15 minutes.** An
  `HTTP 401`/`403` from the unit is the adaptor's settled answer, not a
  transient fault, so the fast path now stands down for that unit until the
  bridge restarts. An unreachable host keeps the 15 minute retry, since it may
  simply be briefly off the network.
- LAN warnings name the **address** that was tried, and a refusal is reported
  as a refusal rather than as a failure to reach the unit.
- **Replaces the speculation in 1.5.2 with a measurement.** 1.5.2 blamed the
  MAC-568IF-E for the `403`; an intermediate note then blamed a possible
  firewall. Probing the adaptor settles it: unknown paths return `404
  Not Found` as `text/plain` while `/smart` returns `403 Forbidden` as
  `text/html` with `Connection: close`, from the same server with no `Server`
  header - path-aware replies from the adaptor itself, on `GET`, `POST` and
  `OPTIONS` alike. The `Connection: close` also explains the `terminated`
  errors seen before 1.5.1. The unit was reachable on port 80 throughout, from
  a host on a different subnet; the setup guide now documents how to tell the
  adaptor's refusal apart from a network problem.

## [1.5.2] - 2026-10-20

### Fixed
- **Commands reached MELView but never the unit.** Every request now carries
  `v: 5`, the API version the Wi-Fi Control app sends on unitcommand,
  unitcapabilities and energyreport alike. Commands were going out as the
  legacy `v: 2`, which MELView accepts and answers `error: "ok"` to without
  ever delivering them, so Home showed the change and the heat pump never
  moved. The login `appversion` likewise moves from the 2021 `5.3.1348` to the
  current `6.5.2258`, and status and capability calls now carry the version
  too, as the app's own bundle does.

### Changed
- **Corrects the 1.5.1 note below.** Requesting `lc` does *not* make the LAN
  request responsible for delivering a command: the Wi-Fi Control app sets
  `lc = 1` for `mac568` adaptors and then deliberately performs no local
  request of its own, yet its commands arrive. MELView delivers on the unit's
  own poll either way, so the LAN request is an accelerator, as originally
  described. The 1.5.1 behaviour is kept regardless, because it is the right
  shape for other reasons: a token is only requested when it can be used, a
  refused fast path is paused for 15 minutes instead of being retried on every
  command, and the re-send is cheap idempotent insurance.
- A MAC-568IF-E answers `HTTP 403 Forbidden` on the local `/smart` endpoint, so
  those units run on MELView delivery. This is now documented rather than
  presented as a misconfiguration to chase.

## [1.5.1] - 2026-10-20

### Fixed
- **Commands no longer go missing when the LAN hop fails.** Sending `lc` asks
  MELView for a local command token and makes the direct LAN request
  responsible for delivering the command - it is not merely a fast path. The
  plugin asked for a token unconditionally, so whenever the LAN request failed
  (or no local IP was known at all, where it was skipped outright) the unit
  never saw the command, while MELView had still answered `ok` and Home kept
  the value it was given. A token is now requested only when the unit's LAN
  address is known, a failed LAN hop re-sends the command for MELView to
  deliver on the unit's own poll, and that unit's local commands pause for 15
  minutes before being tried again.
- A LAN reply the unit cuts short no longer counts as a failure. The Wi-Fi
  adapter hangs up as soon as it has answered, often before finishing the body
  it announced, which Node reports as `terminated`; the status line is already
  proof the unit took the command. Whatever bytes did arrive are kept and
  logged at debug instead of being discarded with the failed read.
- LAN warnings that do matter now name the unit and the underlying cause
  (for example `ECONNREFUSED`) instead of an opaque `fetch failed`.

## [1.5.0] - 2026-10-19

### Fixed
- New accessories use a readable MELView room/unit name, falling back to
  "Heat Pump" when Mitsubishi supplies a MAC address or unit ID as the default name.
  Outdoor sensors use the same name with "Outdoor" appended.
- Fan codes for one-, three-, and four-stage units now match Mitsubishi's
  Wi-Fi Control app. Rounded Matter percentages round-trip without jumping
  speeds, and units without auto fan use their lowest speed for 0%.
- Slow status polls no longer overwrite newer accepted commands; polling
  pauses while commands are queued.
- Temperature writes are clamped to the limits of the mode the unit will
  actually run in, resolved after any queued mode change rather than from the
  setpoint Home happened to write. Capability-supplied limits and whole/
  half-degree support are honoured, and a heating target above the cooling
  maximum is no longer displayed too low.
- An enabled outdoor sensor keeps its identity when a startup reading is
  missing, reporting an unknown temperature until readings resume.
- Max-Age cookies expire relative to creation; late failures from old sessions
  no longer discard a newer login. Invalid JSON response shapes are rejected
  before replacing state or processing the accessory inventory, while
  temperatures reported as numbers and capabilities with optional fields
  missing are still accepted. A capabilities payload without a fan stage count
  falls back to the one in the status response instead of assuming five.
- Discovery cannot schedule new retry/poll timers after shutdown.
- Updated the locked development dependency `brace-expansion` to 5.0.12 and
  synchronised the lockfile's Homebridge engine requirement.

### Changed
- Replaced the `nodemon` development dependency with `tsc --watch` and Node's
  built-in `--watch-path`, removing the last dependency chain flagged by
  `npm audit`. `npm run watch` behaves as before: it builds, links, then
  recompiles and restarts Homebridge (`-I -D`) on every source edit.
- Commands for each unit are now sent in order, so closely grouped Matter writes
  cannot race each other.
- A failed or MELView-rejected command no longer mutates the cached accessory
  state as though the unit accepted it.
- Direct LAN follow-up requests now report non-success HTTP responses as
  failures instead of logging them as successful.
- A malformed login response no longer leaves behind an auth cookie that makes
  the next discovery attempt skip login.
- Setup and modernization docs now consistently state the Homebridge 2.3+
  requirement and document the shipped energy option.

## [1.4.1] - 2026-09-15

### Fixed
- **The air conditioner failed to register with Matter**, so it didn't appear
  in Home ("Behaviors have errors"). Homebridge's Matter air conditioner has a
  thermostat without the AutoMode feature and a fan without the Auto feature.
  The plugin set `minSetpointDeadBand`, `thermostatRunningMode`, the Auto
  system mode, the Auto fan mode and the `OffLowMedHighAuto` fan sequence,
  all of which Matter rejects without those features. They're no longer set:
  - a unit running in auto shows as heating or cooling
  - auto fan is shown as 0%, and setting 0% selects it

  Checked against Homebridge 2.4's registration pipeline with matter.js for
  every mode, fan and capability combination.

## [1.4.0] - 2026-09-15

### Added
- **Energy reporting for iOS 27+ Apple Home.** Units with MELView Energy
  Monitoring now publish cumulative energy (the Matter Electrical Energy
  Measurement cluster) from MELView's hourly `energyreport.aspx` data. The
  total is persisted per unit so it survives restarts. Turn it off with the new
  `energy` option. An AC that's already paired may only show energy after a
  second Homebridge restart, once the new cluster is in the Matter cache.

### Fixed
- **Home commands work again after a restart on Homebridge 2.3+.** Cached
  accessories were passed to `updatePlatformAccessories`, which only merges
  metadata. Homebridge 2.3+ restores cached accessories with placeholder
  handlers and expects them to be registered again, so commands from Home were
  never attached. Every discovered accessory is now registered, which attaches
  the handlers to the restored endpoint without re-pairing.
- **Recovers when MELView is unreachable at startup.** Discovery used to run
  once, so a bridge that booted before the internet was up (e.g. after a power
  cut) stayed unresponsive until restarted. Discovery now retries with backoff
  (30s, doubling to 10 minutes).
- **A unit that briefly fails to set up is no longer removed from Home.** On
  multi-unit accounts its accessories were treated as stale and unregistered,
  losing its room, scenes and automations. It's now kept and retried.
- **Polls no longer overlap, and outages don't flood the log.** A slow MELView
  reply can't stack polls on top of each other. A failing unit logs one error,
  then a message when MELView is reachable again, instead of an error every
  poll.

### Changed
- **Requires Homebridge 2.3.0 or later** for the Matter electrical measurement
  clusters.

## [1.3.0] - 2026-08-13

First release of the fork since the HAP→Matter migration. No configuration
changes are required to upgrade.

### Fixed
- **The MELView session is now actually refreshed.** `authWillExpire()` compared
  `Cookie.expiryTime()` — an absolute timestamp — against zero, so it was always
  false and the auth token was never renewed. Once MELView expired the cookie,
  every poll failed with "Unable to find accessory status" until Homebridge was
  restarted. The session is now refreshed five minutes ahead of expiry, and
  re-established once if MELView rejects it mid-session (it answers an expired
  session with an HTML login page under a 200 rather than a 401).
- **The auth cookie is parsed correctly.** It was read from a JSON-stringified
  array of headers, which produced the cookie key `["auth`. Each `Set-Cookie`
  header is now parsed individually.
- **Thermostat updates are no longer silently dropped.** MELView's single
  setpoint was written to both the Matter heating and cooling attributes without
  clamping, so a heat-mode setpoint below the cooling minimum raised a
  `ConstraintError` that discarded the whole thermostat update — including mode
  and room temperature. Each setpoint is now clamped into its own range.
- **Requests can no longer hang or fail opaquely.** All MELView calls now have
  timeouts (15s cloud, 2s LAN), check the HTTP status, and report a named cause
  instead of throwing a `SyntaxError` from parsing an error page as JSON.
- **The LAN shortcut is skipped when no local IP is known**, instead of
  requesting `http://undefined/smart`.

### Added
- **The `dry` config option now works.** It was documented but read by nothing.
  Dry mode is accepted when the unit reports `hasdrymode` *and* the option is
  enabled, as the setup guide already described.
- **Mode requests are matched to the unit.** `hasautomode`, `hasdrymode` and
  `hascoolonly` gate inbound mode changes, so a mode the hardware can't do is
  refused and the real state is pushed back rather than sent as a command the
  unit ignores.
- Tests for the MELView client (session handling, retry behaviour, error
  reporting) against a stubbed `fetch`, and a parity test pinning the
  hand-written Matter enum values to the spec definitions. 19 tests to 38.

### Changed
- Cluster state is typed with Homebridge's exported `ThermostatState` and
  `FanControlState`, so a mistyped attribute name is a compile error rather than
  a silent no-op.
- Fan changes send the MELView fan code directly instead of round-tripping
  through a slider percentage.
- Discovery no longer logs in twice at startup, and failures report their cause.
- CI runs on Node 22/24 and actually runs the test suite; the release job runs
  on a Node version where `prepublishOnly` can succeed. Both previously could
  not have passed.
- Dropped `node-fetch` in favour of Node's global `fetch`; moved to ESLint 10
  flat config.
- The published tarball is now an explicit allowlist, so local editor settings
  and test sources are no longer shipped.

## [1.2.6] and earlier

Not published to npm. See the
[commit history](https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/commits/main)
and [what changed vs the original](docs/modernization.md) for the fork's
Homebridge 2.0 modernisation and the HAP→Matter migration.

[Unreleased]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/compare/v1.8.2...HEAD
[1.8.2]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.8.2
[1.8.1]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.8.1
[1.8.0]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.8.0
[1.7.0]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.7.0
[1.6.0]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.6.0
[1.5.4]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.5.4
[1.5.3]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.5.3
[1.5.2]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.5.2
[1.5.1]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.5.1
[1.5.0]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.5.0
[1.4.1]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.4.1
[1.4.0]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.4.0
[1.3.0]: https://github.com/johnwatso/homebridge-mitsubishi-ac-au-nz/releases/tag/v1.3.0
