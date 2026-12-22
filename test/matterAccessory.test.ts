import {test} from 'node:test';
import assert from 'node:assert/strict';
import {API, Logger, MatterAccessory, PlatformConfig} from 'homebridge';

import {Capabilities, CommandResponse, State, Unit, WorkMode} from '../src/data';
import {commandTiming, MelviewMatterAccessory, TURN_OFF_MODE_WINDOW_MS} from '../src/matterAccessory';

// Writes wait to be grouped before sending; most tests check what is sent, not when.
commandTiming.settleMs = 0;
commandTiming.maxWaitMs = 0;
commandTiming.handlersWaitForSend = true;
import {Command} from '../src/melviewCommand';
import {MelviewMitsubishiHomebridgePlatform} from '../src/platform';
import {FanMode, FanModeSequence, SystemMode, ThermostatRunningMode} from '../src/matterMapping';

const noop = () => undefined;
const silentLog = {debug: noop, info: noop, warn: noop, error: noop, log: noop, success: noop} as unknown as Logger;

function device(): Unit {
    return {
        room: 'Study',
        unitid: 'unit-1',
        power: '0',
        wifi: '1',
        mode: '3',
        temp: '21',
        settemp: '21',
        status: 'ok',
        schedule1: 0,
        capabilities: {
            adaptortype: 'MAC-568IF-E',
            hasautomode: 1,
            hascoolonly: 0,
            hasautofan: 1,
            hasdrymode: 1,
            hasenergy: 0,
            fanstage: 5,
        } as Capabilities,
        state: {
            power: 0,
            setmode: WorkMode.COOL,
            automode: 0,
            setfan: 1,
            settemp: '21',
            roomtemp: '21',
            outdoortemp: '14',
            fault: '',
            error: 'ok',
        } as State,
    };
}

function platform(command: (first: Command, ...rest: Command[]) => Promise<CommandResponse>,
    log: Logger = silentLog, config: Record<string, unknown> = {}): MelviewMitsubishiHomebridgePlatform {
    // Composable stand-ins that record which features were asked for.
    const server = (name: string) => ({with: (...features: string[]) => ({server: name, features})});
    const matter = {
        uuid: {generate: (value: string) => value},
        deviceTypes: {
            RoomAirConditioner: {stock: true, with: (...parts: unknown[]) => ({stock: false, parts})},
            TemperatureSensor: {},
        },
        deviceRequirements: {
            RoomAirConditioner: {ThermostatServer: server('thermostat'), FanControlServer: server('fanControl')},
        },
        updateAccessoryState: async () => undefined,
    };
    return {
        log,
        config: config as PlatformConfig,
        api: {matter} as unknown as API,
        melviewService: {command},
    } as unknown as MelviewMitsubishiHomebridgePlatform;
}

test('Matter commands for one unit are sent to MELView in order', async () => {
    let releaseFirst!: () => void;
    const firstMayFinish = new Promise<void>(resolve => {
        releaseFirst = resolve;
    });
    const calls: string[] = [];
    let active = 0;
    let maxActive = 0;

    const controller = new MelviewMatterAccessory(platform(async (first, ...rest) => {
        active++;
        maxActive = Math.max(maxActive, active);
        const serialised = [first, ...rest].map(command => command.execute());
        calls.push(serialised.join(','));
        if (calls.length === 1) {
            await firstMayFinish;
        }
        active--;
        return {error: 'ok', lc: ''} as CommandResponse;
    }), device());
    const accessory: MatterAccessory = controller.buildAccessories()[0];

    const turnOn = Promise.resolve(accessory.handlers!.onOff!.on!(undefined));
    // Let the first batch go, so the second change is a batch of its own.
    await new Promise(resolve => setTimeout(resolve, 10));
    const turnOff = Promise.resolve(accessory.handlers!.onOff!.off!(undefined));
    await new Promise(resolve => setTimeout(resolve, 10));

    assert.deepEqual(calls, ['PW1'], 'the second command waits for the first');
    assert.equal(maxActive, 1);

    releaseFirst();
    await Promise.all([turnOn, turnOff]);

    assert.deepEqual(calls, ['PW1', 'PW0']);
    assert.equal(maxActive, 1);
});

