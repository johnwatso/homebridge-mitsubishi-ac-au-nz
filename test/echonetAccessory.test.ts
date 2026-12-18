import {test} from 'node:test';
import assert from 'node:assert/strict';
import {API, Logger, MatterAccessory, PlatformConfig} from 'homebridge';

import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {Capabilities, CommandResponse, EnergyReport, State, Unit, WorkMode} from '../src/data';
import {EnergyLedgerStore} from '../src/energy';
import {commandTiming, localTiming, MelviewMatterAccessory} from '../src/matterAccessory';
import {EPC, Property} from '../src/echonet';
import {Command} from '../src/melviewCommand';
import {MelviewMitsubishiHomebridgePlatform} from '../src/platform';

commandTiming.settleMs = 0;
commandTiming.maxWaitMs = 0;
commandTiming.handlersWaitForSend = true;

const noop = () => undefined;
const silentLog = {debug: noop, info: noop, warn: noop, error: noop, log: noop, success: noop} as unknown as Logger;

function device(): Unit {
    return {
        room: 'Lounge',
        unitid: 'unit-1',
        power: '0',
        wifi: '1',
        mode: '3',
        temp: '21',
        settemp: '21',
        status: 'ok',
        schedule1: 0,
        capabilities: {
            adaptortype: 'mac578',
            localip: '10.11.3.251',
            hasautomode: 1,
            hascoolonly: 0,
            hasautofan: 1,
            hasdrymode: 1,
            hasenergy: 0,
            halfdeg: 1,
            fanstage: 5,
        } as Capabilities,
        state: {
            power: 0,
            setmode: WorkMode.COOL,
            automode: 0,
            setfan: 0,
            settemp: '21',
            roomtemp: '21.5',
            outdoortemp: '14',
            fault: '',
            error: 'ok',
        } as State,
    };
}

/** A unit as it answers over ECHONET Lite. */
class FakeUnit {
    public sets: Property[][] = [];
    public reads = 0;
    public reachable = true;
    public refuse: number[] = [];
    public properties = new Map<number, Buffer>([
        [EPC.power, Buffer.from([0x31])],
        [EPC.mode, Buffer.from([0x42])],
        [EPC.setpoint, Buffer.from([21])],
        [EPC.fan, Buffer.from([0x41])],
        [EPC.roomTemp, Buffer.from([21])],
        [EPC.outdoorTemp, Buffer.from([14])],
    ]);

    public readonly client = {
        started: true,
        get: async () => {
            this.reads++;
            if (!this.reachable) {
                throw new Error('no ECHONET Lite answer from 10.11.3.251');
            }
            return new Map(this.properties);
        },
        set: async (_address: string, properties: Property[]) => {
            if (!this.reachable) {
                throw new Error('no ECHONET Lite answer from 10.11.3.251');
            }
            this.sets.push(properties);
            return this.refuse.filter(epc => properties.some(p => p.epc === epc));
        },
    };
}

interface Rig {
    controller: MelviewMatterAccessory;
    accessory: MatterAccessory;
    unit: Unit;
    fake: FakeUnit;
    cloud: string[];
    /** For each MELView command, whether it was allowed MELView's own LAN shortcut. */
    shortcut: boolean[];
    /** How many times MELView was asked for the unit's state. */
    statusReads: number;
    /** Every state given to Home, in order. */
    updates: {uuid: string; cluster: string; attributes: Record<string, unknown>}[];
    /** When set, MELView's status requests fail. */
    melviewFails: boolean;
    /** What MELView answers a command with. */
    cloudResponse: Partial<CommandResponse>;
    pushes: number;
    infos: string[];
    warns: string[];
    /** What MELView's energy report answers. */
    energyReport: EnergyReport;
    poll(): Promise<void>;
    pollMelview(state: State): Promise<void>;
    pollEnergy(): Promise<void>;
}

const settle = () => new Promise(resolve => setTimeout(resolve, 5));

