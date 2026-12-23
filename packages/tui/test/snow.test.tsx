import { describe, expect, test } from "bun:test";
import { renderToString } from "ink";
import { Snowfall } from "../src/components/Snowfall.tsx";
import {
	createSnow,
	isHolidayPeriod,
	resizeSnow,
	SNOW_FALL_SPEED_MAX,
	SNOW_FALL_SPEED_MIN,
	SNOW_MAX_FLAKES,
	SNOW_MIN_FLAKES,
	SNOW_OPACITY_MAX,
	SNOW_OPACITY_MIN,
	type SnowState,
	snowFlakeCount,
	snowRuns,
	stepSnow,
} from "../src/snow.ts";
import { DARK_THEME, ThemeContext } from "../src/theme.ts";

/** Deterministic replacement for Math.random so tests can pin positions. */
function seeded(seed = 1): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

describe("holiday window", () => {
	test("covers December 23 through January 5", () => {
		expect(isHolidayPeriod(new Date(2026, 11, 22))).toBe(false);
		expect(isHolidayPeriod(new Date(2026, 11, 23))).toBe(true);
		expect(isHolidayPeriod(new Date(2026, 11, 31))).toBe(true);
		expect(isHolidayPeriod(new Date(2027, 0, 1))).toBe(true);
		expect(isHolidayPeriod(new Date(2027, 0, 5))).toBe(true);
		expect(isHolidayPeriod(new Date(2027, 0, 6))).toBe(false);
	});
});

describe("snow simulation", () => {
	test("flake count scales with area and stays bounded", () => {
		expect(snowFlakeCount(1, 1)).toBe(SNOW_MIN_FLAKES);
		expect(snowFlakeCount(200, 30)).toBe(SNOW_MAX_FLAKES);
		expect(snowFlakeCount(80, 6)).toBe(20);
	});

	test("a fresh band has valid flakes inside the reference ranges", () => {
		const state = createSnow(80, 8, seeded());
		expect(state.columns).toBe(80);
		expect(state.rows).toBe(8);
		expect(state.flakes).toHaveLength(snowFlakeCount(80, 8));
		for (const flake of state.flakes) {
			expect(flake.x).toBeGreaterThanOrEqual(0);
			expect(flake.x).toBeLessThan(80);
			expect(flake.speed).toBeGreaterThanOrEqual(SNOW_FALL_SPEED_MIN);
			expect(flake.speed).toBeLessThanOrEqual(SNOW_FALL_SPEED_MAX);
			expect(flake.opacity).toBeGreaterThanOrEqual(SNOW_OPACITY_MIN);
			expect(flake.opacity).toBeLessThanOrEqual(SNOW_OPACITY_MAX);
			expect(flake.size).toBeGreaterThanOrEqual(1);
			expect(flake.size).toBeLessThanOrEqual(3);
		}
	});

	test("flakes fall, wrap horizontally and respawn above the top", () => {
		const random = seeded(7);
		const state: SnowState = {
			columns: 10,
			rows: 4,
			time: 0,
			flakes: [
				{ x: 9.95, y: 0, speed: 2, wind: 1, size: 1.2, opacity: 0.9, phase: 0 },
				{ x: 2, y: 3.9, speed: 2, wind: 0, size: 2.6, opacity: 0.6, phase: 0 },
			],
		};
		const next = stepSnow(state, 0.4, random);
		expect(next.time).toBeCloseTo(0.4);
		// The first flake moved right past the edge and wrapped back into the band.
		expect(next.flakes[0]?.y).toBeCloseTo(0.8);
		expect(next.flakes[0]?.x).toBeGreaterThanOrEqual(0);
		expect(next.flakes[0]?.x).toBeLessThan(10);
		// The second flake left the bottom and respawned above the band.
		const respawned = next.flakes[1];
		expect(respawned?.y).toBeLessThan(0);
		expect(respawned?.x).toBeGreaterThanOrEqual(0);
		expect(respawned?.x).toBeLessThan(10);
	});

	test("a non-positive or non-finite delta leaves the state untouched", () => {
		const state = createSnow(40, 6, seeded());
		expect(stepSnow(state, 0)).toBe(state);
		expect(stepSnow(state, Number.NaN)).toBe(state);
		expect(stepSnow(state, -1)).toBe(state);
	});

	test("resizing rescales positions and adjusts the flake count", () => {
		const state = createSnow(40, 4, seeded());
		const resized = resizeSnow(state, 80, 8, seeded());
		expect(resized.columns).toBe(80);
		expect(resized.rows).toBe(8);
		expect(resized.flakes).toHaveLength(snowFlakeCount(80, 8));
		for (const flake of resized.flakes) {
			expect(flake.x).toBeGreaterThanOrEqual(0);
			expect(flake.x).toBeLessThan(80);
			expect(flake.y).toBeLessThanOrEqual(8 * 1.25);
		}
		expect(resizeSnow(resized, 80, 8)).toBe(resized);
	});
});

describe("snow rendering", () => {
	test("every row covers the full width with styled runs", () => {
		const state: SnowState = {
			columns: 8,
			rows: 2,
			time: 0,
			flakes: [
				{ x: 1.2, y: 0.1, speed: 1, wind: 0, size: 1.1, opacity: 0.6, phase: 0 },
				{ x: 4.7, y: 1.3, speed: 1, wind: 0, size: 2.8, opacity: 0.95, phase: 0 },
			],
		};
		const runs = snowRuns(state);
		expect(runs).toHaveLength(2);
		for (const row of runs) {
			expect(row.map((run) => run.text).join("")).toHaveLength(8);
		}
		expect(runs[0]?.find((run) => run.weight > 0)?.text).toBe("·");
		const bright = runs[1]?.find((run) => run.weight === 3);
		expect(bright?.text).toBe("+");
	});

	test("a brighter flake wins a shared cell", () => {
		const state: SnowState = {
			columns: 3,
			rows: 1,
			time: 0,
			flakes: [
				{ x: 1.1, y: 0.1, speed: 1, wind: 0, size: 1.1, opacity: 0.55, phase: 0 },
				{ x: 1.2, y: 0.2, speed: 1, wind: 0, size: 2.6, opacity: 0.95, phase: 0 },
			],
		};
		const row = snowRuns(state)[0] ?? [];
		expect(row.filter((run) => run.weight > 0)).toHaveLength(1);
		expect(row.find((run) => run.weight > 0)?.weight).toBe(3);
	});
});

describe("Snowfall component", () => {
	test("draws exactly the requested rows and width without animating when frozen", () => {
		const state: SnowState = {
			columns: 12,
			rows: 3,
			time: 0,
			flakes: [
				{ x: 1.2, y: 0.2, speed: 1, wind: 0, size: 1.2, opacity: 0.9, phase: 0 },
				{ x: 2.2, y: 1.2, speed: 1, wind: 0, size: 2.6, opacity: 0.95, phase: 0 },
				{ x: 3.2, y: 2.2, speed: 1, wind: 0, size: 1.8, opacity: 0.8, phase: 0 },
			],
		};
		const frame = renderToString(
			<ThemeContext.Provider value={DARK_THEME}>
				<Snowfall columns={12} height={3} active={false} initialState={state} />
			</ThemeContext.Provider>,
			{ columns: 12 },
		);
		const lines = frame.trimEnd().split("\n");
		expect(lines).toHaveLength(3);
		expect(lines[1]).toContain("+");
		expect(lines[1]?.indexOf("+")).toBe(2);
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(12);
	});
});