test('a status poll started before a command cannot overwrite the accepted command', async () => {
    let finishPoll!: (state: State) => void;
    const unit = device();
    const staleState = {...unit.state!};
    const p = platform(async () => ({error: 'ok', lc: ''} as CommandResponse));
    p.melviewService!.getStatus = () => new Promise(resolve => {
        finishPoll = resolve;
    });
    const controller = new MelviewMatterAccessory(p, unit);
    // Invoke the timer callback directly so this race is deterministic.
    (controller as unknown as {pollOnce(): void}).pollOnce();
    await controller.buildAccessories()[0].handlers!.onOff!.on!(undefined);
    finishPoll(staleState);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(unit.state!.power, 1);
});

test('polls are skipped while a command is pending', async () => {
    let finishCommand!: () => void;
    const p = platform(async () => {
        await new Promise<void>(resolve => {
            finishCommand = resolve;
        });
        return {error: 'ok', lc: ''} as CommandResponse;
    });
    let polls = 0;
    p.melviewService!.getStatus = async () => {
        polls++;
        return device().state!;
    };
    const controller = new MelviewMatterAccessory(p, device());
    const command = controller.buildAccessories()[0].handlers!.onOff!.on!(undefined);
    // Let the batch timer fire, so the command is in flight.
    await new Promise(resolve => setTimeout(resolve, 10));
    (controller as unknown as {pollOnce(): void}).pollOnce();
    finishCommand();
    await command;
    assert.equal(polls, 0);
});

test('heating setpoints use heating capabilities even when a mode change is queued', async () => {
    const unit = device();
    unit.capabilities!.max = {'1': {min: 10, max: 30}, '3': {min: 18, max: 28}};
    const calls: string[] = [];
    const controller = new MelviewMatterAccessory(platform(async (first, ...rest) => {
        calls.push([first, ...rest].map(c => c.execute()).join(','));
        return {error: 'ok', lc: ''} as CommandResponse;
    }), unit);
    const thermostat = controller.buildAccessories()[0].handlers!.thermostat!;
    await Promise.all([
        thermostat.systemModeChange!({systemMode: SystemMode.Heat}),
        thermostat.occupiedHeatingSetpointChange!({occupiedHeatingSetpoint: 1200}),
    ]);
    // One command, and the setpoint was still clamped to the heating range it lands in.
    assert.deepEqual(calls, ['PW1,MD1,TS12']);
});

test('turning the unit on in Heat at a temperature is one command', async () => {
    // What Apple Home sends for one tap: on, the mode, then the setpoint.
    const saved = {...commandTiming};
    commandTiming.settleMs = 50;
    commandTiming.maxWaitMs = 500;
    try {
        const unit = device();
        unit.state!.power = 0;
        const {calls, controller} = recordingPlatform(unit);
        const handlers = controller.buildAccessories()[0].handlers!;
        const on = handlers.onOff!.on!(undefined);
        const mode = handlers.thermostat!.systemModeChange!({systemMode: SystemMode.Heat});
        await new Promise(resolve => setTimeout(resolve, 20));
        const setpoint = handlers.thermostat!.occupiedHeatingSetpointChange!({occupiedHeatingSetpoint: 2200});
        await Promise.all([on, mode, setpoint]);
        assert.deepEqual(calls, ['PW1,MD1,TS22']);
    } finally {
        Object.assign(commandTiming, saved);
    }
});

