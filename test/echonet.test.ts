import {test} from 'node:test';
import assert from 'node:assert/strict';

import {
    AIRCON_EOJ,
    decodeFrame,
    EchonetClient,
    EchonetSocket,
    encodeFrame,
    EPC,
    ESV,
} from '../src/echonet';
import {parseCommand, readingFromProperties, toEchonetProperty} from '../src/echonetMapping';
import {PowerEstimator} from '../src/power';
import {Command} from '../src/melviewCommand';

/** A MAC-578's answer to a read of power, mode, setpoint, room temperature and fan, as captured live. */
const LIVE_REPLY = Buffer.from('1081000201300105ff017205800130b00142b30113bb0117a00141', 'hex');

function command(text: string): Command {
    return {execute: () => text} as unknown as Command;
}

/** A socket that records what is sent and lets a test answer it. */
class FakeSocket implements EchonetSocket {
    public sent: {message: Buffer; port: number; address: string}[] = [];
    private messageListener?: (message: Buffer, remote: {address: string}) => void;
    private errorListener?: (error: Error) => void;

    constructor(private readonly bindError?: Error) {
    }

    bind(_port: number, callback: () => void): void {
        if (this.bindError) {
            setImmediate(() => this.errorListener?.(this.bindError!));
        } else {
            setImmediate(callback);
        }
    }

    send(message: Buffer, port: number, address: string): void {
        this.sent.push({message, port, address});
    }

    on(event: 'message' | 'error', listener: never): this {
        if (event === 'message') {
            this.messageListener = listener;
        } else {
            this.errorListener = listener;
        }
        return this;
    }

    close(): void {
    }

    deliver(message: Buffer): void {
        this.messageListener?.(message, {address: '10.11.3.251'});
    }
}

/** Answer the last request with the given service and properties, from the air conditioner. */
function answer(socket: FakeSocket, esv: number, properties: {epc: number; edt: number[]}[]): void {
    const request = decodeFrame(socket.sent[socket.sent.length - 1].message)!;
    socket.deliver(encodeFrame({
        tid: request.tid,
        seoj: AIRCON_EOJ,
        deoj: request.seoj,
        esv,
        properties: properties.map(p => ({epc: p.epc, edt: Buffer.from(p.edt)})),
    }));
}

test('a captured MAC-578 answer decodes, and frames round-trip', () => {
    const frame = decodeFrame(LIVE_REPLY)!;
    assert.equal(frame.tid, 2);
    assert.equal(frame.esv, ESV.GetRes);
    assert.deepEqual(frame.seoj, [0x01, 0x30, 0x01]);
    assert.deepEqual(frame.properties.map(p => p.epc), [0x80, 0xb0, 0xb3, 0xbb, 0xa0]);
    assert.deepEqual(encodeFrame(frame), LIVE_REPLY);
});

test('a truncated or foreign packet is not taken for a frame', () => {
    assert.equal(decodeFrame(LIVE_REPLY.subarray(0, LIVE_REPLY.length - 1)), undefined);
    assert.equal(decodeFrame(Buffer.from('hello world, this is not echonet')), undefined);
});

test('the captured answer reads as the unit was: on, cooling at 19, room 23, auto fan', () => {
    const frame = decodeFrame(LIVE_REPLY)!;
    const reading = readingFromProperties(new Map(frame.properties.map(p => [p.epc, p.edt])));
    assert.deepEqual(reading, {power: 1, setmode: 3, settemp: 19, roomtemp: 23, setfan: 0});
});

test('temperatures are signed, and the unmeasurable codes are left out', () => {
    const read = (edt: number[]) => readingFromProperties(new Map([[EPC.outdoorTemp, Buffer.from(edt)]]));
    assert.equal(read([0xfb]).outdoortemp, -5);
    assert.equal(read([0x7e]).outdoortemp, undefined);
    assert.equal(read([0x7f]).outdoortemp, undefined);
    assert.equal(read([0x80]).outdoortemp, undefined);
    assert.equal(readingFromProperties(new Map([[EPC.setpoint, Buffer.from([0xfd])]])).settemp, undefined);
});

test('commands become ECHONET properties, except a half degree', () => {
    assert.deepEqual(toEchonetProperty(command('PW1')), {epc: EPC.power, edt: Buffer.from([0x30])});
    assert.deepEqual(toEchonetProperty(command('PW0')), {epc: EPC.power, edt: Buffer.from([0x31])});
    assert.deepEqual(toEchonetProperty(command('MD1')), {epc: EPC.mode, edt: Buffer.from([0x43])});
    assert.deepEqual(toEchonetProperty(command('MD8')), {epc: EPC.mode, edt: Buffer.from([0x41])});
    assert.deepEqual(toEchonetProperty(command('FS0')), {epc: EPC.fan, edt: Buffer.from([0x41])});
    assert.deepEqual(toEchonetProperty(command('TS22')), {epc: EPC.setpoint, edt: Buffer.from([22])});
    assert.equal(toEchonetProperty(command('TS21.5')), undefined);
    assert.equal(toEchonetProperty(command('AV3')), undefined);
    assert.deepEqual(parseCommand(command('TS21.5')), ['TS', 21.5]);
});

