import path from 'node:path';

import {FanControlState, MatterAccessory, ThermostatState} from 'homebridge';

import {MelviewMitsubishiHomebridgePlatform} from './platform';
import {Range, State, Unit, WorkMode} from './data';
import {applyCommandResponse} from './data';
import {Command, CommandFanCode, CommandPower, CommandTemperature, CommandWorkMode} from './melviewCommand';
import {
    applyCloudTotal,
    applyHourlyUsage,
    applyMeterReading,
    emptyLedger,
    EnergyLedger,
    EnergyLedgerStore,
    energyPollStartDate,
    parseHourlyUsage,
    publishedWh,
} from './energy';
import {fanCodeForLevel, hasAutoFan} from './fanMapping';
import {
    LocalReading,
    parseCommand,
    READ_EPCS,
    readingFromProperties,
    stateFieldFor,
    toEchonetProperty,
} from './echonetMapping';
import {Property} from './echonet';
import {PowerEstimator} from './power';
import {
    AUTO_SETPOINT_DEADBAND,
    autoModeLimits,
    clampToRange,
    controlSequenceFor,
    exposesAutoMode,
    fanCodeToFanMode,
    fanCodeToPercent,
    FanMode,
    fanModeToFanCode,
    FanModeSequence,
    fromCentiDegrees,
    ModeSupport,
    RunningState,
    runningStateFor,
    modeSupportFor,
    occupiedSetpoints,
    percentToFanCode,
    runningModeFor,
    SetpointLimits,
    systemModeToCommand,
    toCentiDegrees,
    workModeToSystemMode,
} from './matterMapping';

const OUTDOOR_PLAUSIBLE_MIN = -40;
const OUTDOOR_PLAUSIBLE_MAX = 50;

// Fallback setpoint ranges (°C) if MELView doesn't report them.
const DEFAULT_COOL_RANGE: Range = {min: 16, max: 31};
const DEFAULT_HEAT_RANGE: Range = {min: 10, max: 31};

/**
 * How Home's writes are grouped into MELView commands. Apple Home sends one
 * change as several writes: turning the unit on in Heat arrives as on, then
 * Heat, then a setpoint, and turning a fan to Auto as High, 100%, then Auto.
 * Writes are collected until they have been quiet for settleMs (but no longer
 * than maxWaitMs after the first), then sent as one command holding the last
 * value of each kind, so the unit gets one change, never the steps on the way.
 *
 * Handlers answer Home once a write is queued, not once MELView accepts it,
 * as the original plugin did. Matter runs the reactions to one attribute one
 * at a time, so a handler that waited would hold back the rest of a burst
 * (High then Auto both write fanMode) until its own batch had gone, and the
 * burst could never be grouped. A batch MELView rejects is logged and Home is
 * given the unit's real state back. handlersWaitForSend makes handlers wait,
 * for tests that check what was sent once a handler returns.
 *
 * Mutable so tests can shorten it.
 */
export const commandTiming = {settleMs: 800, maxWaitMs: 2000, handlersWaitForSend: false};

/** The kind of a MELView command ('PW', 'MD', 'TS', 'FS', ...), for merging. */
function commandKind(command: Command): string {
    return /^[A-Z]+/.exec(command.execute())?.[0] ?? command.execute();
}

/**
 * One command per kind, holding the last value asked for, in the order the
 * kinds were first asked for: PW1, PW1, MD1, TS22 becomes PW1, MD1, TS22.
 */
export function mergeCommands(commands: Command[]): Command[] {
    const byKind = new Map<string, Command>();
    for (const command of commands) {
        // Replacing a key keeps its place, so the first request sets the order.
        byKind.set(commandKind(command), command);
    }
    return [...byKind.values()];
}

/**
 * How local control over ECHONET Lite paces itself. The unit is read every
 * pollMs; after three missed answers it is left to MELView and asked again
 * every retryMs (every probeRetryMs while it has never answered, since then it
 * is usually not set up for it). A value just sent is held for holdMs when it
 * went locally, cloudHoldMs when it went through MELView (the unit only gets
 * those on its next check-in), unless the unit reports it sooner.
 *
 * Mutable so tests can shorten it.
 */
export const localTiming = {
    pollMs: 5000,
    retryMs: 60 * 1000,
    probeRetryMs: 5 * 60 * 1000,
    failuresBeforeDown: 3,
    holdMs: 20 * 1000,
    cloudHoldMs: 2 * 60 * 1000,
    /** MELView keeps half degrees; trust its setpoint again this long after a local one. */
    melviewSetpointStaleMs: 10 * 60 * 1000,
    /**
     * How often MELView is asked while the unit answers locally. It then only
     * adds what ECHONET does not read (a half degree, which way Auto is
     * running, faults), none of which needs pollInterval's pace.
     */
    melviewPollWhileLocalMs: 60 * 1000,
};

/** Homebridge's thermostat state, with the optional relay state it does not type. */
type ThermostatStateWithRunning = ThermostatState & {thermostatRunningState?: RunningState};

/**
 * MELView polls that may fail in a row before a unit no longer reached locally
 * is shown in Home as not responding.
 */
const MELVIEW_FAILURES_BEFORE_UNREACHABLE = 3;

/** Adaptors that speak ECHONET Lite, as the Wi-Fi Control app offers it. */
const ECHONET_ADAPTORS = ['mac568', 'mac578'];

type HeldField = 'power' | 'setmode' | 'setfan' | 'settemp';
const HELD_FIELDS: HeldField[] = ['power', 'setmode', 'setfan', 'settemp'];

function sameValue(field: HeldField, a: number, b: number): boolean {
    // ECHONET reads whole degrees, so a half-degree setpoint reads as either neighbour.
    return field === 'settemp' ? Math.abs(a - b) <= 0.5 : a === b;
}

interface PendingWrite {
    build: () => Command[] | undefined;
    resolve: () => void;
    reject: (error: unknown) => void;
    /** Writes the batch looks at together: a turn-on, a running mode, a fan percentage of 100, any other fan write. */
    kind?: 'turnOn' | 'mode' | 'fullFan' | 'fan';
    /** When it arrived. */
    at: number;
}

/**
 * Apple Home adds a fan write of 100% to a turn-on by itself, 26 ms after the
 * on in a live capture, whatever the fan was set to; a fan change made in Home
 * is a separate action. A 100% this close to the on is taken as Home's.
 */
export const TURN_ON_FAN_WINDOW_MS = 500;

/**
 * A Home scene or automation that turns the unit off also sends the mode and
 * setpoint saved with it, the mode about 20 ms after the off in a live capture.
 * A mode this close to an off is taken as part of it, not as a turn-on.
 */
export const TURN_OFF_MODE_WINDOW_MS = 500;

/** Matter SystemMode and FanMode values, named for the log. */
const SYSTEM_MODE_NAMES: Record<number, string> = {
    0: 'Off', 1: 'Auto', 3: 'Cool', 4: 'Heat', 5: 'Emergency Heat', 6: 'Precooling', 7: 'Fan Only', 8: 'Dry', 9: 'Sleep',
};
const FAN_MODE_NAMES: Record<number, string> = {0: 'Off', 1: 'Low', 2: 'Medium', 3: 'High', 4: 'On', 5: 'Auto', 6: 'Smart'};