/** Runs Home's writes against a unit, grouped as they are in use, and gives back what was sent. */
async function sentFor(power: number, writes: (handlers: NonNullable<MatterAccessory['handlers']>) => unknown[] | Promise<unknown[]>,
    settemp = '22'): Promise<string[]> {
    const saved = {...commandTiming};
    commandTiming.settleMs = 50;
    commandTiming.maxWaitMs = 2000;
    try {
        const unit = device();
        unit.state!.power = power;
        unit.state!.settemp = settemp;
        const {calls, controller} = recordingPlatform(unit);
        await Promise.all(await writes(controller.buildAccessories()[0].handlers!));
        return calls;
    } finally {
        Object.assign(commandTiming, saved);
    }
}

test('a "turn off" automation leaves a unit that is already off alone', async () => {
    // Live capture at 3:20 AM: off, then the mode saved with it. The off is the
    // plugin's own value, so it is ignored as an echo and only the mode is queued.
    assert.deepEqual(await sentFor(0, h => [
        h.onOff!.off!(undefined),
        h.thermostat!.systemModeChange!({systemMode: SystemMode.Cool}),
    ]), []);
});

test('a "turn off" automation with a setpoint never turns the unit on', async () => {
    // The next night's capture: both setpoints first, then off, then the mode.
    for (const power of [0, 1]) {
        assert.deepEqual(await sentFor(power, h => [
            h.thermostat!.occupiedCoolingSetpointChange!({occupiedCoolingSetpoint: 2100}),
            h.thermostat!.occupiedHeatingSetpointChange!({occupiedHeatingSetpoint: 2100}),
            h.onOff!.off!(undefined),
            h.thermostat!.systemModeChange!({systemMode: SystemMode.Cool}),
        ]), ['TS21,PW0'], `unit starting with power ${power}`);
    }
});

test('off wins over a mode that arrives just before it', async () => {
    assert.deepEqual(await sentFor(1, h => [
        h.thermostat!.systemModeChange!({systemMode: SystemMode.Heat}),
        h.onOff!.off!(undefined),
    ]), ['PW0']);
});

test('an on after an off, or a mode picked later, still turns the unit on', async () => {
    assert.deepEqual(await sentFor(0, h => [
        h.onOff!.off!(undefined),
        h.onOff!.on!(undefined),
        h.thermostat!.systemModeChange!({systemMode: SystemMode.Heat}),
    ]), ['PW1,MD1']);
    assert.deepEqual(await sentFor(1, async h => {
        const off = h.onOff!.off!(undefined);
        await new Promise(resolve => setTimeout(resolve, TURN_OFF_MODE_WINDOW_MS + 50));
        return [off, h.thermostat!.systemModeChange!({systemMode: SystemMode.Heat})];
    }), ['PW0', 'PW1,MD1']);
});

test('a rejected batch leaves the state as it was and fails every write in it', async () => {
    const unit = device();
    unit.state!.power = 0;
    const controller = new MelviewMatterAccessory(platform(async () => {
        throw new Error('MELView is down');
    }), unit);
    const handlers = controller.buildAccessories()[0].handlers!;
    const results = await Promise.allSettled([
        Promise.resolve(handlers.onOff!.on!(undefined)),
        Promise.resolve(handlers.thermostat!.systemModeChange!({systemMode: SystemMode.Heat})),
    ]);
    assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected']);
    assert.equal(unit.state!.power, 0);
});

test('setpoints respect the unit temperature step', async () => {
    for (const [halfdeg, expected] of [[0, 'TS22'], [1, 'TS21.5']]) {
        const unit = device();
        unit.capabilities!.halfdeg = halfdeg as number;
        const calls: string[] = [];
        const controller = new MelviewMatterAccessory(platform(async first => {
            calls.push(first.execute());
            return {error: 'ok', lc: ''} as CommandResponse;
        }), unit);
        await controller.buildAccessories()[0].handlers!.thermostat!.occupiedCoolingSetpointChange!(
            {occupiedCoolingSetpoint: 2160});
        assert.deepEqual(calls, [expected]);
    }
});

