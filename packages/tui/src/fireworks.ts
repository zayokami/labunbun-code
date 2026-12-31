export const FIREWORKS_FRAME_MS = 110;
export const FIREWORKS_MAX_PARTICLES = 140;
export const FIREWORKS_BURST_MIN = 14;
export const FIREWORKS_BURST_MAX = 26;
export const FIREWORKS_GRAVITY = 6;
export const FIREWORK_GLYPHS = ["✦", "✧", "⋆", "·", "+"] as const;
export const FIREWORK_ASCII_GLYPHS = ["*", "+", ".", "x", "o"] as const;

export type FireworkWeight = 0 | 1 | 2 | 3;

export interface FireworkParticle {
	x: number;
	y: number;
	vx: number;
	vy: number;
	age: number;
	life: number;
	glyph: number;
	tint: number;
}

export interface FireworksState {
	columns: number;
	rows: number;
	time: number;
	nextBurst: number;
	particles: FireworkParticle[];
}

export interface FireworkRun {
	text: string;
	tint: number;
	weight: FireworkWeight;
}

function normalizeSize(value: number): number {
	return Math.max(1, Math.floor(Number.isFinite(value) ? value : 1));
}

function unit(random: () => number): number {
	const value = random();
	return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0.5;
}

function spawnBurst(columns: number, rows: number, random: () => number): FireworkParticle[] {
	const count = FIREWORKS_BURST_MIN + Math.floor(unit(random) * (FIREWORKS_BURST_MAX - FIREWORKS_BURST_MIN + 1));
	const originX = unit(random) * columns;
	const originY = unit(random) * Math.max(1, rows * 0.6);
	const particles: FireworkParticle[] = [];
	for (let i = 0; i < count; i++) {
		const angle = unit(random) * Math.PI * 2;
		const speed = 3 + unit(random) * 9;
		particles.push({
			x: originX,
			y: originY,
			vx: Math.cos(angle) * speed,
			vy: Math.sin(angle) * speed,
			age: 0,
			life: 0.7 + unit(random) * 1.1,
			glyph: Math.floor(unit(random) * FIREWORK_GLYPHS.length) % FIREWORK_GLYPHS.length,
			tint: Math.floor(unit(random) * 3) % 3,
		});
	}
	return particles;
}

export function createFireworks(columns: number, rows: number): FireworksState {
	return {
		columns: normalizeSize(columns),
		rows: normalizeSize(rows),
		time: 0,
		nextBurst: 0,
		particles: [],
	};
}

export function stepFireworks(state: FireworksState, dt: number, random: () => number = Math.random): FireworksState {
	if (!Number.isFinite(dt) || dt <= 0) return state;
	const columns = state.columns;
	const rows = state.rows;
	const time = state.time + dt;
	const particles: FireworkParticle[] = [];
	for (const particle of state.particles) {
		const age = particle.age + dt;
		if (age >= particle.life) continue;
		const vy = particle.vy + FIREWORKS_GRAVITY * dt;
		const rawX = particle.x + particle.vx * dt;
		const x = ((rawX % columns) + columns) % columns;
		const y = particle.y + vy * dt;
		if (y < -1 || y > rows + 1) continue;
		particles.push({ ...particle, x, y, vy, age });
	}
	let nextBurst = state.nextBurst;
	let bursts = 0;
	while (time >= nextBurst && bursts < 3) {
		particles.push(...spawnBurst(columns, rows, random));
		nextBurst = time + 0.55 + unit(random) * 0.55;
		bursts++;
	}
	if (bursts === 3 && time >= nextBurst) nextBurst = time + 0.55 + unit(random) * 0.55;
	if (particles.length > FIREWORKS_MAX_PARTICLES) {
		particles.splice(0, particles.length - FIREWORKS_MAX_PARTICLES);
	}
	return { ...state, time, nextBurst, particles };
}

export function resizeFireworks(state: FireworksState, columns: number, rows: number): FireworksState {
	const nextColumns = normalizeSize(columns);
	const nextRows = normalizeSize(rows);
	if (nextColumns === state.columns && nextRows === state.rows) return state;
	const scaleX = nextColumns / state.columns;
	const scaleY = nextRows / state.rows;
	return {
		...state,
		columns: nextColumns,
		rows: nextRows,
		particles: state.particles
			.map((particle) => ({
				...particle,
				x: particle.x * scaleX,
				y: particle.y * scaleY,
			}))
			.filter((particle) => particle.y >= -1 && particle.y <= nextRows + 1),
	};
}

export function fireworksRuns(state: FireworksState, glyphs: readonly string[] = FIREWORK_GLYPHS): FireworkRun[][] {
	const width = state.columns;
	const height = state.rows;
	const cells: Array<Array<{ char: string; tint: number; weight: FireworkWeight }>> = Array.from(
		{ length: height },
		() => Array.from({ length: width }, () => ({ char: " ", tint: 0, weight: 0 as FireworkWeight })),
	);
	for (const particle of state.particles) {
		const col = Math.floor(particle.x);
		const row = Math.floor(particle.y);
		if (col < 0 || col >= width || row < 0 || row >= height) continue;
		const progress = particle.life > 0 ? particle.age / particle.life : 1;
		const weight: FireworkWeight = progress < 0.35 ? 3 : progress < 0.65 ? 2 : 1;
		const line = cells[row];
		if (!line) continue;
		const existing = line[col];
		if (!existing || existing.weight === 0 || weight > existing.weight) {
			const glyph = glyphs[particle.glyph % Math.max(1, glyphs.length)] ?? glyphs[0] ?? "✦";
			line[col] = { char: glyph, tint: particle.tint, weight };
		}
	}
	return cells.map((row) => {
		const runs: FireworkRun[] = [];
		for (const cell of row) {
			const last = runs[runs.length - 1];
			if (last && last.tint === cell.tint && last.weight === cell.weight) last.text += cell.char;
			else runs.push({ text: cell.char, tint: cell.tint, weight: cell.weight });
		}
		return runs;
	});
}
