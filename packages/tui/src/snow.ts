/**
 * Terminal snowfall simulation for the holiday effect.
 *
 * Adapted from the reference browser canvas snow effect: a bounded set of
 * flakes, each with a fall speed, a sideways wind, a size and an opacity, that
 * drift down the screen, wrap at the horizontal edges and respawn above the top
 * when they leave the bottom. The terminal version swaps pixels for cells:
 * size picks the glyph, opacity picks the text weight, and the whole simulation
 * is pure so it can be stepped and inspected without a React tree.
 */

/** Interval between animation frames, in milliseconds. */
export const SNOW_FRAME_MS = 120;
/** Largest number of flakes on screen, matching the reference cap. */
export const SNOW_MAX_FLAKES = 80;
/** Always keep at least a few flakes, even in a tiny band. */
export const SNOW_MIN_FLAKES = 6;
/** Fall speed bounds, in rows per second. */
export const SNOW_FALL_SPEED_MIN = 0.7;
export const SNOW_FALL_SPEED_MAX = 2.5;
/** Full width of the sideways wind range, in columns per second. */
export const SNOW_WIND_STRENGTH = 1;
/** Opacity bounds, in the same half-to-full range the reference canvas used. */
export const SNOW_OPACITY_MIN = 0.5;
export const SNOW_OPACITY_MAX = 1;

export interface Snowflake {
	/** Cell column, fractional while falling. */
	x: number;
	/** Cell row, fractional while falling. */
	y: number;
	speed: number;
	wind: number;
	size: number;
	opacity: number;
	/** Starting angle of the sideways sway. */
	phase: number;
}

export interface SnowState {
	columns: number;
	rows: number;
	/** Seconds since creation, driving the sway phase. */
	time: number;
	flakes: Snowflake[];
}

/** How strongly a run of characters is drawn. Zero is blank background. */
export type SnowWeight = 0 | 1 | 2 | 3;

export interface SnowRun {
	text: string;
	weight: SnowWeight;
}

/**
 * Whether a date falls in the reference holiday window: December 23 through
 * January 5, in local time. Exported so the rule is testable in any month.
 */
export function isHolidayPeriod(date: Date = new Date()): boolean {
	const month = date.getMonth();
	const day = date.getDate();
	return (month === 11 && day >= 23) || (month === 0 && day <= 5);
}

/** How many flakes a band of this size holds: area-scaled, bounded like the reference. */
export function snowFlakeCount(columns: number, rows: number): number {
	const area = Math.max(1, columns) * Math.max(1, rows);
	return Math.max(SNOW_MIN_FLAKES, Math.min(SNOW_MAX_FLAKES, Math.round(area / 24)));
}

function spawnFlake(columns: number, random: () => number, y: number): Snowflake {
	return {
		x: random() * columns,
		y,
		speed: SNOW_FALL_SPEED_MIN + random() * (SNOW_FALL_SPEED_MAX - SNOW_FALL_SPEED_MIN),
		wind: (random() - 0.5) * SNOW_WIND_STRENGTH,
		size: 1 + random() * 2,
		opacity: SNOW_OPACITY_MIN + random() * (SNOW_OPACITY_MAX - SNOW_OPACITY_MIN),
		phase: random() * Math.PI * 2,
	};
}

/**
 * A fresh band. Most flakes start inside the band and a fifth above it, so the
 * effect is visible on the first frame instead of waiting for the whole field
 * to fall in from the top edge.
 */
export function createSnow(columns: number, rows: number, random: () => number = Math.random): SnowState {
	const cols = Math.max(1, Math.floor(columns));
	const height = Math.max(1, Math.floor(rows));
	const flakes: Snowflake[] = [];
	const count = snowFlakeCount(cols, height);
	for (let i = 0; i < count; i++) {
		flakes.push(spawnFlake(cols, random, random() * height * 1.25 - height * 0.25));
	}
	return { columns: cols, rows: height, time: 0, flakes };
}

/** Advance the simulation by `seconds`, wrapping horizontal edges and respawning escaped flakes. */
export function stepSnow(state: SnowState, seconds: number, random: () => number = Math.random): SnowState {
	const dt = Number.isFinite(seconds) ? Math.max(0, Math.min(seconds, 0.5)) : 0;
	if (dt === 0 || state.flakes.length === 0) return state;
	const { columns, rows } = state;
	const time = state.time + dt;
	const flakes = state.flakes.map((flake) => {
		let x = flake.x + (flake.wind + Math.cos(flake.phase + time * 1.1) * 0.22) * dt;
		const y = flake.y + flake.speed * dt;
		if (x < 0) x += columns;
		else if (x >= columns) x -= columns;
		if (y > rows + 0.5) {
			const top = -0.5 - random() * Math.max(1, rows * 0.4);
			return spawnFlake(columns, random, top);
		}
		return { ...flake, x, y };
	});
	return { ...state, time, flakes };
}

/** Fit an existing band to a new terminal size without restarting the whole field. */
export function resizeSnow(
	state: SnowState,
	columns: number,
	rows: number,
	random: () => number = Math.random,
): SnowState {
	const cols = Math.max(1, Math.floor(columns));
	const height = Math.max(1, Math.floor(rows));
	if (cols === state.columns && height === state.rows) return state;
	const scaleX = cols / state.columns;
	const scaleY = height / state.rows;
	const count = snowFlakeCount(cols, height);
	const kept = state.flakes.slice(0, count).map((flake) => ({
		...flake,
		x: (((flake.x * scaleX) % cols) + cols) % cols,
		y: flake.y * scaleY,
	}));
	for (let i = kept.length; i < count; i++) {
		kept.push(spawnFlake(cols, random, random() * height * 1.25 - height * 0.25));
	}
	return { columns: cols, rows: height, time: state.time, flakes: kept };
}

function flakeCell(flake: Snowflake): { ch: string; weight: SnowWeight } {
	const weight: SnowWeight = flake.opacity >= 0.85 ? 3 : flake.opacity >= 0.68 ? 2 : 1;
	const ch = flake.size < 1.5 ? "·" : flake.size < 2.3 ? "*" : "+";
	return { ch, weight };
}

/**
 * Render the band as styled runs, one array per row. Every row covers the full
 * width with spaces so the frame never reflows, and a cell shared by two flakes
 * keeps the brighter one.
 */
export function snowRuns(state: SnowState): SnowRun[][] {
	const { columns, rows } = state;
	const cells: Array<Map<number, { ch: string; weight: SnowWeight }>> = Array.from({ length: rows }, () => new Map());
	for (const flake of state.flakes) {
		if (!Number.isFinite(flake.x) || !Number.isFinite(flake.y)) continue;
		const col = Math.floor(flake.x);
		const row = Math.floor(flake.y);
		if (row < 0 || row >= rows || col < 0 || col >= columns) continue;
		const next = flakeCell(flake);
		const existing = cells[row]?.get(col);
		if (!existing || next.weight > existing.weight) cells[row]?.set(col, next);
	}
	return cells.map((rowCells) => {
		const runs: SnowRun[] = [];
		let text = "";
		let weight: SnowWeight = 0;
		for (let col = 0; col < columns; col++) {
			const cell = rowCells.get(col);
			const nextText = cell?.ch ?? " ";
			const nextWeight: SnowWeight = cell?.weight ?? 0;
			if (nextWeight === weight) {
				text += nextText;
			} else {
				if (text !== "") runs.push({ text, weight });
				text = nextText;
				weight = nextWeight;
			}
		}
		if (text !== "") runs.push({ text, weight });
		return runs;
	});
}