async function rig(options: {
    echonet?: boolean; reachable?: boolean; config?: Record<string, unknown>;
    /** Homebridge storage for a unit with MELView energy monitoring. */
    energyDir?: string;
} = {}): Promise<Rig> {
    const fake = new FakeUnit();
    fake.reachable = options.reachable ?? true;
    const unit = device();
    if (options.energyDir) {
        unit.capabilities!.hasenergy = 1;
    }
    const cloud: string[] = [];
    const shortcut: boolean[] = [];
    let statusReads = 0;
    const updates: Rig['updates'] = [];
    const infos: string[] = [];
    const warns: string[] = [];
    let pushes = 0;
    const log = {
        ...silentLog,
        info: (...args: unknown[]) => infos.push(args.join(' ')),
        warn: (...args: unknown[]) => warns.push(args.join(' ')),
    } as unknown as Logger;
    let nextStatus: State | undefined;
    const matter = {
        uuid: {generate: (value: string) => value},
        deviceTypes: {RoomAirConditioner: {}, TemperatureSensor: {}},
        updateAccessoryState: async (uuid: string, cluster: string, attributes: Record<string, unknown>) => {
            pushes++;
            updates.push({uuid, cluster, attributes});
        },
    };
    const send = async (commands: Command[], allowShortcut: boolean) => {
        cloud.push(commands.map(c => c.execute()).join(','));
        shortcut.push(allowShortcut);
        return {error: 'ok', lc: '', ...r.cloudResponse} as CommandResponse;
    };
    const p = {
        log,
        config: (options.config ?? {}) as PlatformConfig,
        api: {matter, user: {storagePath: () => options.energyDir}} as unknown as API,
        echonet: options.echonet === false ? undefined : fake.client,
        melviewService: {
            command: async (first: Command, ...rest: Command[]) => send([first, ...rest], true),
            commandViaCloud: async (first: Command, ...rest: Command[]) => send([first, ...rest], false),
            getStatus: async () => {
                statusReads++;
                if (r.melviewFails) {
                    throw new Error('MELView did not answer');
                }
                return nextStatus!;
            },
            energyReport: async () => r.energyReport,
        },
        registerPollingInterval: (timer: NodeJS.Timeout) => clearInterval(timer),
    } as unknown as MelviewMitsubishiHomebridgePlatform;
    const controller = new MelviewMatterAccessory(p, unit);
    const accessory = controller.buildAccessories()[0];
    const internals = controller as unknown as {pollLocal(): void; pollOnce(): void; pollEnergy(): void};
    const r: Rig = {
        controller, accessory, unit, fake, cloud, shortcut, infos, warns, updates, cloudResponse: {}, melviewFails: false,
        energyReport: {energy: []} as unknown as EnergyReport,
        get statusReads() {
            return statusReads;
        },
        get pushes() {
            return pushes;
        },
        set pushes(value: number) {
            pushes = value;
        },
        poll: async () => {
            internals.pollLocal();
            await settle();
        },
        pollMelview: async (state: State) => {
            nextStatus = state;
            internals.pollOnce();
            await settle();
        },
        pollEnergy: async () => {
            internals.pollEnergy();
            await settle();
        },
    };
    // The first read decides whether the unit answers locally.
    await r.poll();
    return r;
}

test('a unit that answers locally gets its changes over ECHONET, not MELView', async () => {
    const r = await rig();
    assert.ok(r.infos.some(i => i.includes('directly over ECHONET Lite at 10.11.3.251')), JSON.stringify(r.infos));
    await r.accessory.handlers!.thermostat!.systemModeChange!({systemMode: 4} as never);
    assert.deepEqual(r.cloud, []);
    assert.deepEqual(r.fake.sets.map(set => set.map(p => [p.epc, [...p.edt]])),
        [[[EPC.power, [0x30]], [EPC.mode, [0x43]]]]);
    assert.equal(r.unit.state!.power, 1);
    assert.equal(r.unit.state!.setmode, WorkMode.HEAT);
});

