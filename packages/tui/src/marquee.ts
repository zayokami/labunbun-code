import { displayWidth } from "./render/width.ts";

export const MARQUEE_INTERVAL_MS = 180;
export const MARQUEE_GAP = "   ·   ";

export function marqueeSlice(text: string, width: number, offset = 0, gap = MARQUEE_GAP): string {
	const columns = Math.floor(width);
	if (columns <= 0) return "";
	if (displayWidth(text) <= columns) return text;
	const cycle = Array.from(`${text}${gap}`);
	if (cycle.length === 0) return "";
	const start = ((Math.floor(offset) % cycle.length) + cycle.length) % cycle.length;
	let out = "";
	let used = 0;
	for (let i = 0; i < cycle.length; i++) {
		const char = cycle[(start + i) % cycle.length] ?? "";
		const cell = displayWidth(char);
		if (used + cell > columns) break;
		out += char;
		used += cell;
	}
	if (used < columns) out += " ".repeat(columns - used);
	return out;
}
