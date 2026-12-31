import { Text } from "ink";
import { type ComponentProps, useEffect, useState } from "react";
import { MARQUEE_INTERVAL_MS, marqueeSlice } from "../marquee.ts";
import { displayWidth } from "../render/width.ts";

function clipToWidth(text: string, width: number): string {
	if (width <= 0) return "";
	if (displayWidth(text) <= width) return text;
	let out = "";
	let used = 0;
	for (const char of text) {
		const cell = displayWidth(char);
		if (used + cell > width - 1) break;
		out += char;
		used += cell;
	}
	return `${out}…`;
}

export function AutoScrollText({
	text,
	width,
	active = true,
	intervalMs = MARQUEE_INTERVAL_MS,
	...props
}: ComponentProps<typeof Text> & {
	text: string;
	width: number;
	active?: boolean;
	intervalMs?: number;
}) {
	const columns = Math.max(0, Math.floor(width));
	const overflow = displayWidth(text) > columns;
	const [offset, setOffset] = useState(0);
	useEffect(() => {
		setOffset(0);
		if (!active || !overflow || columns <= 0) return;
		const timer = setInterval(() => setOffset((value) => value + 1), Math.max(16, intervalMs));
		return () => clearInterval(timer);
	}, [columns, active, overflow, intervalMs]);
	if (!overflow) return <Text {...props}>{text}</Text>;
	if (!active) return <Text {...props}>{clipToWidth(text, columns)}</Text>;
	return <Text {...props}>{marqueeSlice(text, columns, offset)}</Text>;
}