/** Prefer the user's MELView name over the Wi-Fi module's default MAC label. */
function accessoryName(device: Unit): string {
    const candidates = [device.room, device.name, device.capabilities?.unitname, device.state?.unitname];
    for (const candidate of candidates) {
        const name = typeof candidate === 'string' ? candidate.trim() : '';
        const compact = name.replace(/[:.\s-]/g, '');
        if (name && name !== device.unitid && !/^[a-f\d]{12}$/i.test(compact)) {
            return name;
        }
    }
    return 'Heat Pump';
}

/**
 * Owns one Mitsubishi unit's Matter representation: it builds the Matter
 * accessory descriptors (RoomAirConditioner + optional outdoor TemperatureSensor),
 * wires Home->device command handlers, and pushes device->Home state from the
 * MELView poll. Replaces the previous HAP service layer.
 */
export class MelviewMatterAccessory {
    public readonly acUuid: string;
    public readonly outdoorUuid?: string;
    /** The name Home shows, which the log uses too: MELView's room may be a MAC. */
    readonly displayName: string;
    private readonly modeSupport: ModeSupport;
    /** The thermostat carries Matter's AutoMode feature (Homebridge 2.5+), for units that can run in auto. */
    private readonly autoMode: boolean;
    /** Leave out the 100% fan Home adds to a turn-on (`ignoreTurnOnFullFan`, on unless set false). */
    private readonly ignoreTurnOnFullFan: boolean;
    /** Setpoints keep half degrees: the unit takes them and `halfDegrees` is not set false. */
    private readonly halfDegrees: boolean;
    /** The turn-on fan has been explained at info once; later ones go to debug. */
    private turnOnFanExplained = false;
    /** The fan cluster carries Matter's Auto feature (Homebridge 2.5+), for units with auto fan. */
    private readonly autoFan: boolean;
    private lastFaultKey?: string;

    /** Set only when the unit reports energy monitoring and it isn't disabled in config. */
    private readonly energyStore?: EnergyLedgerStore;
    private energyLedger: EnergyLedger = emptyLedger();
    /** False until a ledger is restored or the first report arrives, so Home sees null, not a fake 0. */
    private energyKnown = false;
    /** When the unit's meter was last read over ECHONET Lite; 0 before that. */
    private meterReadAt = 0;
    private pollInFlight = false;
    /** True while polls are failing, so an outage is logged once rather than every poll. */
    private pollFailing = false;
    /** Home may send related writes together; keep each unit's MELView commands ordered. */
    private commandQueue: Promise<void> = Promise.resolve();
    private pendingCommands = 0;
    private commandRevision = 0;
    /** Writes waiting to be grouped into the next command. */
    private pendingWrites: PendingWrite[] = [];
    private batchTimer?: NodeJS.Timeout;
    private firstWriteAt = 0;
    private lastWriteAt = 0;
    /** When Home last asked for off, with no on since; 0 otherwise. */
    private offAskedAt = 0;

    /** The unit's address for ECHONET Lite, when its adaptor speaks it and the listener is up. */
    private readonly localAddress?: string;
    /** unknown: not asked yet or never answered; ok: answering; down: stopped answering. */
    private localState: 'unknown' | 'ok' | 'down' = 'unknown';
    private localFailures = 0;
    private localRetryAt = 0;
    private localPollInFlight = false;
    /** Values just sent that the unit's own reading may not show yet. */
    private readonly holds = new Map<HeldField, {value: number; until: number}>();
    private lastLocalSetpointAt = 0;
    private lastMelviewPollAt = 0;
    private melviewFailures = 0;
    /** What Home was last told about reachability, or undefined before the first word. */
    private reachable?: boolean;
    /** Live power from the unit's meter: only for a unit read over ECHONET Lite with energy on. */
    private readonly livePower: boolean;
    private readonly power = new PowerEstimator();
    private lastActivePowerMw: number | null = null;

    private static readonly DEFAULT_POLL_SECONDS = 10;
    private static readonly MIN_POLL_SECONDS = 5;
    private static readonly MAX_POLL_SECONDS = 120;
    /** A meter read this recently is taken to be counting what MELView reports. */
    private static readonly METER_LIVE_MS = 60 * 1000;
    /** MELView buckets usage hourly, so there's nothing to gain from polling energy often. */
    private static readonly ENERGY_POLL_MS = 15 * 60 * 1000;

    constructor(
        private readonly platform: MelviewMitsubishiHomebridgePlatform,
        private readonly device: Unit,
    ) {
        this.displayName = accessoryName(device);
        this.acUuid = this.matter.uuid.generate(device.unitid);
        this.modeSupport = modeSupportFor(device.capabilities, Boolean(platform.config.dry));
        // Without the requirements to compose them (Homebridge before 2.4), the
        // Auto features are left out entirely: declaring their attributes on the
        // stock type would make Matter refuse the accessory.
        const composable = this.matter.deviceRequirements?.RoomAirConditioner !== undefined;
        // Apple Home sends a choice of Auto on an air conditioner as Cool, so
        // Auto is only shown when asked for.
        this.autoMode = composable && exposesAutoMode(this.modeSupport) && platform.config.autoMode === true;
        this.autoFan = composable && hasAutoFan(device.capabilities);
        this.ignoreTurnOnFullFan = platform.config.ignoreTurnOnFullFan !== false;
        if (this.exposesOutdoor()) {
            this.outdoorUuid = this.matter.uuid.generate(device.unitid + '-outdoor');
        }
        this.halfDegrees = device.capabilities?.halfdeg === 1 && platform.config.halfDegrees !== false;
        let energy = 'no energy monitoring';
        if (device.capabilities?.hasenergy === 1) {
            if (platform.config.energy === false) {
                energy = 'energy off in config';
            } else {
                this.energyStore = new EnergyLedgerStore(
                    path.join(platform.api.user.storagePath(), 'mitsubishi-ac-au-nz'), device.unitid);
                const restored = this.energyStore.load();
                this.energyLedger = restored ?? emptyLedger();
                this.energyKnown = restored !== undefined;
                energy = 'energy reported to Home';
            }
        }
        // Say up front where local control will aim, and with what. When a unit
        // does not answer, this is the address to check and the adaptor family
        // to look up - without needing debug logs.
        const localip = device.capabilities?.localip;
        const adaptor = device.capabilities?.adaptortype ?? 'unknown adaptor';
        if (localip && platform.echonet && ECHONET_ADAPTORS.includes(adaptor)) {
            this.localAddress = localip;
        }
        this.livePower = this.localAddress !== undefined && platform.config.energy !== false;
        const local = !localip ? 'no local address reported, so MELView only' :
            this.localAddress ? `local control over ECHONET Lite to ${adaptor} at ${localip}` :
                `${adaptor} at ${localip}, ${platform.echonet ? 'which has no ECHONET Lite' : 'ECHONET Lite off in config'}` +
                ', so MELView only';
        // Once, the identities the rest of the log does not repeat: the unit ID
        // MELView's own messages use, and MELView's room when Home shows another name.
        const room = device.room?.trim();
        const known = room && room !== this.displayName ? `unit ${device.unitid}, "${room}" in MELView` :
            `unit ${device.unitid}`;
        const setpoints = this.halfDegrees ? 'half-degree setpoints' :
            device.capabilities?.halfdeg === 1 ? 'whole-degree setpoints (halfDegrees off in config)' :
                'whole-degree setpoints';
        this.platform.log.info(`${this.displayName} (${known}): ${local}; ${energy}; ${setpoints}.`);
    }

    private get matter() {
        return this.platform.api.matter!;
    }