test('a half degree goes through MELView while the rest of the batch goes locally', async () => {
    const saved = {...commandTiming};
    commandTiming.settleMs = 50;
    commandTiming.maxWaitMs = 500;
    try {
        const r = await rig();
        // MELView has not heard of the local part, and answers with what it last knew.
        r.cloudResponse = {power: 0, setmode: WorkMode.COOL, settemp: '21.5'};
        // One tap in Home: on, Heat, then 21.5.
        const handlers = r.accessory.handlers!;
        const on = handlers.onOff!.on!(undefined);
        const mode = handlers.thermostat!.systemModeChange!({systemMode: 4} as never);
        const setpoint = handlers.thermostat!.occupiedHeatingSetpointChange!({occupiedHeatingSetpoint: 2150} as never);
        await Promise.all([on, mode, setpoint]);
        assert.deepEqual(r.fake.sets.map(set => set.map(p => [p.epc, [...p.edt]])),
            [[[EPC.power, [0x30]], [EPC.mode, [0x43]]]]);
        assert.deepEqual(r.cloud, ['TS21.5']);
        assert.deepEqual(r.shortcut, [false], 'MELView\'s LAN shortcut is not tried for a unit that answers locally');
        assert.equal(r.unit.state!.power, 1, 'MELView\'s answer does not undo the local change');
        assert.equal(r.unit.state!.setmode, WorkMode.HEAT);
        assert.equal(r.unit.state!.settemp, '21.5');
    } finally {
        Object.assign(commandTiming, saved);
    }
});

test('a whole degree goes locally', async () => {
    const r = await rig();
    r.unit.state!.power = 1;
    r.unit.state!.setmode = WorkMode.HEAT;
    await r.accessory.handlers!.thermostat!.occupiedHeatingSetpointChange!({occupiedHeatingSetpoint: 2300} as never);
    assert.deepEqual(r.cloud, []);
    assert.deepEqual(r.fake.sets.map(set => set.map(p => [p.epc, [...p.edt]])), [[[EPC.setpoint, [23]]]]);
});

test('a property the unit refuses locally is sent through MELView', async () => {
    const r = await rig();
    r.fake.refuse = [EPC.mode];
    await r.accessory.handlers!.thermostat!.systemModeChange!({systemMode: 4} as never);
    assert.deepEqual(r.cloud, ['MD1']);
    assert.equal(r.unit.state!.power, 1);
    assert.equal(r.unit.state!.setmode, WorkMode.HEAT);
});

test('a unit that stops answering gets the whole batch through MELView', async () => {
    const r = await rig();
    r.fake.reachable = false;
    await r.accessory.handlers!.onOff!.on!(undefined);
    assert.deepEqual(r.cloud, ['PW1']);
    assert.equal(r.unit.state!.power, 1);
});

test('after three missed reads the unit is left to MELView, and taken back when it answers', async () => {
    const saved = {...localTiming};
    localTiming.retryMs = 0;
    try {
        const r = await rig();
        r.fake.reachable = false;
        await r.poll();
        await r.poll();
        assert.equal(r.warns.length, 0, 'two misses are not an outage');
        await r.poll();
        assert.ok(r.warns.some(w => w.includes('Lost ECHONET Lite contact')), JSON.stringify(r.warns));
        await r.accessory.handlers!.onOff!.on!(undefined);
        assert.deepEqual(r.cloud, ['PW1']);
        assert.deepEqual(r.shortcut, [true], 'MELView may try its own LAN shortcut again');

        r.fake.reachable = true;
        await r.poll();
        assert.ok(r.infos.some(i => i.includes('ECHONET Lite answers again')), JSON.stringify(r.infos));
        await r.accessory.handlers!.onOff!.off!(undefined);
        assert.deepEqual(r.cloud, ['PW1'], 'the change after recovery goes locally');
    } finally {
        Object.assign(localTiming, saved);
    }
});

test('a unit that never answers is said once, then left to MELView', async () => {
    const r = await rig({reachable: false});
    assert.equal(r.infos.filter(i => i.includes('does not answer ECHONET Lite')).length, 1, JSON.stringify(r.infos));
    await r.accessory.handlers!.onOff!.on!(undefined);
    assert.deepEqual(r.cloud, ['PW1']);
    assert.deepEqual(r.shortcut, [true]);
    assert.deepEqual(r.fake.sets, []);
});

test('MELView is asked once a minute while the unit answers locally, and every poll otherwise', async () => {
    const saved = {...localTiming};
    localTiming.retryMs = 0;
    try {
        const r = await rig();
        await r.pollMelview(device().state!);
        await r.pollMelview(device().state!);
        assert.equal(r.statusReads, 1, 'a second poll inside the minute is skipped');

        localTiming.melviewPollWhileLocalMs = 0;
        await r.pollMelview(device().state!);
        assert.equal(r.statusReads, 2, 'once the minute is up, MELView is asked again');

        localTiming.melviewPollWhileLocalMs = saved.melviewPollWhileLocalMs;
        r.fake.reachable = false;
        await r.poll();
        await r.poll();
        await r.poll();
        await r.pollMelview(device().state!);
        await r.pollMelview(device().state!);
        assert.equal(r.statusReads, 4, 'without local contact, every poll asks MELView');
    } finally {
        Object.assign(localTiming, saved);
    }
});

