import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';

import {EnergyReport} from './data';

/** One hour of MELView-reported usage, keyed `YYYY-MM-DD HH` in the unit's local time. */
export interface HourlyUsage {
    hour: string;
    wh: number;
}

/**
 * A running energy total built from MELView's hourly buckets.
 *
 * MELView only reports per-hour usage, while Matter's cumulativeEnergyImported
 * must only ever grow. Recent hours stay in `hours` so late revisions to a
 * bucket are picked up; hours older than the retention window are folded into
 * `settledWh` and never revisited.
 */
export interface EnergyLedger {
    settledWh: number;
    hours: Record<string, number>;
    /** Set once the unit's own meter carries the total; see applyMeterReading. */
    meter?: MeterTrack;
}

/**
 * The total Home is given once the unit's own energy meter is read (ECHONET
 * Lite EPC 0x85, a lifetime count). It follows the meter, which is minutes
 * behind the unit rather than MELView's hour, and MELView only carries it
 * while the meter cannot be read.
 */
export interface MeterTrack {
    /** What Home has been given, in Wh. It only ever grows. */
    totalWh: number;
    /** The meter reading totalWh accounts for. */
    meterWh: number;
    /** When that reading changed, in ms since the epoch. */
    meterAt: number;
    /** The ledger's own (MELView) total that totalWh accounts for. */
    cloudWh: number;
    /**
     * Wh MELView added while the meter could not be read. The meter's next
     * step covers that time too, so this much of it is not added again.
     */
    owedWh: number;
}

/** More than any unit could draw, to tell a bad meter reading from real use. */
export const METER_MAX_W = 10_000;
/** Allowance on top, so a step just after a reading is never doubted. */
const METER_SLACK_WH = 500;

/** Hours kept revisable - comfortably wider than the 48-row window we request. */
export const LEDGER_RETAIN_HOURS = 72;

const pad2 = (n: number) => String(n).padStart(2, '0');

export function emptyLedger(): EnergyLedger {
    return {settledWh: 0, hours: {}};
}

/** Ledger key for the hour containing `date` (local time). */
export function hourKey(date: Date): string {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}`;
}

/** energyreport.aspx `startdate`, formatted the way the Wi-Fi Control app sends it (`yyyy-MM-d`). */
export function energyStartDate(date: Date): string {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${date.getDate()}`;
}

/**
 * The `startdate` to poll with. MELView returns `rows` hourly buckets counting
 * forward from the start of that day, so starting yesterday with 48 rows covers
 * yesterday and today - late readings for yesterday's last hours still land
 * after midnight.
 */
export function energyPollStartDate(now: Date): string {
    return energyStartDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
}

/**
 * Pull hourly usage out of an energyreport.aspx response. Entries carry a
 * `date` like `2026-09-14 13:00:00` and `used` in Wh; anything malformed is
 * skipped rather than trusted.
 */
export function parseHourlyUsage(report: EnergyReport | undefined): HourlyUsage[] {
    const usage: HourlyUsage[] = [];
    for (const entry of report?.energy ?? []) {
        const match = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2})/.exec(String(entry?.date ?? ''));
        const wh = Number(entry?.used);
        if (!match || !Number.isFinite(wh) || wh < 0) {
            continue;
        }
        const [, year, month, day, hour] = match;
        usage.push({hour: `${year}-${pad2(Number(month))}-${pad2(Number(day))} ${pad2(Number(hour))}`, wh});
    }
    return usage;
}

/**
 * Merge a fresh batch of hourly usage into the ledger and settle hours that
 * have aged out of the retention window. A bucket only ever grows: MELView
 * counts usage within an hour upwards, so a smaller value is a partial reply,
 * not a correction.
 */
export function applyHourlyUsage(
    ledger: EnergyLedger,
    usage: HourlyUsage[],
    now: Date = new Date(),
    retainHours: number = LEDGER_RETAIN_HOURS,
): EnergyLedger {
    const hours = {...ledger.hours};
    for (const {hour, wh} of usage) {
        hours[hour] = Math.max(hours[hour] ?? 0, wh);
    }

    const cutoff = hourKey(new Date(now.getTime() - retainHours * 3600 * 1000));
    let settledWh = ledger.settledWh;
    for (const hour of Object.keys(hours)) {
        // Zero-padded keys sort chronologically as strings.
        if (hour < cutoff) {
            settledWh += hours[hour];
            delete hours[hour];
        }
    }
    // Keep the rest (the meter's track) as it was.
    return {...ledger, settledWh, hours};
}