    private get state(): State {
        return this.device.state!;
    }

    /** All Matter accessories this unit publishes (AC, plus outdoor sensor if enabled). */
    public buildAccessories(): MatterAccessory[] {
        const accessories: MatterAccessory[] = [this.buildAcAccessory()];
        if (this.outdoorUuid) {
            accessories.push(this.buildOutdoorAccessory());
        }
        return accessories;
    }

    public uuids(): string[] {
        return this.outdoorUuid ? [this.acUuid, this.outdoorUuid] : [this.acUuid];
    }

    // ---- Descriptor builders -------------------------------------------------

    private buildAcAccessory(): MatterAccessory {
        const onOff = {onOff: this.state.power === 1};
        const thermostat = this.thermostatState(true);
        const fanControl = this.fanState();
        this.recordPushed(onOff, thermostat, fanControl);
        return {
            UUID: this.acUuid,
            displayName: this.displayName,
            deviceType: this.acDeviceType(),
            serialNumber: this.device.unitid,
            manufacturer: 'Mitsubishi Electric',
            model: this.model(),
            ...(this.device.adaptorVersion ? {firmwareRevision: this.device.adaptorVersion} : {}),
            context: {unitid: this.device.unitid},
            clusters: {
                onOff,
                // Spread so the typed cluster states satisfy the descriptor's
                // index-signature fallback; the helpers themselves stay strict.
                thermostat: {...thermostat},
                fanControl: {...fanControl},
                // Declaring cumulativeEnergyImported is what makes Homebridge add the
                // ElectricalEnergyMeasurement cluster (Imported + Cumulative features).
                ...(this.energyStore ?
                    {electricalEnergyMeasurement: {cumulativeEnergyImported: this.energyMeasurement()}} : {}),
                // Declaring activePower is what makes Homebridge add the
                // ElectricalPowerMeasurement cluster, for Home's live power.
                ...(this.livePower ? {electricalPowerMeasurement: {activePower: this.lastActivePowerMw}} : {}),
            },
            handlers: {
                onOff: {
                    on: () => {
                        this.offAskedAt = 0;
                        return this.handle('on', 'onOff', true,
                            () => this.queueCommands(() => [new CommandPower(1, this.device, this.platform)], 'turnOn'));
                    },
                    off: () => {
                        // Noted even when it is then ignored as an echo: a mode sent with it must still not turn the unit on.
                        this.offAskedAt = Date.now();
                        return this.handle('off', 'onOff', false,
                            () => this.command(new CommandPower(0, this.device, this.platform)));
                    },
                },
                thermostat: {
                    systemModeChange: (a: {systemMode: number}) =>
                        this.handle(`mode ${SYSTEM_MODE_NAMES[a.systemMode] ?? a.systemMode}`, 'systemMode', a.systemMode,
                            () => this.applySystemMode(a.systemMode)),
                    occupiedCoolingSetpointChange: (a: {occupiedCoolingSetpoint: number}) =>
                        this.handle(`cooling setpoint ${a.occupiedCoolingSetpoint / 100}°`, 'occupiedCoolingSetpoint',
                            a.occupiedCoolingSetpoint, () => this.applySetpoint(a.occupiedCoolingSetpoint, WorkMode.COOL)),
                    occupiedHeatingSetpointChange: (a: {occupiedHeatingSetpoint: number}) =>
                        this.handle(`heating setpoint ${a.occupiedHeatingSetpoint / 100}°`, 'occupiedHeatingSetpoint',
                            a.occupiedHeatingSetpoint, () => this.applySetpoint(a.occupiedHeatingSetpoint, WorkMode.HEAT)),
                },
                fanControl: {
                    percentSettingChange: (a: {percentSetting: number | null}) =>
                        this.handle(`fan ${a.percentSetting === null ? 'unset' : a.percentSetting + '%'}`, 'percentSetting',
                            a.percentSetting, () => this.applyFanPercentWrite(a.percentSetting)),
                    fanModeChange: (a: {fanMode: number}) =>
                        this.handle(`fan ${FAN_MODE_NAMES[a.fanMode] ?? a.fanMode}`, 'fanMode', a.fanMode,
                            () => this.applyFanMode(a.fanMode)),
                },
            },
        };
    }

    /**
     * The stock Room Air Conditioner, with Matter's Auto features composed in
     * for a unit that has them.
     *
     * Composing both here, rather than leaving them to Homebridge, is
     * deliberate. FanControl is optional on this device type, so Homebridge
     * 2.5's own fan Auto step finds no fan cluster to add Auto to, and
     * registration then fails on the Auto fan mode. Once the device type is
     * composed, Homebridge also skips its own thermostat AutoMode step, so that
     * has to be composed here too. Homebridge records the chosen features with
     * its cache, so a restart restores the same shape.
     */
    private acDeviceType(): MatterAccessory['deviceType'] {
        const stock = this.matter.deviceTypes.RoomAirConditioner;
        if (!this.autoMode && !this.autoFan) {
            return stock;
        }
        const requirements = this.matter.deviceRequirements.RoomAirConditioner;
        const composed = [
            ...(this.autoMode ? [requirements.ThermostatServer.with('Heating', 'Cooling', 'AutoMode')] : []),
            ...(this.autoFan ? [requirements.FanControlServer.with('Auto')] : []),
        ];
        return stock.with(...composed);
    }

    /** The indoor unit's model when MELView knows it, as a factory accessory names itself. */
    private model(): string {
        const capabilities = this.device.capabilities;
        const name = typeof capabilities?.modelname === 'string' ? capabilities.modelname.trim() : '';
        return name || capabilities?.adaptortype || 'Mitsubishi AC';
    }

    private buildOutdoorAccessory(): MatterAccessory {
        return {
            UUID: this.outdoorUuid!,
            displayName: `${this.displayName} Outdoor`,
            deviceType: this.matter.deviceTypes.TemperatureSensor,
            serialNumber: `${this.device.unitid}-outdoor`,
            manufacturer: 'Mitsubishi Electric',
            model: 'Outdoor Temperature',
            context: {unitid: this.device.unitid},
            clusters: {
                temperatureMeasurement: {measuredValue: this.outdoorCentiDegrees()},
            },
        };
    }

    /**
     * Cluster values this plugin last pushed into Matter.
     *
     * Homebridge's Matter behaviours react to attribute `$Changed` events (see
     * `ThermostatBehavior.initialize`), and those fire for this plugin's own
     * `updateAccessoryState` writes exactly as they do for a controller's. Left
     * unguarded, pushing state calls the change handlers, each handler sends a
     * command, and the command pushes state again - an unbounded command loop
     * against MELView, several calls a second.
     *
     * A change equal to what was just pushed is therefore this plugin's own
     * echo and must not become a command. Dropping it costs nothing: a genuine
     * request for a value the unit already holds is a no-op, and every poll
     * refreshes these values from the unit's real state.
     */
    private lastPushed: Record<string, unknown> = {};
    /** Home's writes since the last batch went out, for the log. */
    private heard: {what: string; at: number}[] = [];

    /** Remember pushed values before the push, since the events fire during it. */
    private recordPushed(...states: object[]): void {
        Object.assign(this.lastPushed, ...states);
    }

