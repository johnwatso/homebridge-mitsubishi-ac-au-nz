import {Capabilities, Range, State, WorkMode} from './data';
import {fanCodeForLevel, fanCodeToRotationSpeed, fanLevelForCode, rotationSpeedToFanCode} from './fanMapping';

/**
 * Pure translation between MELView state and Matter cluster state.
 *
 * Kept free of any homebridge/@matter imports so it can be unit-tested in
 * isolation (like fanMapping.ts). The numeric enum values below are the
 * Matter 1.x spec values for the Thermostat and FanControl clusters; the
 * accessory builder applies them to the real clusters.
 */

/** Matter Thermostat::SystemMode */
export const SystemMode = {
    Off: 0,
    Auto: 1,
    Cool: 3,
    Heat: 4,
    FanOnly: 7,
    Dry: 8,
} as const;

/** Matter Thermostat::ControlSequenceOfOperation */
export const ControlSequenceOfOperation = {
    CoolingOnly: 0,
    HeatingOnly: 2,
    CoolingAndHeating: 4,
} as const;

/** Matter FanControl::FanMode */
export const FanMode = {
    Off: 0,
    Low: 1,
    Medium: 2,
    High: 3,
    On: 4,
    Auto: 5,
    Smart: 6,
} as const;

/**
 * Matter FanControl::FanModeSequence. Declaring the Auto sequence is what makes
 * Homebridge 2.5+ give the fan cluster its Auto feature; without that feature
 * Matter rejects both the sequence and the Auto fan mode.
 */
export const FanModeSequence = {
    OffLowMedHigh: 0,
    OffLowMedHighAuto: 2,
} as const;

/** MELView's `automode`: which way a unit in auto is working. */
const AutoDirection = {
    Heating: 2,
    Cooling: 3,
} as const;

/** Matter Thermostat::ThermostatRunningMode, an AutoMode-only attribute. */
export const ThermostatRunningMode = {
    Off: 0,
    Cool: 3,
    Heat: 4,
} as const;

/** Matter temperatures are int16 in 0.01 °C. */
export function toCentiDegrees(value: string | number | undefined): number | undefined {
    const n = typeof value === 'number' ? value : Number.parseFloat(value ?? '');
    if (!Number.isFinite(n)) {
        return undefined;
    }
    return Math.round(n * 100);
}

/** Matter centi-°C -> plain °C. */
export function fromCentiDegrees(centi: number): number {
    return centi / 100;
}

/**
 * MELView work mode + power -> Matter Thermostat systemMode.
 *
 * Matter rejects the Auto systemMode unless the thermostat has the AutoMode
 * feature, which the plugin only asks for when Auto is shown. A unit in auto
 * without it is shown as whichever way it is working: MELView's `automode`
 * when it says, else the way the room has to go to reach the setpoint.
 */
export function workModeToSystemMode(state: State, autoMode = false): number {
    if (state.power === 0) {
        return SystemMode.Off;
    }
    switch (state.setmode) {
        case WorkMode.HEAT:
            return SystemMode.Heat;
        case WorkMode.COOL:
            return SystemMode.Cool;
        case WorkMode.AUTO:
            if (autoMode) {
                return SystemMode.Auto;
            }
            if (state.automode === AutoDirection.Heating || state.automode === AutoDirection.Cooling) {
                return state.automode === AutoDirection.Heating ? SystemMode.Heat : SystemMode.Cool;
            }
            return Number.parseFloat(state.roomtemp) < Number.parseFloat(state.settemp) ?
                SystemMode.Heat : SystemMode.Cool;
        case WorkMode.DRY:
            return SystemMode.Dry;
        case WorkMode.FAN:
            return SystemMode.FanOnly;
        default:
            return SystemMode.Off;
    }
}

/**
 * Which way the unit is working right now, for the AutoMode-only
 * thermostatRunningMode. In auto, MELView's `automode` says whether it is
 * currently heating (2) or cooling (3).
 */
