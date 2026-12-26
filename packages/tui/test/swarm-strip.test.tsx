/**
 * The live swarm strip: summary counts, running-seat rows and the overflow hint.
 */
import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import type React from "react";
import { SWARM_STRIP_MAX_ROWS, SwarmStrip } from "../src/components/SwarmStrip.tsx";
import { DARK_THEME, ThemeContext } from "../src/theme.ts";
import type { UiSwarmSeat, UiSwarmState } from "../src/ui-state.ts";

const seat = (index: number, over: Partial<UiSwarmSeat> = {}): UiSwarmSeat => ({
	tag: index === 0 ? "lead" : `w${index}`,
	role: index === 0 ? "lead" : "implementer",
	colorIndex: index % 16,
	model: "anthropic/claude-sonnet-5",
	turns: index,
	...over,
});

function swarm(over: Partial<UiSwarmState> = {}): UiSwarmState {
	return {
		running: 2,
		total: 3,
		queued: 1,
		costUSD: 0.1234,
		turns: 5,
		seats: [seat(0, { effort: "high" }), seat(1, { model: "cheap/light", turns: 2 })],
		...over,
	};
}

function strip(state: UiSwarmState | null) {
	const view = render(
		(
			<ThemeContext.Provider value={DARK_THEME}>
				<SwarmStrip swarm={state} />
			</ThemeContext.Provider>
		) as React.ReactElement,
	);
	return {
		frame: () => (view.lastFrame() ?? "").replace(/\s+/g, " ").trim(),
		unmount: view.unmount,
	};
}

describe("the swarm strip", () => {
	test("no swarm draws nothing at all", () => {
		const s = strip(null);
		expect(s.frame()).toBe("");
		s.unmount();
	});

	test("the summary reports running/total, queued work, turns and spend", () => {
		const s = strip(swarm());
		expect(s.frame()).toContain("Swarm 2/3 running · 1 queued · 5 turns · $0.1234");
		s.unmount();

		const idle = strip(swarm({ running: 0, queued: 0, seats: [] }));
		expect(idle.frame()).toContain("Swarm 0/3 running · 5 turns");
		expect(idle.frame()).not.toContain("queued");
		idle.unmount();
	});

	test("running seats carry their tag, role, model, effort and turn count", () => {
		const frame = strip(swarm()).frame();
		expect(frame).toContain("[lead] lead · anthropic/claude-sonnet-5 · high");
		expect(frame).toContain("[w1] implementer · cheap/light · 2 turns");
	});

	test("more than four running seats show the first four and count the rest", () => {
		const seats = Array.from({ length: SWARM_STRIP_MAX_ROWS + 2 }, (_, index) => seat(index));
		const s = strip(swarm({ running: seats.length, total: 30, seats }));
		const frame = s.frame();
		expect(frame).toContain("[lead]");
		expect(frame).toContain("[w3]");
		expect(frame).not.toContain("[w4]");
		expect(frame).toContain("+2 more running — /swarm status full");
		s.unmount();
	});
});