    /**
     * Whether this change is the plugin's own echo rather than a real request.
     *
     * A push produces at most one `$Changed` event per attribute it alters, so
     * the match is consumed: one write earns one suppression. That matters for
     * a rapid genuine toggle - without consuming, a pushed `off` would go on
     * swallowing every later request to turn off.
     */
    private isEcho(attribute: string, value: unknown): boolean {
        if (!(attribute in this.lastPushed) || this.lastPushed[attribute] !== value) {
            return false;
        }
        delete this.lastPushed[attribute];
        this.platform.log.debug('Ignoring echoed', attribute, '=', String(value),
            'for', this.displayName, '- this plugin pushed it.');
        return true;
    }

    // ---- Home -> device handlers --------------------------------------------

    /**
     * One write from Home: noted for the log, then acted on unless it is the
     * plugin's own value coming back.
     */
    private handle(what: string, attribute: string, value: unknown, apply: () => Promise<void>): Promise<void> | undefined {
        const echo = this.isEcho(attribute, value);
        this.heard.push({what: echo ? `${what} (its own value, ignored)` : what, at: Date.now()});
        if (this.heard.length > 20) {
            this.heard.shift();
        }
        return echo ? undefined : this.respond(apply());
    }

    /**
     * Log what Home sent for the batch about to go out, with each write's delay
     * after the first, so what reaches the unit can be traced to what was asked.
     */
    private logHeard(): void {
        const since = this.firstWriteAt - 2000;
        const heard = this.heard.filter(entry => entry.at >= since);
        this.heard = [];
        if (heard.length === 0) {
            return;
        }
        const start = heard[0].at;
        this.platform.log.info('Home asked', this.displayName, 'for',
            heard.map((entry, i) => i === 0 ? entry.what : `${entry.what} (+${entry.at - start} ms)`).join(', ') + '.');
    }

    /** What a Matter handler returns for queued work: see commandTiming. */
    private respond(task: Promise<void>): Promise<void> | undefined {
        if (commandTiming.handlersWaitForSend) {
            return task;
        }
        // The batch logs a rejection and gives Home the real state back.
        task.catch(() => undefined);
        return undefined;
    }

    private command(...commands: [Command, ...Command[]]): Promise<void> {
        return this.queueCommands(() => commands);
    }

    /**
     * Queues a write. Its commands are built only when its batch runs, after
     * the writes ahead of it in the batch have been applied, so each one reads
     * the state the others leave behind (a setpoint sees the mode it lands in).
     */
    private queueCommands(build: () => Command[] | undefined, kind?: PendingWrite['kind']): Promise<void> {
        // A real request makes every outstanding echo expectation stale: the
        // state it was recorded from is about to change. Without this, a quick
        // on-then-off would see the second change swallowed as an echo of the
        // state the unit held before the first.
        this.lastPushed = {};
        this.pendingCommands++;
        this.commandRevision++;
        const now = Date.now();
        if (this.pendingWrites.length === 0) {
            this.firstWriteAt = now;
        }
        this.lastWriteAt = now;
        const task = new Promise<void>((resolve, reject) => {
            this.pendingWrites.push({build, resolve, reject, kind, at: now});
        }).finally(() => {
            this.pendingCommands--;
        });
        this.scheduleBatch();
        return task;
    }

    private scheduleBatch(): void {
        if (this.batchTimer) {
            return;
        }
        const due = Math.min(this.lastWriteAt + commandTiming.settleMs, this.firstWriteAt + commandTiming.maxWaitMs);
        this.batchTimer = setTimeout(() => {
            this.batchTimer = undefined;
            const stillDue = Math.min(this.lastWriteAt + commandTiming.settleMs,
                this.firstWriteAt + commandTiming.maxWaitMs);
            if (Date.now() < stillDue) {
                // More writes arrived while waiting.
                this.scheduleBatch();
                return;
            }
            const queued = this.pendingWrites;
            this.pendingWrites = [];
            this.logHeard();
            const writes = this.withoutModesSentWithOff(queued);
            this.commandQueue = this.commandQueue.then(() => this.runBatch(writes));
        }, Math.max(0, due - Date.now()));
    }

    /**
     * Builds every write's commands against the state the writes before it
     * leave, merges them into one command, and sends it. The state is put back
     * before sending: it only changes once MELView accepts the command.
     */
    private async runBatch(writes: PendingWrite[]): Promise<void> {
        const homesFan = this.fanHomeAddedToTurnOn(writes);
        if (homesFan.length > 0) {
            // Home does this on every turn-on, so saying why once is enough.
            const explained = this.turnOnFanExplained;
            this.turnOnFanExplained = true;
            this.platform.log[explained ? 'debug' : 'info']('Home added a 100% fan to turning', this.displayName,
                'on, as it does by itself - keeping the fan as it was ("ignoreTurnOnFullFan").' +
                (explained ? '' : ' Later ones are logged at debug level.'));
        }
        const saved = this.device.state ? structuredClone(this.device.state) : undefined;
        try {
            const commands: Command[] = [];
            try {
                for (const write of writes) {
                    const built = homesFan.includes(write) ? [] : write.build() ?? [];
                    built.forEach(command => command.apply());
                    commands.push(...built);
                }
            } finally {
                if (saved) {
                    this.device.state = saved;
                }
            }
            await this.executeCommand(mergeCommands(commands));
            writes.forEach(write => write.resolve());
        } catch (error) {
            this.platform.log.warn('Could not change', this.displayName, '-', String(error instanceof Error ? error.message : error),
                '- Home is shown the unit\'s real state again.');
            await this.pushAcState();
            writes.forEach(write => write.reject(error));
        }
    }

    /**
     * The batch with any mode Home sent along with an off made to do nothing
     * (see TURN_OFF_MODE_WINDOW_MS). A mode otherwise turns the unit on, so a
     * "turn off" automation started a unit that was already off. The mode is
     * left out rather than sent by itself, so nothing but the off and the
     * setpoint reaches the unit.
     */
    private withoutModesSentWithOff(writes: PendingWrite[]): PendingWrite[] {
        const offAt = this.offAskedAt;
        const sentWithOff = (write: PendingWrite) =>
            write.kind === 'mode' && offAt > 0 && Math.abs(write.at - offAt) <= TURN_OFF_MODE_WINDOW_MS;
        if (!writes.some(sentWithOff)) {
            return writes;
        }
        this.platform.log.info('Home sent a mode along with turning', this.displayName, 'off - leaving the mode out, so it stays off.');
        return writes.map(write => sentWithOff(write) ? {...write, build: () => []} : write);
    }

    /**
     * The 100% fan writes in a batch that turns the unit on from off which Home
     * added by itself (see TURN_ON_FAN_WINDOW_MS). Only when no fan mode was
     * written with them, so a named speed asked for at the same time stands,
     * and not with `ignoreTurnOnFullFan` set false, for a Home that stops it.
     */
    private fanHomeAddedToTurnOn(writes: PendingWrite[]): PendingWrite[] {
        const turnOn = writes.find(write => write.kind === 'turnOn');
        if (!this.ignoreTurnOnFullFan || !turnOn || this.device.state?.power !== 0) {
            return [];
        }
        // Any other fan write in the batch is a request of its own, so leave it all be.
        if (writes.some(write => write.kind === 'fan')) {
            return [];
        }
        return writes.filter(write => write.kind === 'fullFan' && Math.abs(write.at - turnOn.at) <= TURN_ON_FAN_WINDOW_MS);
    }