test('without the listener, nothing is tried locally', async () => {
    const r = await rig({echonet: false});
    assert.equal(r.fake.reads, 0);
    await r.accessory.handlers!.onOff!.on!(undefined);
    assert.deepEqual(r.cloud, ['PW1']);
});

test('a change made at the wall reaches Home from the local reading', async () => {
    const r = await rig();
    r.pushes = 0;
    r.fake.properties.set(EPC.power, Buffer.from([0x30]));
    r.fake.properties.set(EPC.mode, Buffer.from([0x43]));
    await r.poll();
    assert.equal(r.unit.state!.power, 1);
    assert.equal(r.unit.state!.setmode, WorkMode.HEAT);
    assert.ok(r.pushes > 0);

    r.pushes = 0;
    await r.poll();
    assert.equal(r.pushes, 0, 'an unchanged reading is not pushed again');
});

test('a reading that has not caught up with a change does not undo it in Home', async () => {
    const r = await rig();
    await r.accessory.handlers!.onOff!.on!(undefined);
    // The unit still reads off, as it may for a moment after taking the change.
    await r.poll();
    assert.equal(r.unit.state!.power, 1);
    // Once it reads on, the hold is gone, and a later change at the wall shows.
    r.fake.properties.set(EPC.power, Buffer.from([0x30]));
    await r.poll();
    r.fake.properties.set(EPC.power, Buffer.from([0x31]));
    await r.poll();
    assert.equal(r.unit.state!.power, 0);
});

test('MELView, behind on a local change, does not undo it in Home', async () => {
    const r = await rig();
    await r.accessory.handlers!.onOff!.on!(undefined);
    const stale = {...device().state!, power: 0, roomtemp: '22', automode: 2};
    await r.pollMelview(stale);
    assert.equal(r.unit.state!.power, 1, 'the unit\'s own reading wins');
    assert.equal(r.unit.state!.roomtemp, '22', 'MELView still gives what ECHONET does not');
    assert.equal(r.unit.state!.automode, 2);
});

test('a half degree from MELView is kept, and the whole-degree reading does not replace it', async () => {
    const r = await rig();
    await r.pollMelview({...device().state!, settemp: '21.5'});
    assert.equal(r.unit.state!.settemp, '21.5');
    await r.poll();
    assert.equal(r.unit.state!.settemp, '21.5', 'ECHONET reads 21 for 21.5');
    r.fake.properties.set(EPC.setpoint, Buffer.from([24]));
    await r.poll();
    assert.equal(r.unit.state!.settemp, '24');
});

test('MELView\'s finer room temperature is kept unless the unit reads a degree away', async () => {
    const r = await rig();
    assert.equal(r.unit.state!.roomtemp, '21.5', 'ECHONET 21 agrees with 21.5');
    r.fake.properties.set(EPC.roomTemp, Buffer.from([23]));
    await r.poll();
    assert.equal(r.unit.state!.roomtemp, '23');
});

/** What Home was last given for one attribute, or undefined if never. */
function lastPushed(r: Rig, cluster: string, attribute: string): unknown {
    const update = [...r.updates].reverse().find(u => u.cluster === cluster && attribute in u.attributes);
    return update ? update.attributes[attribute] : undefined;
}

function meter(wh: number): Buffer {
    const edt = Buffer.alloc(4);
    edt.writeUInt32BE(wh);
    return edt;
}