export function runningModeFor(state: State): number {
    if (state.power === 0 || state.standby === 1) {
        return ThermostatRunningMode.Off;
    }
    if (state.setmode === WorkMode.HEAT) {
        return ThermostatRunningMode.Heat;
    }
    if (state.setmode === WorkMode.COOL) {
        return ThermostatRunningMode.Cool;
    }
    if (state.setmode === WorkMode.AUTO) {
        if (state.automode === AutoDirection.Heating) {
            return ThermostatRunningMode.Heat;
        }
        if (state.automode === AutoDirection.Cooling) {
            return ThermostatRunningMode.Cool;
        }
    }
    return ThermostatRunningMode.Off;
}

/** Matter Thermostat::RelayState, as matter.js takes it. */
export interface RunningState {
    heat: boolean;
    cool: boolean;
    fan: boolean;
}

/**
 * What the unit is doing right now, for thermostatRunningState, which Home
 * shows as heating, cooling or idle. It needs no feature, so it stays when
 * Auto is hidden. MELView's `standby` is set while the unit holds off, as when
 * it defrosts or warms up before blowing, so the unit is idle then. Dry runs
 * the compressor as cooling does.
 */
export function runningStateFor(state: State): RunningState {
    const idle = {heat: false, cool: false, fan: false};
    if (state.power !== 1 || state.standby === 1) {
        return idle;
    }
    switch (state.setmode) {
        case WorkMode.HEAT:
            return {heat: true, cool: false, fan: true};
        case WorkMode.COOL:
        case WorkMode.DRY:
            return {heat: false, cool: true, fan: true};
        case WorkMode.FAN:
            return {heat: false, cool: false, fan: true};
        case WorkMode.AUTO:
            return {heat: state.automode === AutoDirection.Heating, cool: state.automode === AutoDirection.Cooling,
                fan: true};
        default:
            return idle;
    }
}

/**
 * Which optional modes a given unit will actually accept. The Matter device
 * type advertises a fixed set of thermostat modes regardless, so this gates the
 * inbound direction: a mode the hardware can't do is refused rather than sent
 * to MELView as a command the unit will ignore.
 */
export interface ModeSupport {
    auto: boolean;
    dry: boolean;
    heat: boolean;
}

export function modeSupportFor(capabilities?: Capabilities, dryEnabled = false): ModeSupport {
    return {
        auto: capabilities?.hasautomode === 1,
        dry: dryEnabled && capabilities?.hasdrymode === 1,
        heat: capabilities?.hascoolonly !== 1,
    };
}

/** Whether to give the thermostat Matter's AutoMode feature: it needs both heating and cooling. */
export function exposesAutoMode(support: ModeSupport): boolean {
    return support.auto && support.heat;
}

/**
 * The deadband this plugin declares for AutoMode, in 0.1 °C. MELView auto has a
 * single target, shown as equal heating and cooling setpoints, so there is no
 * gap to keep between them. Declaring it is also what asks Homebridge for the
 * AutoMode feature.
 */
export const AUTO_SETPOINT_DEADBAND = 0;

/**
 * Inbound: a Matter systemMode write from the Home app -> the MELView power and
 * (optionally) work mode to apply. `Off` only powers down; any active mode
 * implies power on. Returns undefined when the unit does not support the
 * requested mode, so the caller can refuse it instead of sending a no-op.
 */
export function systemModeToCommand(systemMode: number, support: ModeSupport):
    { power: 0 | 1; workMode?: WorkMode } | undefined {
    switch (systemMode) {
        case SystemMode.Off:
            return {power: 0};
        case SystemMode.Heat:
            return support.heat ? {power: 1, workMode: WorkMode.HEAT} : undefined;
        case SystemMode.Cool:
            return {power: 1, workMode: WorkMode.COOL};
        case SystemMode.Auto:
            return support.auto ? {power: 1, workMode: WorkMode.AUTO} : undefined;
        case SystemMode.Dry:
            return support.dry ? {power: 1, workMode: WorkMode.DRY} : undefined;
        case SystemMode.FanOnly:
            return {power: 1, workMode: WorkMode.FAN};
        default:
            return undefined;
    }
}

export interface SetpointLimits {
    cool: Range;
    heat: Range;
}