    /**
     * Sends a batch: over ECHONET Lite when the unit answers it, so it applies
     * at once, and through MELView for whatever ECHONET cannot say (a half
     * degree) or the unit refused locally, or for everything when the unit
     * cannot be reached locally.
     */
    private async executeCommand(commands: Command[]): Promise<void> {
        if (commands.length === 0) {
            // Nothing to send; still give Home the real state.
            await this.pushAcState();
            return;
        }
        const {sentLocally, remaining} = await this.sendLocally(commands);
        const [first, ...rest] = remaining;
        if (first) {
            const halfDegree = remaining.map(command => parseCommand(command))
                .find(parsed => parsed?.[0] === 'TS' && !Number.isInteger(parsed[1]));
            if (halfDegree && this.localState === 'ok') {
                // Otherwise a slow setpoint looks like local control failing.
                this.platform.log.info(`ECHONET Lite takes whole degrees only, so ${halfDegree[1]}° for`,
                    this.displayName, 'goes through MELView. Set "halfDegrees": false to round setpoints and keep',
                    'them local.');
            }
            const service = this.platform.melviewService;
            // While the unit answers locally, MELView's own LAN shortcut has
            // nothing to add.
            const response = this.localState === 'ok' ? await service?.commandViaCloud(first, ...rest) :
                await service?.command(first, ...rest);
            if (response && this.device.state) {
                // The request succeeded. Apply the requested values first so an
                // abbreviated response still updates immediately, then let every
                // authoritative field MELView returned win - except those just
                // set locally, which MELView has not heard of yet.
                remaining.forEach(command => command.apply());
                applyCommandResponse(this.device.state, response);
                sentLocally.forEach(command => command.apply());
                remaining.forEach(command => this.hold(command, localTiming.cloudHoldMs));
            }
        }
        await this.pushAcState();
    }

    /**
     * Sends what it can over ECHONET Lite.
     * @returns the commands the unit took locally, and those left for MELView.
     */
    private async sendLocally(commands: Command[]): Promise<{sentLocally: Command[]; remaining: Command[]}> {
        const client = this.platform.echonet;
        const address = this.localAddress;
        if (!client || !address || this.localState !== 'ok') {
            return {sentLocally: [], remaining: commands};
        }
        const local: {command: Command; property: Property}[] = [];
        const remaining: Command[] = [];
        for (const command of commands) {
            const property = toEchonetProperty(command);
            if (property) {
                local.push({command, property});
            } else {
                remaining.push(command);
            }
        }
        if (local.length === 0) {
            return {sentLocally: [], remaining};
        }
        let refused: number[];
        try {
            refused = await client.set(address, local.map(entry => entry.property));
        } catch (e) {
            this.localFailed(e);
            this.platform.log.warn('Could not reach', this.displayName, 'over ECHONET Lite -',
                e instanceof Error ? e.message : String(e), '- sending through MELView instead, which is slower.');
            return {sentLocally: [], remaining: commands};
        }
        this.localSucceeded();
        const taken = local.filter(entry => !refused.includes(entry.property.epc)).map(entry => entry.command);
        const declined = local.filter(entry => refused.includes(entry.property.epc)).map(entry => entry.command);
        for (const command of taken) {
            command.apply();
            this.hold(command, localTiming.holdMs);
            if (parseCommand(command)?.[0] === 'TS') {
                this.lastLocalSetpointAt = Date.now();
            }
        }
        if (taken.length > 0) {
            this.platform.log.info('Applied', taken.map(command => command.execute()).join(','),
                'to', this.displayName, 'directly over ECHONET Lite.');
        }
        if (declined.length > 0) {
            this.platform.log.info(this.displayName, 'refused', declined.map(command => command.execute()).join(','),
                'over ECHONET Lite - sending through MELView instead.');
        }
        return {sentLocally: taken, remaining: [...remaining, ...declined]};
    }

    /** Keep a value just sent until the unit reports it, or for `ms`. */
    private hold(command: Command, ms: number): void {
        const parsed = parseCommand(command);
        const field = parsed ? stateFieldFor(parsed[0]) : undefined;
        if (parsed && field) {
            this.holds.set(field, {value: parsed[1], until: Date.now() + ms});
        }
    }

    private applySystemMode(systemMode: number): Promise<void> {
        const target = systemModeToCommand(systemMode, this.modeSupport);
        if (!target) {
            this.platform.log.warn('Ignoring mode', systemMode, 'for', this.displayName,
                '- the unit does not report support for it.');
            // Push the real state back so Home doesn't sit on the rejected mode.
            return this.pushAcState();
        }
        if (target.power === 0) {
            return this.command(new CommandPower(0, this.device, this.platform));
        }
        const onCmd = new CommandPower(1, this.device, this.platform);
        const commands: Command[] = [onCmd];
        if (target.workMode !== undefined) {
            commands.push(new CommandWorkMode(target.workMode, this.device, this.platform));
        }
        // Marked, so a mode Home sends along with an off can be told apart; see withoutModesSentWithOff.
        return this.queueCommands(() => commands, 'mode');
    }

    private applySetpoint(centiDegrees: number, written: WorkMode): Promise<void> {
        if (!Number.isFinite(centiDegrees)) {
            return Promise.reject(new Error('Temperature must be finite.'));
        }
        const requested = fromCentiDegrees(centiDegrees);
        // Home may queue a mode change and a temperature change together, so
        // the mode this setpoint lands in is only known once the commands ahead
        // of it have been sent. Resolve the limits then, not now.
        return this.queueCommands(() => {
            const target = this.clampSetpoint(requested, written);
            // Already the unit's setpoint, so there is nothing to send. With
            // AutoMode, Matter itself moves the other setpoint to keep cooling
            // at or above heating, and that change reaches this handler too,
            // straight after the command that caused it.
            if (target === Number.parseFloat(this.state.settemp)) {
                return [];
            }
            return [new CommandTemperature(target, this.device, this.platform)];
        });
    }

    /**
     * MELView keeps a single setpoint across modes, so a write must respect the
     * mode the unit will actually run in. The written attribute only chooses the
     * limits when the unit reports neither heating nor cooling.
     */
    private clampSetpoint(requested: number, written: WorkMode): number {
        const limits = this.setpointLimits();
        const running = this.state.setmode;
        const step = this.halfDegrees ? 0.5 : 1;
        const rounded = Math.round(requested / step) * step;
        if (running === WorkMode.AUTO) {
            // Auto has its own range on MELView, falling back to the cooling one.
            return clampToRange(rounded, this.range(WorkMode.AUTO, limits.cool));
        }
        const mode = running === WorkMode.HEAT || running === WorkMode.COOL ? running : written;
        return clampToRange(rounded, mode === WorkMode.HEAT ? limits.heat : limits.cool);
    }

    private applyFanPercent(percent: number): Promise<void> {
        const code = percentToFanCode(percent, this.device.capabilities);
        return this.queueCommands(() => [new CommandFanCode(code, this.device, this.platform)], 'fan');
    }

    /**
     * A controller's percentSetting write. Per the spec, writing null means
     * "leave the speed alone", so it must not become a command; selecting auto
     * fan for it, as 0% does, would change the unit when nothing was asked.
     * Home gets the real state back instead.
     */
    private applyFanPercentWrite(percent: number | null): Promise<void> {
        if (percent === null) {
            return this.pushAcState();
        }
        // Auto fan is shown at the lowest stage's percentage. That value coming
        // back while the unit is in auto fan is this plugin's own state, not a
        // request for low, whatever the echo guard saw; a real move of the
        // slider is to some other value.
        if (this.autoFan && this.state.setfan === 0 && percent === this.fanState().percentSetting) {
            return this.pushAcState();
        }
        if (percent === 100) {
            const code = percentToFanCode(percent, this.device.capabilities);
            // Marked, so a 100% Home adds to a turn-on can be told apart; see runBatch.
            return this.queueCommands(() => [new CommandFanCode(code, this.device, this.platform)], 'fullFan');
        }
        return this.applyFanPercent(percent);
    }