test('live power comes from the unit\'s meter: 0 when off, measured once it steps, unknown without contact', async () => {
    const realNow = Date.now;
    let clock = 1_000_000_000;
    Date.now = () => clock;
    const saved = {...localTiming};
    localTiming.retryMs = 0;
    try {
        const r = await rig();
        assert.deepEqual(r.accessory.clusters.electricalPowerMeasurement, {activePower: null},
            'declared, so Homebridge adds the cluster');
        r.fake.properties.set(EPC.energy, meter(1_000_000));
        await r.poll();
        assert.equal(lastPushed(r, 'electricalPowerMeasurement', 'activePower'), 0, 'off');

        r.fake.properties.set(EPC.power, Buffer.from([0x30]));
        await r.poll();
        assert.equal(lastPushed(r, 'electricalPowerMeasurement', 'activePower'), null, 'just on: not known yet');
        clock += 2 * 60_000;
        r.fake.properties.set(EPC.energy, meter(1_000_100));
        await r.poll();
        clock += 6 * 60_000;
        r.fake.properties.set(EPC.energy, meter(1_000_200));
        await r.poll();
        assert.equal(lastPushed(r, 'electricalPowerMeasurement', 'activePower'), 1_000_000, '100 Wh in 6 minutes, in mW');

        r.fake.reachable = false;
        await r.poll();
        await r.poll();
        await r.poll();
        assert.equal(lastPushed(r, 'electricalPowerMeasurement', 'activePower'), null);
    } finally {
        Date.now = realNow;
        Object.assign(localTiming, saved);
    }
});

test('the energy total follows the unit\'s meter, with MELView only filling in while it cannot be read', async () => {
    const realNow = Date.now;
    let clock = 1_000_000_000;
    Date.now = () => clock;
    const saved = {...localTiming};
    localTiming.retryMs = 0;
    try {
        const dir = mkdtempSync(path.join(tmpdir(), 'mitsubishi-meter-'));
        const store = new EnergyLedgerStore(path.join(dir, 'mitsubishi-ac-au-nz'), 'unit-1');
        store.save({settledWh: 5000, hours: {}});
        const r = await rig({energyDir: dir});
        const energy = () => (lastPushed(r, 'electricalEnergyMeasurement', 'cumulativeEnergyImported') as {energy: number})?.energy;
        const report = (wh: number) => {
            const hour = new Date();
            r.energyReport = {energy: [{date: `${hour.getFullYear()}-${hour.getMonth() + 1}-${hour.getDate()} ${hour.getHours()}:00:00`,
                used: wh}]} as unknown as EnergyReport;
        };

        r.fake.properties.set(EPC.energy, meter(1_000_000));
        await r.poll();
        assert.ok(r.infos.some(i => i.includes('now follows the unit\'s own meter')), JSON.stringify(r.infos));
        assert.equal(energy(), undefined, 'the total carries on unchanged, so nothing to push');
        clock += 6 * 60_000;
        r.fake.properties.set(EPC.energy, meter(1_000_100));
        await r.poll();
        assert.equal(energy(), 5_100_000, 'mWh, minutes after the use');

        // MELView reports the same 100 Wh an hour later: already counted.
        report(100);
        await r.pollEnergy();
        assert.equal(energy(), 5_100_000);

        // The unit cannot be read locally; MELView carries the total.
        r.fake.reachable = false;
        await r.poll();
        await r.poll();
        await r.poll();
        clock += 2 * 60_000;
        report(400);
        await r.pollEnergy();
        assert.equal(energy(), 5_400_000);

        // Back: the meter's step covers the outage, which Home already has 300 Wh of.
        r.fake.reachable = true;
        clock += 30 * 60_000;
        r.fake.properties.set(EPC.energy, meter(1_000_600));
        await r.poll();
        assert.equal(energy(), 5_600_000);
        assert.equal(JSON.parse(readFileSync(path.join(dir, 'mitsubishi-ac-au-nz', 'energy-unit-1.json'), 'utf8')).meter.totalWh,
            5600, 'kept across restarts');
    } finally {
        Date.now = realNow;
        Object.assign(localTiming, saved);
    }
});

test('a unit without local control, or with energy off, gets no live power', async () => {
    assert.ok(!('electricalPowerMeasurement' in (await rig({echonet: false})).accessory.clusters));
    assert.ok(!('electricalPowerMeasurement' in (await rig({config: {energy: false}})).accessory.clusters));
});

test('MELView saying the unit is not communicating shows it as not responding, and back', async () => {
    const r = await rig({reachable: false});
    await r.pollMelview({...device().state!, fault: 'COMM'});
    assert.equal(lastPushed(r, 'bridgedDeviceBasicInformation', 'reachable'), false);
    assert.ok(r.warns.some(w => w.includes('cannot be reached')), JSON.stringify(r.warns));
    await r.pollMelview({...device().state!, fault: ''});
    assert.equal(lastPushed(r, 'bridgedDeviceBasicInformation', 'reachable'), true);
    assert.ok(r.infos.some(i => i.includes('can be reached again')), JSON.stringify(r.infos));
});

