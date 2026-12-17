import dgram from 'node:dgram';

/**
 * ECHONET Lite, the open local protocol that Mitsubishi's MAC-568 and MAC-578
 * Wi-Fi adaptors speak once EchonetLite is switched on for the unit in the
 * Wi-Fi Control app (Edit unit). It needs no cloud and no key: one UDP packet
 * asks, one answers.
 *
 * The adaptor answers a unicast request from its own source port (49153 on a
 * MAC-578) to port 3610 of the requester, whatever port the request came
 * from, so the client must listen on 3610.
 */
export const ECHONET_PORT = 3610;

/** Service codes (ESV) used here. */
export const ESV = {
    SetC: 0x61,
    Get: 0x62,
    SetRes: 0x71,
    GetRes: 0x72,
    SetCSNA: 0x51,
    GetSNA: 0x52,
} as const;

/** Object codes: this controller, and the adaptor's home air conditioner. */
export const CONTROLLER_EOJ: readonly number[] = [0x05, 0xff, 0x01];
export const AIRCON_EOJ: readonly number[] = [0x01, 0x30, 0x01];

/** Property codes (EPC) of the home air conditioner class (0x0130). */
export const EPC = {
    power: 0x80,
    /** Measured cumulative energy, in 0.001 kWh (a Wh). */
    energy: 0x85,
    fault: 0x88,
    fan: 0xa0,
    mode: 0xb0,
    setpoint: 0xb3,
    roomTemp: 0xbb,
    outdoorTemp: 0xbe,
} as const;

export interface Property {
    epc: number;
    /** The value; empty when asking for it, or when the unit could not give or take it. */
    edt: Buffer;
}

export interface Frame {
    tid: number;
    seoj: readonly number[];
    deoj: readonly number[];
    esv: number;
    properties: Property[];
}

export function encodeFrame(frame: Frame): Buffer {
    const bytes = [0x10, 0x81, (frame.tid >> 8) & 0xff, frame.tid & 0xff,
        ...frame.seoj, ...frame.deoj, frame.esv, frame.properties.length];
    for (const property of frame.properties) {
        bytes.push(property.epc, property.edt.length, ...property.edt);
    }
    return Buffer.from(bytes);
}

/** A frame, or undefined for anything that is not a whole ECHONET Lite frame. */
export function decodeFrame(buffer: Buffer): Frame | undefined {
    if (buffer.length < 12 || buffer[0] !== 0x10 || buffer[1] !== 0x81) {
        return undefined;
    }
    const count = buffer[11];
    const properties: Property[] = [];
    let offset = 12;
    for (let i = 0; i < count; i++) {
        if (offset + 2 > buffer.length) {
            return undefined;
        }
        const epc = buffer[offset];
        const length = buffer[offset + 1];
        if (offset + 2 + length > buffer.length) {
            return undefined;
        }
        properties.push({epc, edt: buffer.subarray(offset + 2, offset + 2 + length)});
        offset += 2 + length;
    }
    return {
        tid: buffer.readUInt16BE(2),
        seoj: [...buffer.subarray(4, 7)],
        deoj: [...buffer.subarray(7, 10)],
        esv: buffer[10],
        properties,
    };
}

/** The part of a UDP socket the client uses, so tests can stand in for the network. */
export interface EchonetSocket {
    bind(port: number, callback: () => void): void;
    send(message: Buffer, port: number, address: string): void;
    on(event: 'message', listener: (message: Buffer, remote: {address: string}) => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
    close(): void;
}

interface PendingRequest {
    deoj: readonly number[];
    resolve: (frame: Frame) => void;
    timer: NodeJS.Timeout;
}

export class EchonetTimeoutError extends Error {}

/**
 * Sends ECHONET Lite requests and matches answers to them by transaction ID.
 * One client serves every unit: they all answer on the same port.
 */
export class EchonetClient {
    private socket?: EchonetSocket;
    private nextTid = 1;
    private readonly pending = new Map<number, PendingRequest>();