    /**
     * A named fan mode, as Siri and some controllers set it. Matter does not
     * follow a fan mode write with a percentage of its own, so Low, Medium and
     * High are sent here as the unit's lowest, middle and highest stage; they
     * used to be ignored, so asking for "low" did nothing.
     *
     * MELView has no "fan stopped while running" state. Off, Auto and Smart
     * select auto fan where supported, otherwise the lowest supported speed.
     * The deprecated On means "the fan running", which on a unit with auto fan
     * is auto rather than full speed: a controller turning the fan "on" must
     * not send the unit to its top speed.
     */
    private applyFanMode(fanMode: number): Promise<void> {
        if (fanMode === FanMode.On && this.autoFan) {
            return this.applyFanPercent(0);
        }
        const code = fanModeToFanCode(fanMode, this.device.capabilities);
        if (code !== undefined) {
            return this.queueCommands(() => [new CommandFanCode(code, this.device, this.platform)], 'fan');
        }
        if (fanMode === FanMode.Off || fanMode === FanMode.Auto || fanMode === FanMode.Smart) {
            return this.applyFanPercent(0);
        }
        this.platform.log.warn('Ignoring fan mode', fanMode, 'for', this.displayName, '- it is not one Matter defines.');
        return this.pushAcState();
    }

    // ---- device -> Home state push ------------------------------------------

    public async pushState(): Promise<void> {
        await this.pushAcState();
        await this.pushOutdoorState();
    }

    private async pushAcState(): Promise<void> {
        const onOff = {onOff: this.state.power === 1};
        const thermostat = this.thermostatState(false);
        const fanControl = this.fanState();
        // Before the first push: the change events fire while these run.
        this.recordPushed(onOff, thermostat, fanControl);
        try {
            await this.matter.updateAccessoryState(this.acUuid, 'onOff', onOff);
            await this.matter.updateAccessoryState(this.acUuid, 'thermostat', thermostat);
            await this.matter.updateAccessoryState(this.acUuid, 'fanControl', fanControl);
        } catch (e) {
            this.platform.log.debug('Failed to push Matter state for', this.displayName, String(e));
        }
    }

    private async pushEnergyState(): Promise<void> {
        try {
            await this.matter.updateAccessoryState(this.acUuid, 'electricalEnergyMeasurement',
                {cumulativeEnergyImported: this.energyMeasurement()});
        } catch (e) {
            this.platform.log.debug('Failed to push energy for', this.displayName, String(e));
        }
    }

    /** Give Home the unit's power, when it changed. */
    private async pushActivePower(watts: number | null): Promise<void> {
        const milliwatts = watts === null ? null : watts * 1000;
        if (!this.livePower || milliwatts === this.lastActivePowerMw) {
            return;
        }
        this.lastActivePowerMw = milliwatts;
        try {
            await this.matter.updateAccessoryState(this.acUuid, 'electricalPowerMeasurement', {activePower: milliwatts});
        } catch (e) {
            this.platform.log.debug('Failed to push power for', this.displayName, String(e));
        }
    }

    /**
     * Tell Home whether the unit can be reached at all, which it shows as No
     * Response when not. It can while it answers locally, or while MELView
     * answers and does not say the unit has stopped talking to it (`COMM`,
     * which the Wi-Fi Control app shows as "This unit is not communicating").
     */
    private async updateReachable(): Promise<void> {
        const notCommunicating = (this.device.state?.fault ?? '').trim().toUpperCase() === 'COMM';
        const reachable = this.localState === 'ok' ||
            (this.melviewFailures < MELVIEW_FAILURES_BEFORE_UNREACHABLE && !notCommunicating);
        if (reachable === this.reachable) {
            return;
        }
        if (this.reachable !== undefined || !reachable) {
            if (reachable) {
                this.platform.log.info(this.displayName, 'can be reached again.');
            } else {
                this.platform.log.warn(this.displayName, 'cannot be reached', this.localAddress ?
                    'over ECHONET Lite or MELView' : 'through MELView', '- Home shows it as not responding.');
            }
        }
        this.reachable = reachable;
        for (const uuid of this.uuids()) {
            try {
                await this.matter.updateAccessoryState(uuid, 'bridgedDeviceBasicInformation', {reachable});
            } catch (e) {
                this.platform.log.debug('Failed to push reachability for', this.displayName, String(e));
            }
        }
    }

    private async pushOutdoorState(): Promise<void> {
        if (!this.outdoorUuid) {
            return;
        }
        try {
            await this.matter.updateAccessoryState(this.outdoorUuid, 'temperatureMeasurement',
                {measuredValue: this.outdoorCentiDegrees()});
        } catch (e) {
            this.platform.log.debug('Failed to push outdoor temperature for', this.displayName, String(e));
        }
    }

    // ---- State mapping helpers ----------------------------------------------

    /**
     * thermostatRunningMode and minSetpointDeadBand need the AutoMode feature,
     * and Matter refuses to register the accessory if they are set without it.
     * So they are only declared for a unit that can run in auto, and declaring
     * the deadband is what asks Homebridge 2.5+ for the feature.
     */
    private thermostatState(includeLimits: boolean): ThermostatStateWithRunning {
        const limits = this.setpointLimits();
        const base: ThermostatStateWithRunning = {
            localTemperature: toCentiDegrees(this.state.roomtemp) ?? null,
            systemMode: workModeToSystemMode(this.state, this.autoMode),
            ...occupiedSetpoints(this.state.settemp, limits),
            thermostatRunningState: runningStateFor(this.state),
        };
        if (this.autoMode) {
            base.thermostatRunningMode = runningModeFor(this.state);
        }
        if (includeLimits) {
            if (this.autoMode) {
                base.minSetpointDeadBand = AUTO_SETPOINT_DEADBAND;
            }
            base.controlSequenceOfOperation = controlSequenceFor(this.device.capabilities);
            base.minCoolSetpointLimit = limits.cool.min * 100;
            base.maxCoolSetpointLimit = limits.cool.max * 100;
            base.absMinCoolSetpointLimit = limits.cool.min * 100;
            base.absMaxCoolSetpointLimit = limits.cool.max * 100;
            base.minHeatSetpointLimit = limits.heat.min * 100;
            base.maxHeatSetpointLimit = limits.heat.max * 100;
            base.absMinHeatSetpointLimit = limits.heat.min * 100;
            base.absMaxHeatSetpointLimit = limits.heat.max * 100;
        }
        return base;
    }

    /** Cumulative energy in Matter mWh, or null before any reading is known. */
    private energyMeasurement(): {energy: number} | null {
        return this.energyKnown ? {energy: Math.round(publishedWh(this.energyLedger) * 1000)} : null;
    }

    /** Whether the unit's meter is being read, so it already counts what MELView reports. */
    private meterLive(): boolean {
        return this.localState === 'ok' && Date.now() - this.meterReadAt < MelviewMatterAccessory.METER_LIVE_MS;
    }

