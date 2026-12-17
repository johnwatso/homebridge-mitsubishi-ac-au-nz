/**
 * Live power from the unit's own energy meter.
 *
 * Neither MELView nor ECHONET Lite gives the unit's power draw, only energy:
 * ECHONET's meter (EPC 0x85), which a mac578 counts in 100 Wh steps. Power is
 * therefore an average, the energy of one step over the time it took. That
 * takes two steps seen as they happen, as the first only says where a step
 * ended, not when the energy in it began. At 1 kW a step comes every 6 minutes.
 *
 * Between steps the figure can only fall: a step not yet come means less than
 * a step's energy has been used since the last one, so the draw has been at
 * most that over the time since. A unit that eases off shows it soon, rather
 * than when the next step finally arrives.
 *
 * Pure, so it can be tested without a clock: the caller passes the time.
 */
export class PowerEstimator {
    private lastWh?: number;
    /** When the meter last stepped while the unit ran, or undefined when that is not known. */
    private lastStepAt?: number;
    private stepWh?: number;
    private watts?: number;

    /**
     * Fold in one reading.
     * @param wh the meter, in Wh.
     * @param running whether the unit is on.
     * @param now the time of the reading, in ms.
     * @returns the power in W, 0 while the unit is off, or null while it is not known.
     */
    public update(wh: number, running: boolean, now: number): number | null {
        const previous = this.lastWh;
        this.lastWh = wh;
        if (!running) {
            // A step while off, or the first after starting, holds energy from
            // before the unit ran: neither can time one.
            this.forget();
            return 0;
        }
        if (previous === undefined || wh < previous) {
            // The first reading, or a meter that started again from 0.
            this.forget();
            return null;
        }
        if (wh > previous) {
            if (this.lastStepAt !== undefined && now > this.lastStepAt) {
                this.watts = (wh - previous) * 3_600_000 / (now - this.lastStepAt);
            }
            this.stepWh = wh - previous;
            this.lastStepAt = now;
        }
        return this.current(now);
    }

    /** The power without a new reading, as it stands at `now`. */
    public current(now: number): number | null {
        if (this.watts === undefined || this.lastStepAt === undefined || this.stepWh === undefined) {
            return null;
        }
        const since = now - this.lastStepAt;
        const ceiling = since > 0 ? this.stepWh * 3_600_000 / since : Number.POSITIVE_INFINITY;
        return Math.round(Math.min(this.watts, ceiling));
    }

    /** Lose what is known, as when the unit stops answering. */
    public reset(): void {
        this.lastWh = undefined;
        this.forget();
    }

    private forget(): void {
        this.lastStepAt = undefined;
        this.stepWh = undefined;
        this.watts = undefined;
    }
}