test('an enabled outdoor tile survives a missing startup reading and later recovers', async () => {
    const unit = device();
    unit.state!.outdoortemp = '';
    const p = platform(async () => ({error: 'ok'} as CommandResponse));
    p.config.outdoorTemperature = true;
    const updates: unknown[] = [];
    p.api.matter!.updateAccessoryState = async (_uuid, cluster, state) => {
        if (cluster === 'temperatureMeasurement') {
updates.push(state);
}
    };
    const controller = new MelviewMatterAccessory(p, unit);
    const accessories = controller.buildAccessories();
    assert.equal(accessories.length, 2);
    assert.deepEqual(accessories[1].clusters!.temperatureMeasurement, {measuredValue: null});
    unit.state!.outdoortemp = '14';
    await controller.pushState();
    assert.deepEqual(updates, [{measuredValue: 1400}]);
});

test('a heating setpoint written while the unit is cooling respects the cooling limits', async () => {
    const unit = device();
    unit.capabilities!.max = {'1': {min: 10, max: 30}, '3': {min: 18, max: 28}};
    const calls: string[] = [];
    const controller = new MelviewMatterAccessory(platform(async first => {
        calls.push(first.execute());
        return {error: 'ok', lc: ''} as CommandResponse;
    }), unit);
    // MELView keeps one setpoint for every mode, so sending the heating minimum
    // to a cooling unit would ask for a temperature it cannot hold.
    await controller.buildAccessories()[0].handlers!.thermostat!.occupiedHeatingSetpointChange!(
        {occupiedHeatingSetpoint: 1000});
    assert.deepEqual(calls, ['TS18']);
});

test('startup names where local control will aim', () => {
    const infos: string[] = [];
    const log = {...silentLog, info: (...args: unknown[]) => infos.push(args.join(' '))} as unknown as Logger;
    const noCommand = async () => ({} as CommandResponse);

    const reachable = device();
    reachable.capabilities!.localip = '10.11.3.251';
    new MelviewMatterAccessory(platform(noCommand, log), reachable);

    // This address is what a refusing unit has to be probed at, so it should
    // not take debug logging to find it.
    assert.ok(infos.some(i => i.includes('10.11.3.251') && i.includes('MAC-568IF-E')),
        `fast path not logged: ${JSON.stringify(infos)}`);

    infos.length = 0;
    new MelviewMatterAccessory(platform(noCommand, log), device());

    assert.ok(infos.some(i => i.includes('no local address reported')),
        `missing address not reported: ${JSON.stringify(infos)}`);
});

test('a state push does not loop back into MELView commands', async () => {
    const calls: string[] = [];
    const pushed: Record<string, unknown> = {};
    const p = platform(async (first, ...rest) => {
        calls.push([first, ...rest].map(command => command.execute()).join(','));
        return {error: 'ok', lc: ''} as CommandResponse;
    });
    // Capture what the plugin writes into Matter, so the echo can be replayed
    // exactly as Homebridge's behaviours replay it from the $Changed events.
    (p.api.matter as unknown as {
        updateAccessoryState: (u: string, c: string, a: Record<string, unknown>) => Promise<void>;
    }).updateAccessoryState = async (_uuid, _cluster, attributes) => {
        Object.assign(pushed, attributes);
    };

    const controller = new MelviewMatterAccessory(p, device());
    const accessory: MatterAccessory = controller.buildAccessories()[0];
    await controller.pushState();

    const onOff = accessory.handlers!.onOff!;
    await Promise.resolve(pushed.onOff ? onOff.on!(undefined) : onOff.off!(undefined));
    await Promise.resolve(accessory.handlers!.thermostat!.systemModeChange!(
        {systemMode: pushed.systemMode as number}));
    await Promise.resolve(accessory.handlers!.fanControl!.percentSettingChange!(
        {percentSetting: pushed.percentSetting as number}));
    await Promise.resolve(accessory.handlers!.fanControl!.fanModeChange!(
        {fanMode: pushed.fanMode as number}));
    await new Promise(resolve => setImmediate(resolve));

    // Homebridge's Matter behaviours react to attribute $Changed events, which
    // fire for the plugin's own writes. Acting on them would command MELView
    // several times a second, for ever.
    assert.deepEqual(calls, [], `a push was echoed back as commands: ${JSON.stringify(calls)}`);
});