    /**
     * Let the unit's own meter carry the energy total. It waits for MELView's
     * total (restored or first reported), so Home's figure carries on from it.
     */
    private async applyMeter(meterWh: number): Promise<void> {
        const store = this.energyStore;
        this.meterReadAt = Date.now();
        if (!store || !this.energyKnown) {
            return;
        }
        const before = this.energyLedger;
        const next = applyMeterReading(before, meterWh, this.meterReadAt);
        if (next === before) {
            return;
        }
        this.energyLedger = next;
        if (!before.meter) {
            this.platform.log.info('Energy for', this.displayName, 'now follows the unit\'s own meter, so Home sees it within',
                'minutes. MELView fills in while the unit cannot be read locally.');
        } else if (next.meter!.totalWh === before.meter.totalWh && next.meter!.owedWh === before.meter.owedWh) {
            // Nothing added or repaid: the reading was taken as a new start.
            this.platform.log.warn('Energy meter for', this.displayName, 'went from', before.meter.meterWh, 'to',
                meterWh, 'Wh, which is not real use - counting on from the new reading.');
        }
        store.save(next);
        if (publishedWh(next) !== publishedWh(before)) {
            await this.pushEnergyState();
        }
    }

    /**
     * In Matter a percentSetting of 0 means the fan is off. Auto fan must not
     * be shown that way: a controller that sees a running AC with its fan off
     * may "turn the fan on", which means a speed, and the default is 100% - the
     * unit's top stage. So Auto is shown as fan mode Auto at the lowest stage,
     * which MELView does not report in auto anyway.
     *
     * The spec asks for a null percentSetting in Auto, but Apple Home then
     * greys out its fan speed control, leaving no way to pick a speed. The
     * original plugin showed auto fan as the lowest speed, with the control
     * usable; so does this one. Moving it to 0% selects auto fan again.
     */
    private fanState(): FanControlState {
        const sequence = this.autoFan ? FanModeSequence.OffLowMedHighAuto : FanModeSequence.OffLowMedHigh;
        if (this.autoFan && this.state.setfan === 0) {
            const lowest = fanCodeToPercent(fanCodeForLevel('low', this.device.capabilities), this.device.capabilities);
            return {
                fanMode: FanMode.Auto,
                fanModeSequence: sequence,
                percentSetting: lowest,
                percentCurrent: this.state.power === 1 ? lowest : 0,
            };
        }
        const percent = fanCodeToPercent(this.state.setfan, this.device.capabilities);
        return {
            fanMode: fanCodeToFanMode(this.state.setfan, this.device.capabilities, this.autoFan),
            fanModeSequence: sequence,
            percentSetting: percent,
            percentCurrent: percent,
        };
    }

    private setpointLimits(): SetpointLimits {
        const limits = {
            cool: this.range(WorkMode.COOL, DEFAULT_COOL_RANGE),
            heat: this.range(WorkMode.HEAT, DEFAULT_HEAT_RANGE),
        };
        return this.autoMode ? autoModeLimits(limits) : limits;
    }

    private range(mode: WorkMode, fallback: Range): Range {
        const range = this.state.max?.[mode + ''] ?? this.device.capabilities?.max?.[mode + ''];
        const min = Number(range?.min);
        const max = Number(range?.max);
        return Number.isFinite(min) && Number.isFinite(max) && min <= max ? {min, max} : fallback;
    }

    private exposesOutdoor(): boolean {
        // Availability of one reading must not change accessory identity on a
        // restart (which would discard room assignments and automations).
        return Boolean(this.platform.config.outdoorTemperature);
    }

    /** Outdoor reading in Matter centi-°C, or null when missing/implausible (placeholder guard). */
    private outdoorCentiDegrees(): number | null {
        const value = Number.parseFloat(this.state.outdoortemp ?? '');
        if (!Number.isFinite(value) || value < OUTDOOR_PLAUSIBLE_MIN || value > OUTDOOR_PLAUSIBLE_MAX) {
            return null;
        }
        return Math.round(value * 100);
    }

    // ---- Polling -------------------------------------------------------------

    public startPolling(): void {
        const intervalMs = this.resolvePollIntervalMs();
        // Stagger units so they don't all hit MELView on the same tick.
        const jitterMs = Math.floor(Math.random() * intervalMs);
        const startTimeout = setTimeout(() => {
            this.pollOnce();
            const pollingInterval = setInterval(() => this.pollOnce(), intervalMs);
            this.platform.registerPollingInterval(pollingInterval);
        }, jitterMs);
        this.platform.registerPollingInterval(startTimeout);

        if (this.localAddress) {
            // Ask straight away: whether the unit answers decides how the first
            // command goes.
            this.pollLocal();
            const localInterval = setInterval(() => this.pollLocal(), localTiming.pollMs);
            this.platform.registerPollingInterval(localInterval);
        }

        if (this.energyStore) {
            const energyStart = setTimeout(() => {
                this.pollEnergy();
                const energyInterval = setInterval(() => this.pollEnergy(), MelviewMatterAccessory.ENERGY_POLL_MS);
                this.platform.registerPollingInterval(energyInterval);
            }, jitterMs);
            this.platform.registerPollingInterval(energyStart);
        }
    }

    /**
     * Fold MELView's hourly usage into the persisted ledger and publish the new
     * cumulative total. Energy events aren't throttled by Matter, so only push
     * when the total actually moved.
     */
    private pollEnergy(): void {
        const store = this.energyStore;
        if (!store) {
            return;
        }
        const now = new Date();
        this.platform.melviewService?.energyReport(this.device.unitid, energyPollStartDate(now))
            .then(async report => {
                const usage = parseHourlyUsage(report);
                const wasKnown = this.energyKnown;
                const before = publishedWh(this.energyLedger);
                this.energyLedger = applyCloudTotal(applyHourlyUsage(this.energyLedger, usage, now), this.meterLive());
                this.energyKnown = true;
                const total = publishedWh(this.energyLedger);
                if (!wasKnown) {
                    this.platform.log.info('Energy for', this.displayName + ':', usage.length, 'hourly readings,',
                        (total / 1000).toFixed(1), 'kWh total', report?.indicative === 1 ? '(estimated by MELView)' : '');
                }
                store.save(this.energyLedger);
                if (!wasKnown || total !== before) {
                    await this.pushEnergyState();
                }
            })
            .catch(e => {
                this.platform.log.debug('Unable to refresh energy for', this.displayName, 'from MELView:',
                    e instanceof Error ? e.message : String(e));
            });
    }

    private pollOnce(): void {
        const service = this.platform.melviewService;
        // A slow MELView reply (up to the request timeout) must not stack polls.
        if (!service || this.pollInFlight || this.pendingCommands > 0) {
            return;
        }
        if (this.localState === 'ok' && Date.now() - this.lastMelviewPollAt < localTiming.melviewPollWhileLocalMs) {
            return;
        }
        this.lastMelviewPollAt = Date.now();
        this.pollInFlight = true;
        const revision = this.commandRevision;
        service.getStatus(this.device.unitid)
            .then(async s => {
                // A poll sent before a command may arrive after its response.
                if (revision !== this.commandRevision) {
                    return;
                }
                if (this.pollFailing) {
                    this.pollFailing = false;
                    this.platform.log.info('MELView is reachable again for', this.displayName);
                }
                this.melviewFailures = 0;
                this.device.state = this.mergeMelviewState(s);
                this.reportFault(s);
                await this.pushState();
                await this.updateReachable();
            })
            .catch(async e => {
                this.melviewFailures++;
                await this.updateReachable();
                const message = (e instanceof Error ? e.message : String(e)).replace(/\.$/, '');
                if (!this.pollFailing) {
                    this.pollFailing = true;
                    // While the unit answers locally, Home still controls and reads
                    // it: what is lost is only what MELView alone reports.
                    const local = this.localState === 'ok';
                    this.platform.log[local ? 'warn' : 'error']('Unable to refresh', this.displayName, 'from MELView:',
                        message, local ? '- control and readings carry on over ECHONET Lite. Retrying every poll;' :
                            '- retrying every poll;', 'further failures are logged at debug level.');
                } else {
                    this.platform.log.debug('Still unable to refresh', this.displayName, 'from MELView:', message);
                }
            })
            .finally(() => {
                this.pollInFlight = false;
            });
    }