    constructor(
        private readonly timeoutMs = 1500,
        private readonly createSocket: () => EchonetSocket = () => dgram.createSocket('udp4'),
    ) {
    }

    /** Listen on the ECHONET Lite port. Rejects when it is taken or not allowed. */
    public start(): Promise<void> {
        return new Promise((resolve, reject) => {
            const socket = this.createSocket();
            let bound = false;
            socket.on('error', error => {
                if (!bound) {
                    socket.close();
                    reject(error);
                }
            });
            socket.on('message', message => this.receive(message));
            socket.bind(ECHONET_PORT, () => {
                bound = true;
                this.socket = socket;
                resolve();
            });
        });
    }

    public get started(): boolean {
        return this.socket !== undefined;
    }

    /** Ask for properties. Unavailable ones come back with an empty value. */
    public async get(address: string, epcs: number[], deoj: readonly number[] = AIRCON_EOJ): Promise<Map<number, Buffer>> {
        const answer = await this.request(address, deoj, ESV.Get, epcs.map(epc => ({epc, edt: Buffer.alloc(0)})));
        if (answer.esv !== ESV.GetRes && answer.esv !== ESV.GetSNA) {
            throw new Error(`unexpected ECHONET answer 0x${answer.esv.toString(16)} to a read`);
        }
        return new Map(answer.properties.map(property => [property.epc, property.edt]));
    }

    /**
     * Set properties and wait for the unit's answer.
     * @returns the codes of the properties the unit refused; empty when it took them all.
     */
    public async set(address: string, properties: Property[], deoj: readonly number[] = AIRCON_EOJ): Promise<number[]> {
        const answer = await this.request(address, deoj, ESV.SetC, properties);
        if (answer.esv === ESV.SetRes) {
            return [];
        }
        if (answer.esv !== ESV.SetCSNA) {
            throw new Error(`unexpected ECHONET answer 0x${answer.esv.toString(16)} to a change`);
        }
        // A refused property comes back with its value; a taken one comes back empty.
        return answer.properties.filter(property => property.edt.length > 0).map(property => property.epc);
    }

    public close(): void {
        for (const request of this.pending.values()) {
            clearTimeout(request.timer);
        }
        this.pending.clear();
        this.socket?.close();
        this.socket = undefined;
    }

    /** One attempt, then one retry: UDP may drop a packet, and asking again is harmless. */
    private async request(address: string, deoj: readonly number[], esv: number, properties: Property[]): Promise<Frame> {
        try {
            return await this.attempt(address, deoj, esv, properties);
        } catch (e) {
            if (!(e instanceof EchonetTimeoutError)) {
                throw e;
            }
            return this.attempt(address, deoj, esv, properties);
        }
    }

    private attempt(address: string, deoj: readonly number[], esv: number, properties: Property[]): Promise<Frame> {
        const socket = this.socket;
        if (!socket) {
            return Promise.reject(new Error('the ECHONET Lite client is not listening'));
        }
        const tid = this.takeTid();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(tid);
                reject(new EchonetTimeoutError(`no ECHONET Lite answer from ${address}`));
            }, this.timeoutMs);
            this.pending.set(tid, {deoj, resolve, timer});
            try {
                socket.send(encodeFrame({tid, seoj: CONTROLLER_EOJ, deoj, esv, properties}), ECHONET_PORT, address);
            } catch (e) {
                clearTimeout(timer);
                this.pending.delete(tid);
                reject(e);
            }
        });
    }

    private takeTid(): number {
        const tid = this.nextTid;
        this.nextTid = this.nextTid >= 0xffff ? 1 : this.nextTid + 1;
        return tid;
    }

    private receive(message: Buffer): void {
        const frame = decodeFrame(message);
        if (!frame) {
            return;
        }
        const request = this.pending.get(frame.tid);
        // The answer must come from the object asked; anything else (another
        // controller's traffic, a unit's announcement) is not ours.
        if (!request || frame.seoj.some((byte, i) => byte !== request.deoj[i])) {
            return;
        }
        clearTimeout(request.timer);
        this.pending.delete(frame.tid);
        request.resolve(frame);
    }
}