test('a real change is still obeyed after an echo is ignored', async () => {
    const calls: string[] = [];
    const p = platform(async (first, ...rest) => {
        calls.push([first, ...rest].map(command => command.execute()).join(','));
        return {error: 'ok', lc: ''} as CommandResponse;
    });
    const controller = new MelviewMatterAccessory(p, device());
    const accessory: MatterAccessory = controller.buildAccessories()[0];

    // The unit is off, so an echoed "off" is suppressed - but a genuine "on"
    // straight afterwards must still reach MELView.
    await Promise.resolve(accessory.handlers!.onOff!.off!(undefined));
    await Promise.resolve(accessory.handlers!.onOff!.on!(undefined));
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(calls, ['PW1']);
});

function recordingPlatform(unit: Unit) {
    const calls: string[] = [];
    const p = platform(async (first, ...rest) => {
        calls.push([first, ...rest].map(command => command.execute()).join(','));
        return {error: 'ok', lc: ''} as CommandResponse;
    });
    return {calls, controller: new MelviewMatterAccessory(p, unit)};
}

test('named fan modes reach the unit instead of being ignored', async () => {
    // Regression: Low/Medium/High were left to a percentage change that Matter never sends.
    const unit = device();
    unit.state!.setfan = 6; // start at high, so the first request is a real change
    const {calls, controller} = recordingPlatform(unit);
    const fan = controller.buildAccessories()[0].handlers!.fanControl!;
    await fan.fanModeChange!({fanMode: FanMode.Low});
    await fan.fanModeChange!({fanMode: FanMode.Medium});
    await fan.fanModeChange!({fanMode: FanMode.High});
    await fan.fanModeChange!({fanMode: FanMode.Auto});
    assert.deepEqual(calls, ['FS1', 'FS3', 'FS6', 'FS0']);
});

test('Auto is hidden unless asked for, and a unit in auto shows the way it is working', () => {
    // Apple Home sends a choice of Auto on an air conditioner as Cool.
    const unit = device();
    unit.state!.power = 1;
    unit.state!.setmode = WorkMode.AUTO;
    unit.state!.automode = 3;
    unit.state!.setfan = 0;
    const accessory = new MelviewMatterAccessory(platform(async () => ({} as CommandResponse)), unit)
        .buildAccessories()[0];
    const thermostat = accessory.clusters.thermostat as Record<string, unknown>;
    assert.equal(thermostat.systemMode, SystemMode.Cool);
    assert.ok(!('minSetpointDeadBand' in thermostat));
    assert.ok(!('thermostatRunningMode' in thermostat));
    assert.deepEqual(thermostat.thermostatRunningState, {heat: false, cool: true, fan: true});
    // Auto fan stays: Home shows it properly.
    assert.deepEqual(accessory.deviceType, {stock: false, parts: [{server: 'fanControl', features: ['Auto']}]});
});

test('a unit that can run in auto gets an AutoMode thermostat and Auto fan when Auto is shown', () => {
    const unit = device();
    unit.state!.power = 1;
    unit.state!.setmode = WorkMode.AUTO;
    unit.state!.automode = 2;
    unit.state!.setfan = 0;
    const accessory = new MelviewMatterAccessory(platform(async () => ({} as CommandResponse), silentLog,
        {autoMode: true}), unit).buildAccessories()[0];
    const thermostat = accessory.clusters.thermostat as Record<string, unknown>;
    const fan = accessory.clusters.fanControl as Record<string, unknown>;
    // The deadband is what asks Homebridge 2.5+ for the AutoMode feature.
    assert.equal(thermostat.minSetpointDeadBand, 0);
    assert.equal(thermostat.systemMode, SystemMode.Auto);
    assert.equal(thermostat.thermostatRunningMode, ThermostatRunningMode.Heat);
    assert.ok((thermostat.maxCoolSetpointLimit as number) >= (thermostat.maxHeatSetpointLimit as number));
    assert.ok((thermostat.minCoolSetpointLimit as number) >= (thermostat.minHeatSetpointLimit as number));
    assert.equal(fan.fanModeSequence, FanModeSequence.OffLowMedHighAuto);
    assert.equal(fan.fanMode, FanMode.Auto);
    // Both features are composed in the plugin: Homebridge adds neither once the type is composed.
    assert.deepEqual(accessory.deviceType, {stock: false, parts: [
        {server: 'thermostat', features: ['Heating', 'Cooling', 'AutoMode']},
        {server: 'fanControl', features: ['Auto']},
    ]});
});

