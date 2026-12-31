/**
 * The live swarm strip: summary counts, running-seat rows and the overflow hint.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import type React from "react";
import { SWARM_STRIP_MAX_ROWS, SwarmStrip } from "../src/components/SwarmStrip.tsx";
import { setLocale } from "../src/i18n.ts";
import { resolveTerminalCapabilities } from "../src/terminal-profile.ts";
import { projectThemeForTerminal } from "../src/terminal-theme.ts";
import { DARK_THEME, type Theme, ThemeContext } from "../src/theme.ts";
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

function strip(state: UiSwarmState | null, theme: Theme = DARK_THEME) {
	const view = render(
		(
			<ThemeContext.Provider value={theme}>
				<SwarmStrip swarm={state} />
			</ThemeContext.Provider>
		) as React.ReactElement,
	);
	return {
		frame: () => (view.lastFrame() ?? "").replace(/\s+/g, " ").trim(),
		unmount: view.unmount,
	};
}

afterEach(() => {
	setLocale("en");
});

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

	test("renders seat tags under a theme projected for a legacy terminal", () => {
		const projected = projectThemeForTerminal(DARK_THEME, resolveTerminalCapabilities({ env: { TERM: "xterm-r6" } }));
		const s = strip(swarm(), projected);
		expect(s.frame()).toContain("[lead] lead · anthropic/claude-sonnet-5 · high");
		s.unmount();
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

	test("localizes the summary, seat rows and overflow hint into zh-CN", () => {
		setLocale("zh-CN");
		const seats = Array.from({ length: SWARM_STRIP_MAX_ROWS + 1 }, (_, index) => seat(index));
		const s = strip(swarm({ running: seats.length, total: 30, seats, turns: 1 }));
		const frame = s.frame();
		expect(frame).toContain("群组 5/30 运行中 · 1 个排队 · 1 轮 · $0.1234");
		expect(frame).toContain("[w1] implementer · anthropic/claude-sonnet-5 · 1 轮");
		expect(frame).toContain("另有 1 个运行中 — /swarm status full");
		s.unmount();
	});
});
