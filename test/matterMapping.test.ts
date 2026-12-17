import {test} from 'node:test';
import assert from 'node:assert/strict';
import {clusters} from 'homebridge';
import {
    autoModeLimits,
    ControlSequenceOfOperation,
    controlSequenceFor,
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
    runningStateFor,
    SystemMode,
    systemModeToCommand,
    ThermostatRunningMode,
    toCentiDegrees,
    workModeToSystemMode,
} from '../src/matterMapping';
import {Capabilities, State, WorkMode} from '../src/data';

function caps(partial: Partial<Capabilities>): Capabilities {
    return partial as Capabilities;
}

/** A unit that supports everything, so mode gating doesn't confuse other cases. */
const FULL_SUPPORT: ModeSupport = {auto: true, dry: true, heat: true};

test('temperatures convert to/from Matter centi-degrees', () => {
    assert.equal(toCentiDegrees('21'), 2100);
    assert.equal(toCentiDegrees(18.5), 1850);
    assert.equal(toCentiDegrees(''), undefined);
    assert.equal(toCentiDegrees(undefined), undefined);
    assert.equal(fromCentiDegrees(2100), 21);
});

test('work mode maps to Matter systemMode, off when unpowered', () => {
    assert.equal(workModeToSystemMode({power: 0, setmode: WorkMode.COOL} as State), SystemMode.Off);
    assert.equal(workModeToSystemMode({power: 1, setmode: WorkMode.HEAT} as State), SystemMode.Heat);
    assert.equal(workModeToSystemMode({power: 1, setmode: WorkMode.COOL} as State), SystemMode.Cool);
    assert.equal(workModeToSystemMode({power: 1, setmode: WorkMode.DRY} as State), SystemMode.Dry);
    assert.equal(workModeToSystemMode({power: 1, setmode: WorkMode.FAN} as State), SystemMode.FanOnly);
});

test('auto work mode shows as heat or cool, since the thermostat has no AutoMode feature', () => {
    // Regression: SystemMode.Auto without AutoMode made Matter refuse to register the accessory.
    const auto = {power: 1, setmode: WorkMode.AUTO, settemp: '22'};
    assert.equal(workModeToSystemMode({...auto, roomtemp: '19'} as State), SystemMode.Heat);
    assert.equal(workModeToSystemMode({...auto, roomtemp: '25'} as State), SystemMode.Cool);
});

test('with Auto hidden, a unit in auto shows the way MELView says it is working', () => {
    const auto = {power: 1, setmode: WorkMode.AUTO, settemp: '22', roomtemp: '19'};
    assert.equal(workModeToSystemMode({...auto, automode: 3} as State), SystemMode.Cool, 'cooling, though the room is below the setpoint');
    assert.equal(workModeToSystemMode({...auto, automode: 2, roomtemp: '25'} as State), SystemMode.Heat);
});

test('inbound systemMode maps to power + work mode', () => {
    assert.deepEqual(systemModeToCommand(SystemMode.Off, FULL_SUPPORT), {power: 0});
    assert.deepEqual(systemModeToCommand(SystemMode.Heat, FULL_SUPPORT), {power: 1, workMode: WorkMode.HEAT});
    assert.deepEqual(systemModeToCommand(SystemMode.Cool, FULL_SUPPORT), {power: 1, workMode: WorkMode.COOL});
    assert.deepEqual(systemModeToCommand(SystemMode.Auto, FULL_SUPPORT), {power: 1, workMode: WorkMode.AUTO});
    assert.deepEqual(systemModeToCommand(SystemMode.Dry, FULL_SUPPORT), {power: 1, workMode: WorkMode.DRY});
    assert.deepEqual(systemModeToCommand(SystemMode.FanOnly, FULL_SUPPORT), {power: 1, workMode: WorkMode.FAN});
});

test('modes the unit cannot do are refused rather than sent to MELView', () => {
    const support = modeSupportFor(caps({hasautomode: 0, hasdrymode: 0, hascoolonly: 1}), true);
    assert.equal(systemModeToCommand(SystemMode.Auto, support), undefined);
    assert.equal(systemModeToCommand(SystemMode.Dry, support), undefined);
    assert.equal(systemModeToCommand(SystemMode.Heat, support), undefined);
    // Cool and off stay available on every unit.
    assert.deepEqual(systemModeToCommand(SystemMode.Cool, support), {power: 1, workMode: WorkMode.COOL});
    assert.deepEqual(systemModeToCommand(SystemMode.Off, support), {power: 0});
});