test('a unit that answers locally stays reachable while MELView has lost it', async () => {
    const saved = {...localTiming};
    localTiming.retryMs = 0;
    try {
        const r = await rig();
        await r.pollMelview({...device().state!, fault: 'COMM'});
        assert.equal(lastPushed(r, 'bridgedDeviceBasicInformation', 'reachable'), true);
        // Then it stops answering locally too.
        r.fake.reachable = false;
        await r.poll();
        await r.poll();
        await r.poll();
        assert.equal(lastPushed(r, 'bridgedDeviceBasicInformation', 'reachable'), false);
    } finally {
        Object.assign(localTiming, saved);
    }
});

test('MELView must fail three polls in a row before a unit it alone reaches is not responding', async () => {
    const r = await rig({reachable: false});
    await r.pollMelview(device().state!);
    assert.equal(lastPushed(r, 'bridgedDeviceBasicInformation', 'reachable'), true);
    r.melviewFails = true;
    await r.pollMelview(device().state!);
    await r.pollMelview(device().state!);
    assert.equal(lastPushed(r, 'bridgedDeviceBasicInformation', 'reachable'), true, 'two misses are not an outage');
    await r.pollMelview(device().state!);
    assert.equal(lastPushed(r, 'bridgedDeviceBasicInformation', 'reachable'), false);
    r.melviewFails = false;
    await r.pollMelview(device().state!);
    assert.equal(lastPushed(r, 'bridgedDeviceBasicInformation', 'reachable'), true);
});

test('the log says what Home asked for with each change, including writes taken as the plugin\'s own', async () => {
    const r = await rig();
    const handlers = r.accessory.handlers!;
    await Promise.all([
        handlers.onOff!.on!(undefined),
        handlers.fanControl!.fanModeChange!({fanMode: 3} as never),
        handlers.fanControl!.percentSettingChange!({percentSetting: 100} as never),
    ]);
    const asked = r.infos.find(i => i.startsWith('Home asked'));
    assert.ok(asked, JSON.stringify(r.infos));
    assert.match(asked!, /^Home asked Lounge for on, fan High \(\+\d+ ms\), fan 100% \(\+\d+ ms\)\.$/);
    assert.ok(r.infos.some(i => i.startsWith('Applied PW1,FS6')), JSON.stringify(r.infos));
});

test('a 100% fan Home adds to a turn-on keeps the fan as it was', async () => {
    const r = await rig();
    const handlers = r.accessory.handlers!;
    await r.controller.pushState();
    const fanBefore = lastPushed(r, 'fanControl', 'percentSetting');
    // As captured live: on, then 100% 26 ms later, from off with the fan on auto.
    await Promise.all([handlers.onOff!.on!(undefined), handlers.fanControl!.percentSettingChange!({percentSetting: 100} as never)]);
    assert.deepEqual(r.fake.sets.map(set => set.map(p => p.epc)), [[EPC.power]], 'only power, no fan speed');
    assert.equal(r.unit.state!.setfan, 0, 'still auto fan');
    assert.ok(r.infos.some(i => i.startsWith('Home added a 100% fan to turning Lounge on')), JSON.stringify(r.infos));
    assert.equal(lastPushed(r, 'fanControl', 'percentSetting'), fanBefore, 'Home is shown the fan as it was');
    assert.notEqual(fanBefore, 100);
});

test('a 100% fan is still sent while the unit runs, or with a fan mode, or as another speed', async () => {
    const on = await rig();
    on.fake.properties.set(EPC.power, Buffer.from([0x30]));
    await on.poll();
    await on.accessory.handlers!.fanControl!.percentSettingChange!({percentSetting: 100} as never);
    assert.deepEqual(on.fake.sets.at(-1)!.map(p => [p.epc, [...p.edt]]), [[EPC.fan, [0x36]]], 'running: full speed asked for');

    const named = await rig();
    await Promise.all([named.accessory.handlers!.onOff!.on!(undefined),
        named.accessory.handlers!.fanControl!.fanModeChange!({fanMode: 3} as never),
        named.accessory.handlers!.fanControl!.percentSettingChange!({percentSetting: 100} as never)]);
    assert.ok(named.fake.sets.at(-1)!.some(p => p.epc === EPC.fan), 'High with it is a request');

    const other = await rig();
    await Promise.all([other.accessory.handlers!.onOff!.on!(undefined),
        other.accessory.handlers!.fanControl!.percentSettingChange!({percentSetting: 60} as never)]);
    assert.ok(other.fake.sets.at(-1)!.some(p => p.epc === EPC.fan), '60% is a request');
});