test('a read is answered by transaction, and strangers are ignored', async () => {
    const socket = new FakeSocket();
    const client = new EchonetClient(200, () => socket);
    await client.start();
    const read = client.get('10.11.3.251', [EPC.power]);
    const request = decodeFrame(socket.sent[0].message)!;
    assert.equal(socket.sent[0].port, 3610);
    assert.equal(request.esv, ESV.Get);
    // Another transaction, then the node profile rather than the air conditioner: not ours.
    socket.deliver(encodeFrame({tid: request.tid + 1, seoj: AIRCON_EOJ, deoj: request.seoj, esv: ESV.GetRes,
        properties: [{epc: EPC.power, edt: Buffer.from([0x31])}]}));
    socket.deliver(encodeFrame({tid: request.tid, seoj: [0x0e, 0xf0, 0x01], deoj: request.seoj, esv: ESV.GetRes,
        properties: [{epc: EPC.power, edt: Buffer.from([0x31])}]}));
    answer(socket, ESV.GetRes, [{epc: EPC.power, edt: [0x30]}]);
    assert.deepEqual((await read).get(EPC.power), Buffer.from([0x30]));
    client.close();
});

test('an unanswered request is sent once more, then fails', async () => {
    const socket = new FakeSocket();
    const client = new EchonetClient(20, () => socket);
    await client.start();
    await assert.rejects(client.get('10.11.3.251', [EPC.power]), /no ECHONET Lite answer/);
    assert.equal(socket.sent.length, 2);
    client.close();
});

test('a change reports which properties the unit refused', async () => {
    const socket = new FakeSocket();
    const client = new EchonetClient(200, () => socket);
    await client.start();
    const accepted = client.set('10.11.3.251', [{epc: EPC.power, edt: Buffer.from([0x30])}]);
    answer(socket, ESV.SetRes, [{epc: EPC.power, edt: []}]);
    assert.deepEqual(await accepted, []);

    const partly = client.set('10.11.3.251', [
        {epc: EPC.power, edt: Buffer.from([0x30])},
        {epc: EPC.setpoint, edt: Buffer.from([40])},
    ]);
    answer(socket, ESV.SetCSNA, [{epc: EPC.power, edt: []}, {epc: EPC.setpoint, edt: [40]}]);
    assert.deepEqual(await partly, [EPC.setpoint]);
    client.close();
});

test('a port that cannot be opened is reported, not thrown later', async () => {
    const busy = Object.assign(new Error('bind EADDRINUSE'), {code: 'EADDRINUSE'});
    const client = new EchonetClient(200, () => new FakeSocket(busy));
    await assert.rejects(client.start(), /EADDRINUSE/);
    assert.equal(client.started, false);
    await assert.rejects(client.get('10.11.3.251', [EPC.power]), /not listening/);
});

test('the energy meter is read in Wh, from a reply captured from a mac578', () => {
    // Off, Cool, 19, room 23, fan auto, outdoor unavailable, no fault, 1101.2 kWh.
    const frame = decodeFrame(Buffer.from('1081000701300105ff01520a800131b00142b30113bb0117a00141be017e' +
        '88014285040010cd90a30143a40141', 'hex'))!;
    const reading = readingFromProperties(new Map(frame.properties.map(p => [p.epc, p.edt])));
    assert.equal(reading.energyWh, 1_101_200);
    assert.equal(reading.outdoortemp, undefined, '0x7E: not measured while off');
    assert.equal(reading.power, 0);
    assert.equal(readingFromProperties(new Map([[EPC.energy, Buffer.from([0xff, 0xff, 0xff, 0xfe])]])).energyWh,
        undefined, 'above the meter\'s range');
});

test('power is the energy of one meter step over the time it took', () => {
    const minute = 60_000;
    const power = new PowerEstimator();
    assert.equal(power.update(1_000_000, true, 0), null, 'one reading says nothing');
    assert.equal(power.update(1_000_100, true, 2 * minute), null, 'the first step only marks a start');
    assert.equal(power.update(1_000_100, true, 5 * minute), null);
    // 100 Wh in 6 minutes is 1 kW.
    assert.equal(power.update(1_000_200, true, 8 * minute), 1000);
    assert.equal(power.update(1_000_200, true, 12 * minute), 1000, 'a step not yet due changes nothing');
    // 10 minutes without a step: at most 100 Wh in 10 minutes, 600 W.
    assert.equal(power.update(1_000_200, true, 18 * minute), 600);
    assert.equal(power.update(1_000_300, true, 20 * minute), 500, '100 Wh over the 12 minutes since the last step');
});

test('power is 0 while off, and is timed afresh once the unit runs again', () => {
    const minute = 60_000;
    const power = new PowerEstimator();
    power.update(1_000_000, true, 0);
    power.update(1_000_100, true, 6 * minute);
    assert.equal(power.update(1_000_200, true, 12 * minute), 1000);
    assert.equal(power.update(1_000_200, false, 13 * minute), 0);
    // A step while off, then the first after starting, hold energy from before.
    assert.equal(power.update(1_000_300, false, 20 * minute), 0);
    assert.equal(power.update(1_000_300, true, 60 * minute), null);
    assert.equal(power.update(1_000_400, true, 61 * minute), null);
    assert.equal(power.update(1_000_500, true, 64 * minute), 2000);
});

test('a meter that starts again from 0 is not read as a huge draw', () => {
    const power = new PowerEstimator();
    power.update(5_000, true, 0);
    power.update(5_100, true, 60_000);
    power.update(5_200, true, 120_000);
    assert.equal(power.update(0, true, 125_000), null);
    assert.equal(power.update(100, true, 185_000), null);
});