export function clampToRange(value: number, range: Range): number {
    return Math.min(Math.max(value, range.min), range.max);
}

/**
 * Limits an AutoMode thermostat can live with. With AutoMode, matter.js
 * rejects every setpoint update unless the cooling limits sit at or above the
 * heating ones (by the deadband, which is 0 here). So the heating maximum is
 * kept to the cooling maximum, and the cooling minimum to the heating minimum.
 * The single MELView setpoint, clamped into each range, then always gives a
 * cooling setpoint at or above the heating one.
 */
export function autoModeLimits(limits: SetpointLimits): SetpointLimits {
    return {
        cool: {min: Math.max(limits.cool.min, limits.heat.min), max: limits.cool.max},
        heat: {min: limits.heat.min, max: Math.min(limits.heat.max, limits.cool.max)},
    };
}

/**
 * MELView exposes a single setpoint, but Matter carries separate heating and
 * cooling setpoints and validates each against its own limits - writing one
 * outside its range throws a ConstraintError that drops the whole thermostat
 * update. So clamp the single value into each range independently.
 *
 * Returns centi-°C, or undefined when the unit reported no usable setpoint.
 */
export function occupiedSetpoints(settemp: string | number | undefined, limits: SetpointLimits):
    { occupiedCoolingSetpoint: number; occupiedHeatingSetpoint: number } | undefined {
    const value = typeof settemp === 'number' ? settemp : Number.parseFloat(settemp ?? '');
    if (!Number.isFinite(value)) {
        return undefined;
    }
    const cool = clampToRange(value, limits.cool);
    // Each value is clamped on its own, so cooling limits never lower a valid
    // heating setpoint (or vice versa). With AutoMode the limits come from
    // autoModeLimits, which keeps the cooling setpoint at or above the heating one.
    const heat = clampToRange(value, limits.heat);
    return {
        occupiedCoolingSetpoint: Math.round(cool * 100),
        occupiedHeatingSetpoint: Math.round(heat * 100),
    };
}

export function controlSequenceFor(capabilities?: Capabilities): number {
    if (capabilities?.hascoolonly === 1) {
        return ControlSequenceOfOperation.CoolingOnly;
    }
    return ControlSequenceOfOperation.CoolingAndHeating;
}

/**
 * MELView fan code -> Matter FanControl fanMode. Code 0 (auto fan) is Auto when
 * the fan cluster has the Auto feature, and Off otherwise, which with 0% is
 * also what Home sends back to select auto fan. A speed maps by stage: the
 * lowest is Low, the highest High, anything between Medium.
 */
export function fanCodeToFanMode(setfan: number | undefined, capabilities?: Capabilities, autoFan = false): number {
    if (setfan === 0) {
        return autoFan ? FanMode.Auto : FanMode.Off;
    }
    switch (fanLevelForCode(setfan, capabilities)) {
        case 'high':
            return FanMode.High;
        case 'medium':
            return FanMode.Medium;
        default:
            return FanMode.Low;
    }
}

/**
 * Inbound: a named Matter fan mode -> the MELView fan code to send, or
 * undefined for Off, Auto and Smart, which select auto fan (or the lowest
 * speed) through the 0% path instead.
 */
export function fanModeToFanCode(fanMode: number, capabilities?: Capabilities): number | undefined {
    switch (fanMode) {
        case FanMode.Low:
            return fanCodeForLevel('low', capabilities);
        case FanMode.Medium:
            return fanCodeForLevel('medium', capabilities);
        case FanMode.High:
        case FanMode.On:
            return fanCodeForLevel('high', capabilities);
        default:
            return undefined;
    }
}

/** MELView fan code -> Matter FanControl percentSetting (0-100). */
export function fanCodeToPercent(setfan: number | undefined, capabilities?: Capabilities): number {
    return Math.round(fanCodeToRotationSpeed(setfan, capabilities) as number);
}

/** Inbound: Matter percentSetting (0-100) -> MELView fan code. */
export function percentToFanCode(percent: number | null, capabilities?: Capabilities): number {
    return rotationSpeedToFanCode(percent ?? 0, capabilities);
}