test('dry needs both the capability and the config opt-in', () => {
    const dryCapable = caps({hasdrymode: 1});
    assert.equal(modeSupportFor(dryCapable, true).dry, true);
    assert.equal(modeSupportFor(dryCapable, false).dry, false);
    assert.equal(modeSupportFor(caps({hasdrymode: 0}), true).dry, false);
    assert.equal(modeSupportFor(undefined, true).dry, false);
});

test('auto and heat support are read from the unit capabilities', () => {
    assert.equal(modeSupportFor(caps({hasautomode: 1})).auto, true);
    assert.equal(modeSupportFor(caps({hasautomode: 0})).auto, false);
    assert.equal(modeSupportFor(caps({hascoolonly: 1})).heat, false);
    assert.equal(modeSupportFor(caps({hascoolonly: 0})).heat, true);
});

test('an unrecognised systemMode is ignored rather than powering the unit off', () => {
    assert.equal(systemModeToCommand(99, FULL_SUPPORT), undefined);
});

test('the single MELView setpoint is clamped into each mode range', () => {
    const limits = {cool: {min: 16, max: 31}, heat: {min: 10, max: 31}};

    // Regression: a heat-mode setpoint below the cooling minimum used to be
    // written unclamped, which Matter rejects with a ConstraintError.
    assert.deepEqual(occupiedSetpoints('12', limits),
        {occupiedCoolingSetpoint: 1600, occupiedHeatingSetpoint: 1200});
    assert.deepEqual(occupiedSetpoints('21', limits),
        {occupiedCoolingSetpoint: 2100, occupiedHeatingSetpoint: 2100});
    assert.deepEqual(occupiedSetpoints('35', limits),
        {occupiedCoolingSetpoint: 3100, occupiedHeatingSetpoint: 3100});
});

test('heating above the cooling maximum remains visible on this non-auto thermostat', () => {
    const limits = {cool: {min: 16, max: 28}, heat: {min: 10, max: 31}};
    const setpoints = occupiedSetpoints('31', limits)!;
    assert.deepEqual(setpoints, {occupiedCoolingSetpoint: 2800, occupiedHeatingSetpoint: 3100});
});

test('an unusable setpoint is omitted rather than sent as NaN', () => {
    const limits = {cool: {min: 16, max: 31}, heat: {min: 10, max: 31}};
    assert.equal(occupiedSetpoints('', limits), undefined);
    assert.equal(occupiedSetpoints(undefined, limits), undefined);
});

test('the hand-written Matter enum values match the spec definitions', () => {
    assert.deepEqual({...SystemMode}, {
        Off: clusters.Thermostat.SystemMode.Off,
        Auto: clusters.Thermostat.SystemMode.Auto,
        Cool: clusters.Thermostat.SystemMode.Cool,
        Heat: clusters.Thermostat.SystemMode.Heat,
        FanOnly: clusters.Thermostat.SystemMode.FanOnly,
        Dry: clusters.Thermostat.SystemMode.Dry,
    });
    assert.deepEqual({...ControlSequenceOfOperation}, {
        CoolingOnly: clusters.Thermostat.ControlSequenceOfOperation.CoolingOnly,
        HeatingOnly: clusters.Thermostat.ControlSequenceOfOperation.HeatingOnly,
        CoolingAndHeating: clusters.Thermostat.ControlSequenceOfOperation.CoolingAndHeating,
    });
    assert.deepEqual({...FanMode}, {
        Off: clusters.FanControl.FanMode.Off,
        Low: clusters.FanControl.FanMode.Low,
        Medium: clusters.FanControl.FanMode.Medium,
        High: clusters.FanControl.FanMode.High,
        On: clusters.FanControl.FanMode.On,
        Auto: clusters.FanControl.FanMode.Auto,
        Smart: clusters.FanControl.FanMode.Smart,
    });
    assert.deepEqual({...FanModeSequence}, {
        OffLowMedHigh: clusters.FanControl.FanModeSequence.OffLowMedHigh,
        OffLowMedHighAuto: clusters.FanControl.FanModeSequence.OffLowMedHighAuto,
    });
    assert.deepEqual({...ThermostatRunningMode}, {
        Off: clusters.Thermostat.ThermostatRunningMode.Off,
        Cool: clusters.Thermostat.ThermostatRunningMode.Cool,
        Heat: clusters.Thermostat.ThermostatRunningMode.Heat,
    });
});