    /**
     * MELView's view of the unit, as the plugin keeps it. While the unit
     * answers locally, its own reading is the truth for what ECHONET reads:
     * MELView only hears of a local change later, and must not undo it in
     * Home. MELView still supplies everything ECHONET does not, and a half
     * degree setpoint, which ECHONET reads as a whole degree.
     */
    private mergeMelviewState(s: State): State {
        const current = this.device.state;
        if (this.localState !== 'ok' || !current) {
            return s;
        }
        const merged: State = {...s, power: current.power, setmode: current.setmode, setfan: current.setfan,
            settemp: current.settemp};
        const melviewSetpoint = Number.parseFloat(s.settemp);
        const localSetpoint = Number.parseFloat(current.settemp);
        if (!Number.isInteger(melviewSetpoint) && Math.abs(melviewSetpoint - localSetpoint) <= 0.5 &&
            Date.now() - this.lastLocalSetpointAt > localTiming.melviewSetpointStaleMs) {
            merged.settemp = s.settemp;
        }
        return merged;
    }

    /** Read the unit over ECHONET Lite, and give Home anything that changed. */
    private pollLocal(): void {
        const client = this.platform.echonet;
        const address = this.localAddress;
        if (!client?.started || !address || this.localPollInFlight || this.pendingCommands > 0) {
            return;
        }
        if (this.localState !== 'ok' && Date.now() < this.localRetryAt) {
            return;
        }
        this.localPollInFlight = true;
        const revision = this.commandRevision;
        client.get(address, READ_EPCS)
            .then(async properties => {
                const reading = readingFromProperties(properties);
                if (reading.power === undefined) {
                    throw new Error('the unit gave no power state');
                }
                this.localSucceeded();
                if (reading.energyWh !== undefined) {
                    await this.pushActivePower(this.power.update(reading.energyWh, reading.power === 1, Date.now()));
                    await this.applyMeter(reading.energyWh);
                }
                // A reading taken before a command may arrive after it.
                if (revision !== this.commandRevision || !this.device.state) {
                    return;
                }
                if (this.mergeLocalReading(reading)) {
                    await this.pushState();
                }
            })
            .catch(e => this.localFailed(e))
            .finally(() => {
                this.localPollInFlight = false;
            });
    }

    /** Fold a local reading into the state. @returns whether anything Home shows changed. */
    private mergeLocalReading(reading: LocalReading): boolean {
        const state = this.state;
        const before = JSON.stringify([state.power, state.setmode, state.setfan, state.settemp, state.roomtemp,
            state.outdoortemp]);
        const now = Date.now();
        for (const field of HELD_FIELDS) {
            const value = reading[field];
            if (value === undefined) {
                continue;
            }
            const held = this.holds.get(field);
            if (held && now < held.until && !sameValue(field, value, held.value)) {
                // Not there yet: keep showing what was asked for.
                continue;
            }
            this.holds.delete(field);
            if (field === 'settemp') {
                // Keep a half degree MELView or Home gave, which reads as this whole one.
                if (!sameValue(field, value, Number.parseFloat(state.settemp))) {
                    state.settemp = String(value);
                }
            } else {
                state[field] = value;
            }
        }
        // ECHONET reads whole degrees; keep MELView's finer reading unless they disagree.
        for (const field of ['roomtemp', 'outdoortemp'] as const) {
            const value = reading[field];
            if (value !== undefined && !(Math.abs(Number.parseFloat(state[field] ?? '') - value) < 1)) {
                state[field] = String(value);
            }
        }
        return JSON.stringify([state.power, state.setmode, state.setfan, state.settemp, state.roomtemp,
            state.outdoortemp]) !== before;
    }

    private localSucceeded(): void {
        this.localFailures = 0;
        if (this.localState !== 'ok') {
            this.platform.log.info(this.localState === 'down' ? 'ECHONET Lite answers again from' : 'Talking to',
                this.displayName, 'directly over ECHONET Lite at', this.localAddress,
                '- changes apply at once, without MELView.');
            this.localState = 'ok';
            void this.updateReachable();
        }
    }

    private localFailed(error: unknown): void {
        const message = error instanceof Error ? error.message : String(error);
        if (this.localState === 'ok') {
            this.localFailures++;
            this.platform.log.debug('ECHONET Lite miss for', this.displayName, `(${this.localFailures}):`, message);
            if (this.localFailures >= localTiming.failuresBeforeDown) {
                this.localState = 'down';
                this.localRetryAt = Date.now() + localTiming.retryMs;
                this.platform.log.warn('Lost ECHONET Lite contact with', this.displayName, '-', message,
                    '- using MELView, which is slower, until it answers again.');
                // Its meter can no longer be read, so its power is not known.
                this.power.reset();
                void this.pushActivePower(null);
                void this.updateReachable();
            }
            return;
        }
        if (this.localState === 'unknown' && this.localRetryAt === 0) {
            this.platform.log.info(this.displayName, 'does not answer ECHONET Lite at', this.localAddress, '-',
                message + '. Using MELView, which is slower. Check that EchonetLite is on for the unit',
                '(Wi-Fi Control app, Edit unit) and that Homebridge can reach it: see the README.');
        }
        this.localRetryAt = Date.now() + (this.localState === 'down' ? localTiming.retryMs : localTiming.probeRetryMs);
    }

    private resolvePollIntervalMs(): number {
        const configured = Number(this.platform.config.pollInterval);
        const seconds = Number.isFinite(configured) && configured > 0 ?
            configured : MelviewMatterAccessory.DEFAULT_POLL_SECONDS;
        const clamped = Math.min(
            Math.max(seconds, MelviewMatterAccessory.MIN_POLL_SECONDS),
            MelviewMatterAccessory.MAX_POLL_SECONDS,
        );
        return clamped * 1000;
    }

    /** Log MELView fault/error changes only (no per-poll spam). */
    private reportFault(state: State): void {
        const fault = (state.fault ?? '').trim();
        const error = (state.error ?? '').trim();
        const hasFault = fault !== '' && fault.toUpperCase() !== 'NONE';
        const hasError = error !== '' && error.toLowerCase() !== 'ok';

        const key = hasFault || hasError ? `${fault}|${error}` : '';
        if (key === (this.lastFaultKey ?? '')) {
            return;
        }
        this.lastFaultKey = key;

        if (key === '') {
            this.platform.log.info('Fault cleared:', this.displayName);
            return;
        }
        this.platform.log.warn(
            `MELView reported a fault for ${this.displayName} -`,
            hasFault ? `fault: ${fault}` : '',
            hasError ? `error: ${error}` : '',
        );
    }
}