/** Total Wh MELView's hourly reports add up to. */
export function cumulativeWh(ledger: EnergyLedger): number {
    return Object.values(ledger.hours).reduce((sum, wh) => sum + wh, ledger.settledWh);
}

/** The total to give Home: the meter's once it is tracked, MELView's until then. */
export function publishedWh(ledger: EnergyLedger): number {
    return ledger.meter ? ledger.meter.totalWh : cumulativeWh(ledger);
}

/**
 * Account for a reading of the unit's meter. The first one starts tracking
 * from the total Home already has, so its figure carries on. After that the
 * total grows by the meter's steps, less whatever MELView already added for
 * the time the meter could not be read. The meter is a lifetime count, so a
 * step taken after a restart or an outage covers that whole time.
 *
 * A reading that went backwards (a reset or replaced adaptor), or that would
 * mean drawing more than METER_MAX_W since the last one, becomes the new
 * starting point and adds nothing.
 */
export function applyMeterReading(ledger: EnergyLedger, meterWh: number, now: number): EnergyLedger {
    const meter = ledger.meter;
    if (!meter) {
        const totalWh = publishedWh(ledger);
        return {...ledger, meter: {totalWh, meterWh, meterAt: now, cloudWh: cumulativeWh(ledger), owedWh: 0}};
    }
    const stepWh = meterWh - meter.meterWh;
    if (stepWh === 0) {
        return ledger;
    }
    const plausibleWh = Math.max(0, now - meter.meterAt) / 3_600_000 * METER_MAX_W + METER_SLACK_WH;
    if (stepWh < 0 || stepWh > plausibleWh) {
        return {...ledger, meter: {...meter, meterWh, meterAt: now}};
    }
    const repaidWh = Math.min(stepWh, meter.owedWh);
    return {...ledger, meter: {
        ...meter,
        totalWh: meter.totalWh + stepWh - repaidWh,
        meterWh,
        meterAt: now,
        owedWh: meter.owedWh - repaidWh,
    }};
}

/**
 * Account for MELView's figures after its ledger was updated. While the meter
 * is being read it has already counted them, so they are only noted. While it
 * is not, they carry the total, and are owed back from the meter's next step.
 */
export function applyCloudTotal(ledger: EnergyLedger, meterLive: boolean): EnergyLedger {
    const meter = ledger.meter;
    if (!meter) {
        return ledger;
    }
    const cloudWh = cumulativeWh(ledger);
    if (cloudWh === meter.cloudWh) {
        return ledger;
    }
    const newWh = Math.max(0, cloudWh - meter.cloudWh);
    if (meterLive || newWh === 0) {
        return {...ledger, meter: {...meter, cloudWh}};
    }
    return {...ledger, meter: {
        ...meter,
        totalWh: meter.totalWh + newWh,
        cloudWh,
        owedWh: meter.owedWh + newWh,
    }};
}

function isMeterTrack(value: unknown): value is MeterTrack {
    const meter = value as Partial<MeterTrack> | undefined;
    return typeof meter === 'object' && meter !== null &&
        [meter.totalWh, meter.meterWh, meter.meterAt, meter.cloudWh, meter.owedWh]
            .every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0);
}

/** Persists one unit's ledger as JSON so the cumulative total survives restarts. */
export class EnergyLedgerStore {
    private readonly file: string;

    constructor(storageDir: string, unitid: string) {
        this.file = path.join(storageDir, `energy-${unitid.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
    }

    public load(): EnergyLedger | undefined {
        try {
            const data = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<EnergyLedger>;
            if (Number.isFinite(data.settledWh) && data.hours && typeof data.hours === 'object') {
                return {settledWh: data.settledWh!, hours: data.hours, ...(isMeterTrack(data.meter) ? {meter: data.meter} : {})};
            }
        } catch {
            // Missing or unreadable - start a fresh ledger.
        }
        return undefined;
    }

    public save(ledger: EnergyLedger): void {
        mkdirSync(path.dirname(this.file), {recursive: true});
        // Write then rename, so a crash mid-write can't truncate the file - that
        // would reset the total and make Home's cumulative reading go backwards.
        const tmp = `${this.file}.tmp`;
        writeFileSync(tmp, JSON.stringify(ledger));
        renameSync(tmp, this.file);
    }
}