test('control sequence reflects cool-only capability', () => {
    assert.equal(controlSequenceFor(caps({hascoolonly: 1})), ControlSequenceOfOperation.CoolingOnly);
    assert.equal(controlSequenceFor(caps({hascoolonly: 0})), ControlSequenceOfOperation.CoolingAndHeating);
    assert.equal(controlSequenceFor(undefined), ControlSequenceOfOperation.CoolingAndHeating);
});

test('fan code maps to Matter fanMode buckets (5-stage)', () => {
    const c = caps({fanstage: 5, hasautofan: 0});
    assert.equal(fanCodeToFanMode(1, c), FanMode.Low);
    assert.equal(fanCodeToFanMode(3, c), FanMode.Medium);
    assert.equal(fanCodeToFanMode(6, c), FanMode.High);
    assert.equal(fanCodeToFanMode(0, c), FanMode.Off);
});

test('auto fan is reported as 0%/Off and selected by 0%', () => {
    // Regression: FanMode.Auto needs a FanControl Auto feature Homebridge doesn't provide.
    const c = caps({fanstage: 5, hasautofan: 1});
    assert.equal(fanCodeToFanMode(0, c), FanMode.Off);
    assert.equal(fanCodeToPercent(0, c), 0);
    assert.equal(percentToFanCode(0, c), 0);
});

test('fan percent round-trips through code mapping (5-stage)', () => {
    const c = caps({fanstage: 5, hasautofan: 0});
    assert.equal(fanCodeToPercent(5, c), 80);
    assert.equal(percentToFanCode(80, c), 5);
    assert.equal(percentToFanCode(100, c), 6);
});

test('all Mitsubishi fan ladders round-trip through integer Matter percentages', () => {
    const ladders = [[5], [2, 5], [2, 3, 5], [2, 3, 5, 6], [1, 2, 3, 5, 6]];
    ladders.forEach((codes, index) => {
        const c = caps({fanstage: index + 1, hasautofan: 0});
        codes.forEach((code, stage) => {
            const percent = Math.round((stage + 1) * 100 / codes.length);
            assert.equal(fanCodeToPercent(code, c), percent);
            assert.equal(percentToFanCode(percent, c), code);
        });
    });
});

test('zero percent selects the lowest speed when auto fan is unsupported', () => {
    assert.equal(percentToFanCode(0, caps({fanstage: 3, hasautofan: 0})), 2);
});

test('auto work mode is Auto on a thermostat with the AutoMode feature', () => {
    const auto = {power: 1, setmode: WorkMode.AUTO, settemp: '22', roomtemp: '19'} as State;
    assert.equal(workModeToSystemMode(auto, true), SystemMode.Auto);
    assert.equal(workModeToSystemMode({...auto, power: 0}, true), SystemMode.Off);
});

test('running mode says which way the unit is working, including in auto', () => {
    const on = {power: 1} as State;
    assert.equal(runningModeFor({...on, setmode: WorkMode.HEAT}), ThermostatRunningMode.Heat);
    assert.equal(runningModeFor({...on, setmode: WorkMode.COOL}), ThermostatRunningMode.Cool);
    assert.equal(runningModeFor({...on, setmode: WorkMode.AUTO, automode: 2}), ThermostatRunningMode.Heat);
    assert.equal(runningModeFor({...on, setmode: WorkMode.AUTO, automode: 3}), ThermostatRunningMode.Cool);
    assert.equal(runningModeFor({...on, setmode: WorkMode.AUTO, automode: 0}), ThermostatRunningMode.Off);
    assert.equal(runningModeFor({...on, setmode: WorkMode.FAN}), ThermostatRunningMode.Off);
    assert.equal(runningModeFor({power: 0, setmode: WorkMode.HEAT} as State), ThermostatRunningMode.Off);
    assert.equal(runningModeFor({...on, setmode: WorkMode.HEAT, standby: 1}), ThermostatRunningMode.Off);
});