test('with ignoreTurnOnFullFan off, the 100% fan Home adds to a turn-on is sent', async () => {
    const r = await rig({config: {ignoreTurnOnFullFan: false}});
    const handlers = r.accessory.handlers!;
    await Promise.all([handlers.onOff!.on!(undefined), handlers.fanControl!.percentSettingChange!({percentSetting: 100} as never)]);
    assert.deepEqual(r.fake.sets.at(-1)!.map(p => [p.epc, [...p.edt]]), [[EPC.power, [0x30]], [EPC.fan, [0x36]]]);
    assert.ok(!r.infos.some(i => i.startsWith('Home added')), JSON.stringify(r.infos));
});

test('with halfDegrees off, a half degree is rounded to a whole one and goes locally', async () => {
    const r = await rig({config: {halfDegrees: false}});
    r.unit.state!.power = 1;
    r.unit.state!.setmode = WorkMode.HEAT;
    await r.accessory.handlers!.thermostat!.occupiedHeatingSetpointChange!({occupiedHeatingSetpoint: 2150} as never);
    assert.deepEqual(r.cloud, []);
    assert.deepEqual(r.fake.sets.map(set => set.map(p => [p.epc, [...p.edt]])), [[[EPC.setpoint, [22]]]]);
    assert.equal(r.unit.state!.settemp, '22');
    assert.ok(r.infos.some(i => i.includes('whole-degree setpoints (halfDegrees off in config)')), JSON.stringify(r.infos));
});

test('the log says why a half degree goes through MELView while the unit answers locally', async () => {
    const r = await rig();
    r.unit.state!.power = 1;
    r.unit.state!.setmode = WorkMode.HEAT;
    await r.accessory.handlers!.thermostat!.occupiedHeatingSetpointChange!({occupiedHeatingSetpoint: 2150} as never);
    assert.deepEqual(r.cloud, ['TS21.5']);
    assert.ok(r.infos.some(i => i.startsWith('ECHONET Lite takes whole degrees only, so 21.5° for Lounge goes through MELView')),
        JSON.stringify(r.infos));
    assert.ok(r.infos.some(i => i.includes('half-degree setpoints.')), 'the startup line says so');
});

test('the startup line names the unit as Home does, with its unit ID and MELView room once', async () => {
    const r = await rig();
    assert.ok(r.infos.includes('Lounge (unit unit-1): local control over ECHONET Lite to mac578 at 10.11.3.251; ' +
        'no energy monitoring; half-degree setpoints.'), JSON.stringify(r.infos));
});

test('the 100% fan Home adds to every turn-on is explained once, not each time', async () => {
    const r = await rig();
    const handlers = r.accessory.handlers!;
    const turnOn = () => Promise.all([handlers.onOff!.on!(undefined),
        handlers.fanControl!.percentSettingChange!({percentSetting: 100} as never)]);
    await turnOn();
    await handlers.onOff!.off!(undefined);
    await turnOn();
    assert.deepEqual(r.fake.sets.map(set => set.map(p => [p.epc, [...p.edt]])),
        [[[EPC.power, [0x30]]], [[EPC.power, [0x31]]], [[EPC.power, [0x30]]]], 'both turn-ons left the fan out');
    assert.equal(r.infos.filter(i => i.startsWith('Home added')).length, 1, JSON.stringify(r.infos));
});

test('MELView failing while the unit answers locally is a warning, not an error', async () => {
    const r = await rig();
    r.melviewFails = true;
    await r.pollMelview(device().state!);
    assert.ok(r.warns.some(i => i.startsWith('Unable to refresh Lounge from MELView: MELView did not answer - control')),
        JSON.stringify(r.warns));
});
