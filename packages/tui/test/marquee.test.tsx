import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { AutoScrollText } from "../src/components/AutoScrollText.tsx";
import { PromptInput } from "../src/components/PromptInput.tsx";
import { MARQUEE_GAP, marqueeSlice } from "../src/marquee.ts";
import { displayWidth } from "../src/render/width.ts";
import { DARK_THEME, ThemeContext } from "../src/theme.ts";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("marqueeSlice", () => {
	test("leaves text that fits within the width untouched", () => {
		expect(marqueeSlice("short", 10)).toBe("short");
		expect(marqueeSlice("exact", 5)).toBe("exact");
		expect(marqueeSlice("anything", 0)).toBe("");
	});

	test("scrolls a window through the text and its separator gap", () => {
		expect(marqueeSlice("abcdef", 4, 0)).toBe("abcd");
		expect(marqueeSlice("abcdef", 4, 1)).toBe("bcde");
		expect(marqueeSlice("abcdef", 4, 2)).toBe("cdef");
		expect(marqueeSlice("abcdef", 4, 5).startsWith("f")).toBe(true);
		expect(marqueeSlice("abcdef", 4, 6)).toBe("   ·");
		const cycle = Array.from(`abcdef${MARQUEE_GAP}`).length;
		expect(marqueeSlice("abcdef", 4, cycle)).toBe("abcd");
	});

	test("keeps wide characters intact and pads the window to the requested width", () => {
		const window = marqueeSlice("中文测试文字", 5, 0);
		expect(window).toBe("中文 ");
		expect(displayWidth(window)).toBe(5);
		const shifted = marqueeSlice("中文测试文字", 5, 1);
		expect(displayWidth(shifted)).toBe(5);
	});
});

describe("AutoScrollText", () => {
	test("stays still when the text fits", async () => {
		const view = render(
			<ThemeContext.Provider value={DARK_THEME}>
				<AutoScrollText text="fits" width={10} intervalMs={15} />
			</ThemeContext.Provider>,
		);
		await delay(20);
		const first = view.lastFrame();
		await delay(80);
		expect(view.lastFrame()).toBe(first);
		expect(first).toContain("fits");
		view.unmount();
	});

	test("advances an overflowing window while active and freezes it when inactive", async () => {
		const view = render(
			<ThemeContext.Provider value={DARK_THEME}>
				<AutoScrollText text="0123456789abcdefghij" width={8} intervalMs={15} />
			</ThemeContext.Provider>,
		);
		await delay(25);
		const first = view.lastFrame();
		await delay(70);
		const later = view.lastFrame();
		expect(first).not.toBe(later);
		view.unmount();

		const frozen = render(
			<ThemeContext.Provider value={DARK_THEME}>
				<AutoScrollText text="0123456789abcdefghij" width={8} active={false} intervalMs={15} />
			</ThemeContext.Provider>,
		);
		await delay(25);
		const frozenFrame = frozen.lastFrame();
		await delay(70);
		expect(frozen.lastFrame()).toBe(frozenFrame);
		expect(frozenFrame).toContain("…");
		frozen.unmount();
	});
});

describe("slash suggestion auto-scroll", () => {
	test("the highlighted overflowing description scrolls while unselected rows stay truncated", async () => {
		const longDescription = `Switch the automatic compaction passes and their trigger line ${"x".repeat(120)}`;
		const suggestions: Array<[string, string]> = [
			["/autocompact", longDescription],
			["/clear", "Clear the conversation"],
		];
		const view = render(
			<ThemeContext.Provider value={DARK_THEME}>
				<PromptInput onSubmit={() => {}} commandSuggestions={suggestions} />
			</ThemeContext.Provider>,
		);
		await delay(30);
		view.stdin.write("/auto");
		await delay(40);
		const first = view.lastFrame() ?? "";
		const firstRow = first.split("\n").find((line) => line.includes("/autocompact")) ?? "";
		expect(firstRow.length).toBeLessThanOrEqual(100);
		await delay(260);
		const second = view.lastFrame() ?? "";
		const secondRow = second.split("\n").find((line) => line.includes("/autocompact")) ?? "";
		expect(secondRow).not.toBe(firstRow);
		expect(second.split("\n").find((line) => line.includes("/autocompact"))).toBeDefined();
		view.unmount();
	});
});