test('a unit without auto declares none of the AutoMode-only attributes', () => {
    // Matter refuses to register the accessory if they are set without the feature.
    const unit = device();
    unit.capabilities!.hasautomode = 0;
    unit.capabilities!.hasautofan = 0;
    const accessory = new MelviewMatterAccessory(platform(async () => ({} as CommandResponse)), unit)
        .buildAccessories()[0];
    const thermostat = accessory.clusters.thermostat as Record<string, unknown>;
    assert.ok(!('minSetpointDeadBand' in thermostat));
    assert.ok(!('thermostatRunningMode' in thermostat));
    assert.equal((accessory.clusters.fanControl as Record<string, unknown>).fanModeSequence,
        FanModeSequence.OffLowMedHigh);
    assert.deepEqual(accessory.deviceType, {stock: true, with: (accessory.deviceType as {with: unknown}).with});
});

test('a cool-only unit gets no AutoMode even if it reports auto', () => {
    const unit = device();
    unit.capabilities!.hascoolonly = 1;
    const accessory = new MelviewMatterAccessory(platform(async () => ({} as CommandResponse)), unit)
        .buildAccessories()[0];
    assert.ok(!('minSetpointDeadBand' in (accessory.clusters.thermostat as Record<string, unknown>)));
});

test('a setpoint written in auto uses the auto range', async () => {
    const unit = device();
    unit.capabilities!.max = {'1': {min: 10, max: 31}, '3': {min: 16, max: 31}, '8': {min: 19, max: 28}};
    unit.state!.power = 1;
    unit.state!.setmode = WorkMode.AUTO;
    const {calls, controller} = recordingPlatform(unit);
    const thermostat = controller.buildAccessories()[0].handlers!.thermostat!;
    await thermostat.occupiedHeatingSetpointChange!({occupiedHeatingSetpoint: 1500});
    await thermostat.occupiedCoolingSetpointChange!({occupiedCoolingSetpoint: 3000});
    assert.deepEqual(calls, ['TS19', 'TS28']);
});

test('choosing Auto in Home switches the unit to auto', async () => {
    const {calls, controller} = recordingPlatform(device());
    await controller.buildAccessories()[0].handlers!.thermostat!.systemModeChange!({systemMode: SystemMode.Auto});
    assert.deepEqual(calls, ['PW1,MD8']);
});

test('without deviceRequirements to compose them, no Auto features are offered', () => {
    // Declaring the AutoMode-only attributes on the stock type would make Matter refuse the accessory.
    const p = platform(async () => ({} as CommandResponse));
    delete (p.api.matter as unknown as {deviceRequirements?: unknown}).deviceRequirements;
    const accessory = new MelviewMatterAccessory(p, device()).buildAccessories()[0];
    const thermostat = accessory.clusters.thermostat as Record<string, unknown>;
    assert.ok(!('minSetpointDeadBand' in thermostat));
    assert.ok(!('thermostatRunningMode' in thermostat));
    assert.equal((accessory.clusters.fanControl as Record<string, unknown>).fanModeSequence,
        FanModeSequence.OffLowMedHigh);
    assert.equal((accessory.deviceType as {stock?: boolean}).stock, true);
});