test('running state is heating, cooling or idle, and idle while the unit holds off', () => {
    const on = {power: 1, standby: 0} as State;
    const idle = {heat: false, cool: false, fan: false};
    assert.deepEqual(runningStateFor({...on, setmode: WorkMode.HEAT}), {heat: true, cool: false, fan: true});
    assert.deepEqual(runningStateFor({...on, setmode: WorkMode.COOL}), {heat: false, cool: true, fan: true});
    assert.deepEqual(runningStateFor({...on, setmode: WorkMode.DRY}), {heat: false, cool: true, fan: true});
    assert.deepEqual(runningStateFor({...on, setmode: WorkMode.FAN}), {heat: false, cool: false, fan: true});
    assert.deepEqual(runningStateFor({...on, setmode: WorkMode.AUTO, automode: 2}), {heat: true, cool: false, fan: true});
    assert.deepEqual(runningStateFor({...on, setmode: WorkMode.AUTO, automode: 3}), {heat: false, cool: true, fan: true});
    // Defrosting or warming up: MELView's standby.
    assert.deepEqual(runningStateFor({...on, setmode: WorkMode.HEAT, standby: 1}), idle);
    assert.deepEqual(runningStateFor({...on, power: 0, setmode: WorkMode.HEAT}), idle);
});

test('auto limits keep cooling at or above heating, as AutoMode requires', () => {
    const limits = autoModeLimits({cool: {min: 16, max: 28}, heat: {min: 10, max: 31}});
    assert.deepEqual(limits, {cool: {min: 16, max: 28}, heat: {min: 10, max: 28}});
    // Every setpoint the unit can report then gives cool >= heat.
    for (let t = 5; t <= 35; t += 0.5) {
        const s = occupiedSetpoints(t, limits)!;
        assert.ok(s.occupiedCoolingSetpoint >= s.occupiedHeatingSetpoint, `cool < heat at ${t}`);
    }
    assert.deepEqual(autoModeLimits({cool: {min: 16, max: 31}, heat: {min: 18, max: 30}}),
        {cool: {min: 18, max: 31}, heat: {min: 18, max: 30}});
});

test('named fan modes pick the lowest, middle and highest stage', () => {
    const ladders: Record<number, [number, number, number]> = {
        1: [5, 5, 5], 2: [2, 5, 5], 3: [2, 3, 5], 4: [2, 5, 6], 5: [1, 3, 6],
    };
    for (const [stages, [low, medium, high]] of Object.entries(ladders)) {
        const c = caps({fanstage: Number(stages), hasautofan: 1});
        assert.equal(fanModeToFanCode(FanMode.Low, c), low, `${stages}-stage low`);
        assert.equal(fanModeToFanCode(FanMode.Medium, c), medium, `${stages}-stage medium`);
        assert.equal(fanModeToFanCode(FanMode.High, c), high, `${stages}-stage high`);
        assert.equal(fanModeToFanCode(FanMode.On, c), high, `${stages}-stage on`);
    }
    for (const mode of [FanMode.Off, FanMode.Auto, FanMode.Smart]) {
        assert.equal(fanModeToFanCode(mode, caps({fanstage: 5})), undefined);
    }
});

test('a three-stage medium speed reads as Medium, not High', () => {
    // Regression: medium is 67%, which the old percentage buckets called High.
    const c = caps({fanstage: 3, hasautofan: 0});
    assert.equal(fanCodeToFanMode(2, c), FanMode.Low);
    assert.equal(fanCodeToFanMode(3, c), FanMode.Medium);
    assert.equal(fanCodeToFanMode(5, c), FanMode.High);
});

test('a named fan mode round-trips through the unit and back', () => {
    for (const stages of [2, 3, 4, 5]) {
        const c = caps({fanstage: stages, hasautofan: 1});
        for (const mode of [FanMode.Low, FanMode.High]) {
            assert.equal(fanCodeToFanMode(fanModeToFanCode(mode, c), c, true), mode, `${stages}-stage ${mode}`);
        }
    }
    const five = caps({fanstage: 5, hasautofan: 1});
    assert.equal(fanCodeToFanMode(fanModeToFanCode(FanMode.Medium, five), five, true), FanMode.Medium);
});

test('auto fan reads as Auto when the fan cluster has the Auto feature', () => {
    const c = caps({fanstage: 5, hasautofan: 1});
    assert.equal(fanCodeToFanMode(0, c, true), FanMode.Auto);
    assert.equal(fanCodeToFanMode(0, c, false), FanMode.Off);
});
