import {WorkMode} from './data';
import {EPC, Property} from './echonet';
import {Command} from './melviewCommand';

/** MELView work mode <-> ECHONET operation mode (EPC 0xB0). */
const MODE_TO_ECHONET: Record<number, number> = {
    [WorkMode.AUTO]: 0x41,
    [WorkMode.COOL]: 0x42,
    [WorkMode.HEAT]: 0x43,
    [WorkMode.DRY]: 0x44,
    [WorkMode.FAN]: 0x45,
};

/**
 * MELView fan code <-> ECHONET air flow rate (EPC 0xA0): 0x41 is auto, 0x31 to
 * 0x38 are the levels from lowest to highest. A mac578 keeps only the five its
 * indoor unit has, 0x31, 0x32, 0x33, 0x35 and 0x36 (it stores 0x34 as 0x35 and
 * 0x37 or 0x38 as 0x36), which are MELView's codes 1, 2, 3, 5 and 6 plus 0x30.
 */
const FAN_TO_ECHONET: Record<number, number> = {
    0: 0x41,
    1: 0x31,
    2: 0x32,
    3: 0x33,
    5: 0x35,
    6: 0x36,
};

function invert(table: Record<number, number>): Map<number, number> {
    return new Map(Object.entries(table).map(([melview, echonet]) => [echonet, Number(melview)]));
}

const ECHONET_TO_MODE = invert(MODE_TO_ECHONET);
const ECHONET_TO_FAN = invert(FAN_TO_ECHONET);

/** What the unit reports over ECHONET, in MELView's terms. A field it did not give is left out. */
export interface LocalReading {
    power?: number;
    setmode?: number;
    setfan?: number;
    settemp?: number;
    roomtemp?: number;
    outdoortemp?: number;
    /** True when the unit reports a fault. */
    fault?: boolean;
    /** The unit's own energy meter, in Wh. A mac578 counts it in 100 Wh steps. */
    energyWh?: number;
}

/** Properties read on every local poll. */
export const READ_EPCS = [EPC.power, EPC.mode, EPC.setpoint, EPC.fan, EPC.roomTemp, EPC.outdoorTemp, EPC.fault,
    EPC.energy];

/** The largest reading the meter gives, 999,999.999 kWh, before it starts again from 0. */
const ENERGY_MAX_WH = 999_999_999;

/**
 * A measured temperature: a signed byte in whole °C, where 0x7E means it could
 * not be measured and 0x7F and 0x80 mean it is out of range.
 */
function measuredTemperature(edt: Buffer | undefined): number | undefined {
    if (!edt || edt.length !== 1 || edt[0] === 0x7e || edt[0] === 0x7f || edt[0] === 0x80) {
        return undefined;
    }
    return edt.readInt8(0);
}

function byte(edt: Buffer | undefined): number | undefined {
    return edt && edt.length === 1 ? edt[0] : undefined;
}

export function readingFromProperties(properties: Map<number, Buffer>): LocalReading {
    const reading: LocalReading = {};
    const power = byte(properties.get(EPC.power));
    if (power === 0x30 || power === 0x31) {
        reading.power = power === 0x30 ? 1 : 0;
    }
    const mode = ECHONET_TO_MODE.get(byte(properties.get(EPC.mode)) ?? -1);
    if (mode !== undefined) {
        reading.setmode = mode;
    }
    const fan = ECHONET_TO_FAN.get(byte(properties.get(EPC.fan)) ?? -1);
    if (fan !== undefined) {
        reading.setfan = fan;
    }
    // 0xFD means the unit has no setpoint to give.
    const setpoint = byte(properties.get(EPC.setpoint));
    if (setpoint !== undefined && setpoint <= 50) {
        reading.settemp = setpoint;
    }
    const room = measuredTemperature(properties.get(EPC.roomTemp));
    if (room !== undefined) {
        reading.roomtemp = room;
    }
    const outdoor = measuredTemperature(properties.get(EPC.outdoorTemp));
    if (outdoor !== undefined) {
        reading.outdoortemp = outdoor;
    }
    const fault = byte(properties.get(EPC.fault));
    if (fault === 0x41 || fault === 0x42) {
        reading.fault = fault === 0x41;
    }
    const energy = properties.get(EPC.energy);
    if (energy?.length === 4 && energy.readUInt32BE(0) <= ENERGY_MAX_WH) {
        reading.energyWh = energy.readUInt32BE(0);
    }
    return reading;
}

/** A MELView command's kind and value: 'TS21.5' is ['TS', 21.5]. */
export function parseCommand(command: Command): [string, number] | undefined {
    const match = /^([A-Z]+)(-?\d+(?:\.\d+)?)$/.exec(command.execute());
    return match ? [match[1], Number(match[2])] : undefined;
}

/**
 * The ECHONET property for a MELView command, or undefined when ECHONET cannot
 * express it. Setpoints are whole degrees in ECHONET, so a half-degree one has
 * to go through MELView.
 */
export function toEchonetProperty(command: Command): Property | undefined {
    const parsed = parseCommand(command);
    if (!parsed) {
        return undefined;
    }
    const [kind, value] = parsed;
    let edt: number | undefined;
    switch (kind) {
        case 'PW':
            edt = value === 1 ? 0x30 : value === 0 ? 0x31 : undefined;
            return edt === undefined ? undefined : {epc: EPC.power, edt: Buffer.from([edt])};
        case 'MD':
            edt = MODE_TO_ECHONET[value];
            return edt === undefined ? undefined : {epc: EPC.mode, edt: Buffer.from([edt])};
        case 'FS':
            edt = FAN_TO_ECHONET[value];
            return edt === undefined ? undefined : {epc: EPC.fan, edt: Buffer.from([edt])};
        case 'TS':
            return Number.isInteger(value) && value >= 0 && value <= 50 ?
                {epc: EPC.setpoint, edt: Buffer.from([value])} : undefined;
        default:
            return undefined;
    }
}

/** The State field a MELView command kind changes. */
export function stateFieldFor(kind: string): 'power' | 'setmode' | 'setfan' | 'settemp' | undefined {
    return ({PW: 'power', MD: 'setmode', FS: 'setfan', TS: 'settemp'} as const)[kind as 'PW'];
}