test('auto fan is never shown as a fan that is off', () => {
    // Regression for "it set the heat pump to max fan": 1.5.x showed auto fan as
    // fanMode Off at 0%, which in Matter means the fan is off. A controller that
    // "turns the fan on" from there asks for 100%, the unit's top stage.
    const unit = device();
    unit.state!.power = 1;
    unit.state!.setfan = 0;
    const fan = new MelviewMatterAccessory(platform(async () => ({} as CommandResponse)), unit)
        .buildAccessories()[0].clusters.fanControl as Record<string, unknown>;
    assert.equal(fan.fanMode, FanMode.Auto);
    // Not the spec's null: Apple Home greys out its fan speed control for null,
    // leaving no way to pick a speed. The lowest stage is what the original showed.
    assert.equal(fan.percentSetting, 20);
    assert.equal(fan.percentCurrent, 20, 'a running unit shows its lowest stage, not 0');

    unit.state!.power = 0;
    const off = new MelviewMatterAccessory(platform(async () => ({} as CommandResponse)), unit)
        .buildAccessories()[0].clusters.fanControl as Record<string, unknown>;
    assert.equal(off.percentCurrent, 0);
});

test('a null speed write leaves the unit alone', async () => {
    // The spec: writing null to percentSetting means "no change".
    const unit = device();
    unit.state!.setfan = 3;
    const {calls, controller} = recordingPlatform(unit);
    await controller.buildAccessories()[0].handlers!.fanControl!.percentSettingChange!({percentSetting: null});
    assert.deepEqual(calls, []);
});

test('fan mode On selects auto fan rather than the top speed', async () => {
    const unit = device();
    unit.state!.setfan = 3;
    const {calls, controller} = recordingPlatform(unit);
    await controller.buildAccessories()[0].handlers!.fanControl!.fanModeChange!({fanMode: FanMode.On});
    assert.deepEqual(calls, ['FS0']);
});

test('fan mode On picks the top speed only on a unit without auto fan', async () => {
    const unit = device();
    unit.capabilities!.hasautofan = 0;
    unit.state!.setfan = 3;
    const {calls, controller} = recordingPlatform(unit);
    await controller.buildAccessories()[0].handlers!.fanControl!.fanModeChange!({fanMode: FanMode.On});
    assert.deepEqual(calls, ['FS6']);
});

test('a setpoint the unit already has is not sent again', async () => {
    // With AutoMode, raising heating past cooling makes Matter raise cooling to
    // match, and that second change reaches the cooling handler too.
    const unit = device();
    unit.state!.power = 1;
    unit.state!.setmode = WorkMode.HEAT;
    unit.state!.settemp = '23';
    const {calls, controller} = recordingPlatform(unit);
    const thermostat = controller.buildAccessories()[0].handlers!.thermostat!;
    await thermostat.occupiedHeatingSetpointChange!({occupiedHeatingSetpoint: 2500});
    await thermostat.occupiedCoolingSetpointChange!({occupiedCoolingSetpoint: 2500});
    assert.deepEqual(calls, ['TS25']);
});

test('a burst of fan writes from Apple Home sends only the last', async () => {
    // Apple Home turns a fan to Auto as High, then 100%, then Auto. Each sent on
    // its own would run the unit at its top speed on the way to auto.
    const saved = {...commandTiming};
    commandTiming.settleMs = 50;
    commandTiming.maxWaitMs = 500;
    try {
        const unit = device();
        unit.state!.setfan = 3;
        const {calls, controller} = recordingPlatform(unit);
        const fan = controller.buildAccessories()[0].handlers!.fanControl!;
        await Promise.all([
            fan.fanModeChange!({fanMode: FanMode.High}),
            fan.percentSettingChange!({percentSetting: 100}),
            fan.fanModeChange!({fanMode: FanMode.Auto}),
        ]);
        assert.deepEqual(calls, ['FS0']);

        // A write after the burst has settled is its own change.
        await fan.percentSettingChange!({percentSetting: 60});
        assert.deepEqual(calls, ['FS0', 'FS3']);
    } finally {
        Object.assign(commandTiming, saved);
    }
});

