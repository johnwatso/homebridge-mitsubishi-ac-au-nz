import path from 'node:path';

import {FanControlState, MatterAccessory, ThermostatState} from 'homebridge';

import {MelviewMitsubishiHomebridgePlatform} from './platform';
import {Range, State, Unit, WorkMode} from './data';
import {applyCommandResponse} from './data';
import {Command, CommandFanCode, CommandPower, CommandTemperature, CommandWorkMode} from './melviewCommand';
import {
    applyHourlyUsage,
    cumulativeWh,
    emptyLedger,
    EnergyLedger,
    EnergyLedgerStore,
    energyPollStartDate,
    parseHourlyUsage,
} from './energy';
import {fanCodeForLevel, hasAutoFan} from './fanMapping';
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
 * How long fan writes must go quiet before the last one is sent. Apple Home
 * sends a burst for one change: turning a fan to Auto arrives as High, 100%,
 * then Auto. Sending each would run the unit at its top speed on the way.
 * Mutable so tests can set it to 0.
 */
export const fanTiming = {settleMs: 800};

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
    private readonly displayName: string;
    private readonly modeSupport: ModeSupport;
    /** The thermostat carries Matter's AutoMode feature (Homebridge 2.5+), for units that can run in auto. */
    private readonly autoMode: boolean;
    /** The fan cluster carries Matter's Auto feature (Homebridge 2.5+), for units with auto fan. */
    private readonly autoFan: boolean;
    private lastFaultKey?: string;

    /** Set only when the unit reports energy monitoring and it isn't disabled in config. */
    private readonly energyStore?: EnergyLedgerStore;
    private energyLedger: EnergyLedger = emptyLedger();
    /** False until a ledger is restored or the first report arrives, so Home sees null, not a fake 0. */
    private energyKnown = false;
    private pollInFlight = false;
    /** True while polls are failing, so an outage is logged once rather than every poll. */
    private pollFailing = false;
    /** Home may send related writes together; keep each unit's MELView commands ordered. */
    private commandQueue: Promise<void> = Promise.resolve();
    private pendingCommands = 0;
    private commandRevision = 0;
    /** Bumped by each fan write, so a write a later one replaced is never sent. */
    private fanRevision = 0;
    private lastFanWriteAt = 0;

    private static readonly DEFAULT_POLL_SECONDS = 10;
    private static readonly MIN_POLL_SECONDS = 5;
    private static readonly MAX_POLL_SECONDS = 120;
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
        this.autoMode = composable && exposesAutoMode(this.modeSupport);
        this.autoFan = composable && hasAutoFan(device.capabilities);
        if (this.exposesOutdoor()) {
            this.outdoorUuid = this.matter.uuid.generate(device.unitid + '-outdoor');
        }
        if (device.capabilities?.hasenergy === 1) {
            if (platform.config.energy === false) {
                this.platform.log.info('ENERGY Capability:', device.room, '[REPORTED BY UNIT - disabled in config]');
            } else {
                this.energyStore = new EnergyLedgerStore(
                    path.join(platform.api.user.storagePath(), 'mitsubishi-ac-au-nz'), device.unitid);
                const restored = this.energyStore.load();
                this.energyLedger = restored ?? emptyLedger();
                this.energyKnown = restored !== undefined;
                this.platform.log.info('ENERGY Capability:', device.room, '[REPORTING TO HOME]');
            }
        }
        // Say up front where the LAN fast path will aim, and with what. When a
        // unit turns out to refuse local commands, this is the address to
        // probe and the adaptor family to look up - without needing debug logs.
        const localip = device.capabilities?.localip;
        this.platform.log.info('LAN fast path:', device.room,
            localip
                ? `[ ${device.capabilities?.adaptortype ?? 'unknown adaptor'} at ${localip} ]`
                : '[ no local address reported - MELView delivery only ]');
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
            model: this.device.capabilities?.adaptortype ?? 'Mitsubishi AC',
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
            },
            handlers: {
                onOff: {
                    on: () => this.isEcho('onOff', true) ? undefined :
                        this.command(new CommandPower(1, this.device, this.platform)),
                    off: () => this.isEcho('onOff', false) ? undefined :
                        this.command(new CommandPower(0, this.device, this.platform)),
                },
                thermostat: {
                    systemModeChange: (a: {systemMode: number}) =>
                        this.isEcho('systemMode', a.systemMode) ? undefined : this.applySystemMode(a.systemMode),
                    occupiedCoolingSetpointChange: (a: {occupiedCoolingSetpoint: number}) =>
                        this.isEcho('occupiedCoolingSetpoint', a.occupiedCoolingSetpoint) ? undefined :
                            this.applySetpoint(a.occupiedCoolingSetpoint, WorkMode.COOL),
                    occupiedHeatingSetpointChange: (a: {occupiedHeatingSetpoint: number}) =>
                        this.isEcho('occupiedHeatingSetpoint', a.occupiedHeatingSetpoint) ? undefined :
                            this.applySetpoint(a.occupiedHeatingSetpoint, WorkMode.HEAT),
                },
                fanControl: {
                    percentSettingChange: (a: {percentSetting: number | null}) =>
                        this.isEcho('percentSetting', a.percentSetting) ? undefined :
                            this.applyFanPercentWrite(a.percentSetting),
                    fanModeChange: (a: {fanMode: number}) =>
                        this.isEcho('fanMode', a.fanMode) ? undefined : this.applyFanMode(a.fanMode),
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
            'for', this.device.room, '- this plugin pushed it.');
        return true;
    }

    // ---- Home -> device handlers --------------------------------------------

    private command(...commands: [Command, ...Command[]]): Promise<void> {
        return this.queueCommands(() => commands);
    }

    /**
     * Queues work that builds its commands only once the commands ahead of it
     * have been sent, so it can read the state they left behind.
     */
    private queueCommands(build: () => Command[] | undefined | Promise<Command[] | undefined>): Promise<void> {
        // A real request makes every outstanding echo expectation stale: the
        // state it was recorded from is about to change. Without this, a quick
        // on-then-off would see the second change swallowed as an echo of the
        // state the unit held before the first.
        this.lastPushed = {};
        this.pendingCommands++;
        this.commandRevision++;
        const task = this.commandQueue.then(async () => {
            const commands = await build();
            if (commands) {
                await this.executeCommand(commands);
            }
        })
            .finally(() => {
                this.pendingCommands--;
            });
        // Keep the queue usable after a rejected command while still returning
        // the rejection to the Matter handler that initiated it.
        this.commandQueue = task.catch(() => undefined);
        return task;
    }

    private async executeCommand(commands: Command[]): Promise<void> {
        const [first, ...rest] = commands;
        if (!first) {
            // Nothing to send; still give Home the real state.
            await this.pushAcState();
            return;
        }
        const response = await this.platform.melviewService?.command(first, ...rest);
        if (response && this.device.state) {
            // The request succeeded. Apply the requested values first so an
            // abbreviated response still updates immediately, then let every
            // authoritative field MELView returned win.
            commands.forEach(command => command.apply());
            applyCommandResponse(this.device.state, response);
        }
        await this.pushAcState();
    }

    private applySystemMode(systemMode: number): Promise<void> {
        const target = systemModeToCommand(systemMode, this.modeSupport);
        if (!target) {
            this.platform.log.warn('Ignoring mode', systemMode, 'for', this.device.room,
                '- the unit does not report support for it.');
            // Push the real state back so Home doesn't sit on the rejected mode.
            return this.pushAcState();
        }
        if (target.power === 0) {
            return this.command(new CommandPower(0, this.device, this.platform));
        }
        const onCmd = new CommandPower(1, this.device, this.platform);
        if (target.workMode !== undefined) {
            return this.command(onCmd, new CommandWorkMode(target.workMode, this.device, this.platform));
        }
        return this.command(onCmd);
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
        const step = this.device.capabilities?.halfdeg === 1 ? 0.5 : 1;
        const rounded = Math.round(requested / step) * step;
        if (running === WorkMode.AUTO) {
            // Auto has its own range on MELView, falling back to the cooling one.
            return clampToRange(rounded, this.range(WorkMode.AUTO, limits.cool));
        }
        const mode = running === WorkMode.HEAT || running === WorkMode.COOL ? running : written;
        return clampToRange(rounded, mode === WorkMode.HEAT ? limits.heat : limits.cool);
    }

    private applyFanPercent(percent: number): Promise<void> {
        return this.sendFanCode(percentToFanCode(percent, this.device.capabilities));
    }

    /**
     * Sends a fan code once fan writes have gone quiet, and only if no later
     * fan write replaced it. A replaced write sends nothing and pushes nothing:
     * the write that replaced it is already queued and gives Home the result.
     */
    private sendFanCode(code: number): Promise<void> {
        const revision = ++this.fanRevision;
        this.lastFanWriteAt = Date.now();
        return this.queueCommands(async () => {
            while (revision === this.fanRevision) {
                const wait = this.lastFanWriteAt + fanTiming.settleMs - Date.now();
                if (wait <= 0) {
                    return [new CommandFanCode(code, this.device, this.platform)];
                }
                await new Promise(resolve => setTimeout(resolve, wait));
            }
            return undefined;
        });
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
            return this.sendFanCode(code);
        }
        if (fanMode === FanMode.Off || fanMode === FanMode.Auto || fanMode === FanMode.Smart) {
            return this.applyFanPercent(0);
        }
        this.platform.log.warn('Ignoring fan mode', fanMode, 'for', this.device.room, '- it is not one Matter defines.');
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
            this.platform.log.debug('Failed to push Matter state for', this.device.room, String(e));
        }
    }

    private async pushEnergyState(): Promise<void> {
        try {
            await this.matter.updateAccessoryState(this.acUuid, 'electricalEnergyMeasurement',
                {cumulativeEnergyImported: this.energyMeasurement()});
        } catch (e) {
            this.platform.log.debug('Failed to push energy for', this.device.room, String(e));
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
            this.platform.log.debug('Failed to push outdoor temperature for', this.device.room, String(e));
        }
    }

    // ---- State mapping helpers ----------------------------------------------

    /**
     * thermostatRunningMode and minSetpointDeadBand need the AutoMode feature,
     * and Matter refuses to register the accessory if they are set without it.
     * So they are only declared for a unit that can run in auto, and declaring
     * the deadband is what asks Homebridge 2.5+ for the feature.
     */
    private thermostatState(includeLimits: boolean): ThermostatState {
        const limits = this.setpointLimits();
        const base: ThermostatState = {
            localTemperature: toCentiDegrees(this.state.roomtemp) ?? null,
            systemMode: workModeToSystemMode(this.state, this.autoMode),
            ...occupiedSetpoints(this.state.settemp, limits),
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
        return this.energyKnown ? {energy: Math.round(cumulativeWh(this.energyLedger) * 1000)} : null;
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
                const before = cumulativeWh(this.energyLedger);
                this.energyLedger = applyHourlyUsage(this.energyLedger, usage, now);
                this.energyKnown = true;
                const total = cumulativeWh(this.energyLedger);
                if (!wasKnown) {
                    this.platform.log.info('Energy for', this.device.room + ':', usage.length, 'hourly readings,',
                        (total / 1000).toFixed(1), 'kWh total', report?.indicative === 1 ? '(estimated by MELView)' : '');
                }
                store.save(this.energyLedger);
                if (!wasKnown || total !== before) {
                    await this.pushEnergyState();
                }
            })
            .catch(e => {
                this.platform.log.debug('Unable to refresh energy for', this.device.room, 'from MELView:',
                    e instanceof Error ? e.message : String(e));
            });
    }

    private pollOnce(): void {
        const service = this.platform.melviewService;
        // A slow MELView reply (up to the request timeout) must not stack polls.
        if (!service || this.pollInFlight || this.pendingCommands > 0) {
            return;
        }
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
                    this.platform.log.info('MELView is reachable again for', this.device.room);
                }
                this.device.state = s;
                this.reportFault(s);
                await this.pushState();
            })
            .catch(e => {
                const message = e instanceof Error ? e.message : String(e);
                if (!this.pollFailing) {
                    this.pollFailing = true;
                    this.platform.log.error('Unable to refresh', this.device.room, 'from MELView:', message,
                        '- retrying every poll; further failures are logged at debug level.');
                } else {
                    this.platform.log.debug('Still unable to refresh', this.device.room, 'from MELView:', message);
                }
            })
            .finally(() => {
                this.pollInFlight = false;
            });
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
            this.platform.log.info('Fault cleared:', this.device.room);
            return;
        }
        this.platform.log.warn(
            `MELView reported a fault for ${this.device.room} -`,
            hasFault ? `fault: ${fault}` : '',
            hasError ? `error: ${error}` : '',
        );
    }
}
