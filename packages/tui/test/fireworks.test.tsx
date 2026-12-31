import { describe, expect, test } from "bun:test";
import { renderToString } from "ink";
import { NewYearEffect } from "../src/components/NewYearEffect.tsx";
import {
	createFireworks,
	FIREWORK_ASCII_GLYPHS,
	FIREWORK_GLYPHS,
	FIREWORKS_BURST_MAX,
	FIREWORKS_BURST_MIN,
	FIREWORKS_MAX_PARTICLES,
	type FireworksState,
	fireworksRuns,
	resizeFireworks,
	stepFireworks,
} from "../src/fireworks.ts";
import { DARK_THEME, ThemeContext } from "../src/theme.ts";

function seeded(seed = 1): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

describe("fireworks simulation", () => {
	test("a step spawns a bounded burst inside the band", () => {
		const random = seeded(1);
		const state = createFireworks(80, 8);
		expect(state.particles).toHaveLength(0);
		const next = stepFireworks(state, 0.1, random);
		expect(next.particles.length).toBeGreaterThanOrEqual(FIREWORKS_BURST_MIN);
		expect(next.particles.length).toBeLessThanOrEqual(FIREWORKS_BURST_MAX);
		expect(next.time).toBeCloseTo(0.1);
		for (const particle of next.particles) {
			expect(Number.isFinite(particle.x)).toBe(true);
			expect(Number.isFinite(particle.y)).toBe(true);
			expect(particle.x).toBeGreaterThanOrEqual(0);
			expect(particle.x).toBeLessThan(80);
			expect(particle.age).toBe(0);
			expect(particle.life).toBeGreaterThan(0.7);
			expect(FIREWORK_GLYPHS[particle.glyph]).toBeDefined();
		}
	});

	test("particles age, fall with gravity, and stay bounded across many frames", () => {
		const random = seeded(7);
		let state = createFireworks(40, 8);
		for (let i = 0; i < 80; i++) {
			state = stepFireworks(state, 0.11, random);
			expect(state.particles.length).toBeLessThanOrEqual(FIREWORKS_MAX_PARTICLES);
			for (const particle of state.particles) {
				expect(particle.x).toBeGreaterThanOrEqual(0);
				expect(particle.x).toBeLessThan(40);
				expect(particle.y).toBeGreaterThanOrEqual(-1);
				expect(particle.y).toBeLessThanOrEqual(9);
				expect(particle.age).toBeLessThan(particle.life);
			}
		}
		expect(state.time).toBeGreaterThan(8);
	});

	test("a non-positive or non-finite delta leaves the state untouched", () => {
		const state = createFireworks(40, 6);
		expect(stepFireworks(state, 0)).toBe(state);
		expect(stepFireworks(state, Number.NaN)).toBe(state);
		expect(stepFireworks(state, -1)).toBe(state);
	});

	test("resizing rescales particles and adjusts the canvas", () => {
		const state = stepFireworks(createFireworks(40, 4), 0.1, seeded(2));
		const resized = resizeFireworks(state, 80, 8);
		expect(resized.columns).toBe(80);
		expect(resized.rows).toBe(8);
		for (const particle of resized.particles) {
			expect(particle.x).toBeLessThan(80);
			expect(particle.y).toBeLessThanOrEqual(9);
		}
		expect(resizeFireworks(resized, 80, 8)).toBe(resized);
	});
});

describe("fireworks rendering", () => {
	test("every row covers the full width and brighter particles win shared cells", () => {
		const state: FireworksState = {
			columns: 5,
			rows: 2,
			time: 0,
			nextBurst: 10,
			particles: [
				{ x: 1.2, y: 0.2, vx: 0, vy: 0, age: 0.1, life: 1, glyph: 0, tint: 0 },
				{ x: 2.1, y: 1.2, vx: 0, vy: 0, age: 0.8, life: 1, glyph: 1, tint: 1 },
				{ x: 2.2, y: 1.2, vx: 0, vy: 0, age: 0.1, life: 1, glyph: 2, tint: 2 },
			],
		};
		const runs = fireworksRuns(state);
		expect(runs).toHaveLength(2);
		for (const row of runs) expect(row.map((run) => run.text).join("")).toHaveLength(5);
		expect(runs[0]?.[1]).toMatchObject({ text: "✦", tint: 0, weight: 3 });
		const rowTwoBright = runs[1]?.filter((run) => run.weight > 0) ?? [];
		expect(rowTwoBright).toHaveLength(1);
		expect(rowTwoBright[0]).toMatchObject({ text: "⋆", tint: 2, weight: 3 });
		const ascii = fireworksRuns(state, FIREWORK_ASCII_GLYPHS);
		expect(ascii[0]?.[1]?.text).toBe("*");
	});

	test("the component draws the requested rows and width without animating when frozen", () => {
		const state: FireworksState = {
			columns: 12,
			rows: 3,
			time: 0,
			nextBurst: 10,
			particles: [
				{ x: 1.2, y: 0.2, vx: 0, vy: 0, age: 0.1, life: 1, glyph: 0, tint: 0 },
				{ x: 3.2, y: 1.2, vx: 0, vy: 0, age: 0.1, life: 1, glyph: 1, tint: 1 },
				{ x: 5.2, y: 2.2, vx: 0, vy: 0, age: 0.9, life: 1, glyph: 2, tint: 2 },
			],
		};
		const frame = renderToString(
			<ThemeContext.Provider value={DARK_THEME}>
				<NewYearEffect columns={12} height={3} active={false} initialState={state} />
			</ThemeContext.Provider>,
			{ columns: 12 },
		);
		const lines = frame.trimEnd().split("\n");
		expect(lines).toHaveLength(3);
		expect(lines[0]).toContain("✦");
		expect(lines[1]?.indexOf("✧")).toBe(3);
		expect(lines[2]).toContain("⋆");
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(12);
	});
});