test('dragging the fan speed to 0% selects auto fan', async () => {
    const unit = device();
    unit.state!.setfan = 3;
    const {calls, controller} = recordingPlatform(unit);
    await controller.buildAccessories()[0].handlers!.fanControl!.percentSettingChange!({percentSetting: 0});
    assert.deepEqual(calls, ['FS0']);
});

test('handlers answer Home at once, so a burst on one attribute still groups', async () => {
    // Matter runs reactions to one attribute one at a time. A handler that held
    // Matter until its command was sent would keep Apple's High-then-Auto apart.
    const saved = {...commandTiming};
    Object.assign(commandTiming, {settleMs: 50, maxWaitMs: 500, handlersWaitForSend: false});
    try {
        const unit = device();
        unit.state!.setfan = 3;
        const {calls, controller} = recordingPlatform(unit);
        const fan = controller.buildAccessories()[0].handlers!.fanControl!;
        assert.equal(fan.fanModeChange!({fanMode: FanMode.High}), undefined, 'answered without waiting');
        await fan.percentSettingChange!({percentSetting: 100});
        await fan.fanModeChange!({fanMode: FanMode.Auto});
        assert.deepEqual(calls, [], 'nothing sent while the burst is still arriving');
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.deepEqual(calls, ['FS0']);
    } finally {
        Object.assign(commandTiming, saved);
    }
});

test('a failed command puts the real state back in Home when handlers do not wait', async () => {
    const saved = {...commandTiming};
    Object.assign(commandTiming, {settleMs: 0, maxWaitMs: 0, handlersWaitForSend: false});
    try {
        const unit = device();
        unit.state!.power = 0;
        const p = platform(async () => {
            throw new Error('MELView is down');
        });
        const pushes: unknown[] = [];
        const updateAccessoryState = p.api.matter!.updateAccessoryState;
        p.api.matter!.updateAccessoryState = async (uuid, cluster, attributes) => {
            if (cluster === 'onOff') {
                pushes.push(attributes);
            }
            return updateAccessoryState.call(p.api.matter, uuid, cluster, attributes);
        };
        const controller = new MelviewMatterAccessory(p, unit);
        controller.buildAccessories()[0].handlers!.onOff!.on!(undefined);
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(pushes.at(-1), {onOff: false}, 'Home is told the unit is still off');
    } finally {
        Object.assign(commandTiming, saved);
    }
});

test('auto fan shown at 20% coming back is not taken as a request for low', async () => {
    const unit = device();
    unit.state!.power = 1;
    unit.state!.setfan = 0;
    const {calls, controller} = recordingPlatform(unit);
    await controller.buildAccessories()[0].handlers!.fanControl!.percentSettingChange!({percentSetting: 20});
    assert.deepEqual(calls, []);
});

test('Home is told the indoor unit\'s model and the adaptor\'s firmware, as a factory accessory would say', () => {
    const unit = device();
    unit.capabilities!.modelname = ' MSZ-AP71VG(D/KD)2 ';
    unit.adaptorVersion = '43.00';
    const accessory = new MelviewMatterAccessory(platform(async () => ({} as CommandResponse)), unit).buildAccessories()[0];
    assert.equal(accessory.manufacturer, 'Mitsubishi Electric');
    assert.equal(accessory.model, 'MSZ-AP71VG(D/KD)2');
    assert.equal(accessory.firmwareRevision, '43.00');
    assert.equal(accessory.serialNumber, 'unit-1');

    const plain = new MelviewMatterAccessory(platform(async () => ({} as CommandResponse)), device()).buildAccessories()[0];
    assert.equal(plain.model, 'MAC-568IF-E', 'without a model name, the adaptor');
    assert.ok(!('firmwareRevision' in plain), 'no firmware rather than a made-up one');
});
