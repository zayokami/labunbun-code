import { describe, expect, test } from "bun:test";
import {
	AUTO_THEME_NAME,
	agentTagColor,
	BUILT_IN_THEME_NAMES,
	BUILT_IN_THEMES,
	DARK_THEME,
	DEFAULT_THEME,
	deriveTheme,
	resolveBuiltInTheme,
	THEME_TOKEN_KEYS,
	type Theme,
	themeForAppearance,
} from "../src/theme.ts";

const ALL = [...BUILT_IN_THEMES.values()];

/** Tokens that must differ from each other so state stays readable. */
const STATE_TOKENS = ["success", "warning", "error", "permission", "accent"] as const;

describe("built-in theme registry", () => {
	test("registers all eleven themes, addressable by name", () => {
		expect(ALL).toHaveLength(11);
		expect(BUILT_IN_THEME_NAMES).toHaveLength(11);
		for (const name of BUILT_IN_THEME_NAMES) {
			expect(resolveBuiltInTheme(name)?.name).toBe(name);
		}
	});

	test("includes the dynamic 2027 New Year theme", () => {
		expect(BUILT_IN_THEME_NAMES).toContain("2027元旦");
		expect(resolveBuiltInTheme("2027元旦")?.marks.pending).toBe("✦");
	});

	test("no theme claims the reserved auto name", () => {
		expect(BUILT_IN_THEME_NAMES).not.toContain(AUTO_THEME_NAME);
		expect(resolveBuiltInTheme(AUTO_THEME_NAME)).toBeUndefined();
	});

	test("resolveBuiltInTheme misses report undefined rather than a default", () => {
		expect(resolveBuiltInTheme("nope")).toBeUndefined();
		expect(resolveBuiltInTheme(undefined)).toBeUndefined();
	});

	test("the default theme is one of the registered themes", () => {
		expect(BUILT_IN_THEMES.get(DEFAULT_THEME.name)).toBe(DEFAULT_THEME);
	});

	test("themeForAppearance maps each background to a theme designed for it", () => {
		expect(themeForAppearance("dark").appearance).toBe("dark");
		expect(themeForAppearance("light").appearance).toBe("light");
	});
});

describe("token completeness", () => {
	// A derived theme that forgot a token would render an undefined color, which
	// Ink silently ignores — so the shape is asserted rather than eyeballed.
	test("every theme defines every token in the contract", () => {
		const expected = Object.keys(DARK_THEME).sort();
		expect(expected).toEqual([...THEME_TOKEN_KEYS].sort());
		for (const theme of ALL) {
			expect(Object.keys(theme).sort()).toEqual(expected);
		}
	});

	test("every color token is a non-empty string", () => {
		for (const theme of ALL) {
			for (const key of THEME_TOKEN_KEYS) {
				// The grouped tokens are objects/arrays; they get their own assertions.
				if (key === "marks" || key === "bold" || key === "syntax" || key === "agentTags") continue;
				const value = theme[key];
				expect(typeof value).toBe("string");
				expect((value as string).trim()).not.toBe("");
			}
		}
	});

	test("every theme carries a non-empty agent tag palette", () => {
		for (const theme of ALL) {
			expect(Array.isArray(theme.agentTags)).toBe(true);
			expect(theme.agentTags.length).toBeGreaterThanOrEqual(2);
			for (const color of theme.agentTags) {
				expect(typeof color, theme.name).toBe("string");
				expect(color.trim()).not.toBe("");
			}
		}
	});

	test("agentTagColor falls back to agent when the palette is missing or empty", () => {
		const missing = { ...DARK_THEME, agentTags: undefined } as unknown as Theme;
		expect(agentTagColor(missing, 3)).toBe(DARK_THEME.agent);
		expect(agentTagColor(deriveTheme(DARK_THEME, { agentTags: [] }), 3)).toBe(DARK_THEME.agent);
		expect(agentTagColor(DARK_THEME, -1)).toBe(DARK_THEME.agentTags[DARK_THEME.agentTags.length - 1]);
	});

	test("every theme colors all five syntax token kinds", () => {
		for (const theme of ALL) {
			expect(Object.keys(theme.syntax).sort()).toEqual(["comment", "function", "keyword", "number", "string"]);
			for (const [kind, color] of Object.entries(theme.syntax)) {
				expect(typeof color, `${theme.name}.syntax.${kind}`).toBe("string");
				expect(color.trim()).not.toBe("");
			}
		}
	});

	test("every theme declares an appearance", () => {
		for (const theme of ALL) {
			expect(["dark", "light"]).toContain(theme.appearance);
		}
	});
});

describe("state legibility", () => {
	// The failure this guards against: a themed accent color that happens to
	// equal the error color, so an error message vanishes into the decoration.
	// `permission` is in the set because an approval dialog is a state the reader
	// has to pick out of the frame, not decoration.
	test("success, warning, error, permission, and accent are pairwise distinct in every theme", () => {
		for (const theme of ALL) {
			const seen = new Map<string, string>();
			for (const token of STATE_TOKENS) {
				const value = theme[token];
				expect(seen.has(value), `${theme.name}: ${token} duplicates ${seen.get(value)} (${value})`).toBe(false);
				seen.set(value, token);
			}
		}
	});

	// The agent token marks *who* is acting, and it can sit beside any of these
	// on one frame — a running subagent's row above a tool call, an ask's source
	// inside the permission dialog. A palette where it duplicates one of them
	// would be a palette where the marker vanishes into the thing it annotates.
	test("agent is distinct from every emphasis color in every theme", () => {
		const EMPHASIS = ["success", "warning", "error", "permission", "accent", "toolName"] as const;
		for (const theme of ALL) {
			for (const token of EMPHASIS) {
				expect(theme.agent, `${theme.name}: agent duplicates ${token}`).not.toBe(theme[token]);
			}
		}
	});

	test("every theme carries all six marks, non-empty", () => {
		for (const theme of ALL) {
			expect(Object.keys(theme.marks).sort()).toEqual([
				"error",
				"pending",
				"selected",
				"success",
				"tableColumn",
				"warning",
			]);
			for (const [key, mark] of Object.entries(theme.marks)) {
				expect(typeof mark, `${theme.name}.marks.${key}`).toBe("string");
				expect(mark.trim()).not.toBe("");
			}
		}
	});

	test("every theme carries all three bold flags as booleans", () => {
		for (const theme of ALL) {
			expect(Object.keys(theme.bold).sort()).toEqual(["error", "success", "warning"]);
			for (const [key, flag] of Object.entries(theme.bold)) {
				expect(typeof flag, `${theme.name}.bold.${key}`).toBe("boolean");
			}
		}
	});

	test("high-contrast themes bold every state", () => {
		for (const theme of ALL.filter((t) => t.name.startsWith("high-contrast"))) {
			expect(theme.bold).toEqual({ error: true, warning: true, success: true });
		}
	});

	// Same failure mode as the state tokens: a theme where strings and comments
	// share a color turns a commented-out string literal into one flat block.
	test("the five syntax colors are pairwise distinct in every theme", () => {
		for (const theme of ALL) {
			const seen = new Map<string, string>();
			for (const [kind, color] of Object.entries(theme.syntax)) {
				expect(seen.has(color), `${theme.name}: syntax.${kind} duplicates ${seen.get(color)} (${color})`).toBe(false);
				seen.set(color, kind);
			}
		}
	});
});

describe("deriveTheme", () => {
	test("carries over untouched tokens", () => {
		const derived = deriveTheme(DARK_THEME, { error: "#ff0000" });
		expect(derived.error).toBe("#ff0000");
		expect(derived.text).toBe(DARK_THEME.text);
		expect(derived.toolBorder).toBe(DARK_THEME.toolBorder);
	});

	test("merges marks per key instead of replacing the group", () => {
		const derived = deriveTheme(DARK_THEME, { marks: { error: "!!" } });
		expect(derived.marks.error).toBe("!!");
		expect(derived.marks.success).toBe(DARK_THEME.marks.success);
		expect(derived.marks.warning).toBe(DARK_THEME.marks.warning);
		expect(derived.marks.pending).toBe(DARK_THEME.marks.pending);
		expect(derived.marks.selected).toBe(DARK_THEME.marks.selected);
	});

	test("merges bold per key instead of replacing the group", () => {
		const derived = deriveTheme(DARK_THEME, { bold: { warning: true } });
		expect(derived.bold.warning).toBe(true);
		expect(derived.bold.error).toBe(DARK_THEME.bold.error);
		expect(derived.bold.success).toBe(DARK_THEME.bold.success);
	});

	test("merges syntax per key instead of replacing the group", () => {
		const derived = deriveTheme(DARK_THEME, { syntax: { keyword: "#abcdef" } });
		expect(derived.syntax.keyword).toBe("#abcdef");
		expect(derived.syntax.string).toBe(DARK_THEME.syntax.string);
		expect(derived.syntax.comment).toBe(DARK_THEME.syntax.comment);
		expect(derived.syntax.number).toBe(DARK_THEME.syntax.number);
		expect(derived.syntax.function).toBe(DARK_THEME.syntax.function);
	});

	test("does not mutate the base theme", () => {
		const before = structuredClone(DARK_THEME) as Theme;
		deriveTheme(DARK_THEME, {
			error: "#000000",
			marks: { error: "x" },
			bold: { success: true },
			syntax: { keyword: "#000000" },
		});
		expect(DARK_THEME).toEqual(before);
	});
});

describe("text contrast", () => {
	// Approximate xterm named colors (base and bright slots). Explicit hex values
	// are used directly. The dark themes are measured against a near-black canvas
	// and the light themes against white, so a dim named "blue" or "magenta"
	// cannot slip back in as body text.
	const NAMED: Record<string, string> = {
		black: "#000000",
		red: "#800000",
		green: "#008000",
		yellow: "#808000",
		blue: "#000080",
		magenta: "#800080",
		cyan: "#008080",
		white: "#c0c0c0",
		gray: "#808080",
		grey: "#808080",
		redBright: "#ff5555",
		greenBright: "#55ff55",
		yellowBright: "#ffff55",
		blueBright: "#5555ff",
		magentaBright: "#ff55ff",
		cyanBright: "#55ffff",
		whiteBright: "#ffffff",
	};
	const toRgb = (value: string): [number, number, number] | null => {
		const hex = NAMED[value] ?? value;
		const match = /^#([0-9a-f]{6})$/i.exec(hex);
		if (!match) return null;
		const digits = match[1] ?? "";
		return [parseInt(digits.slice(0, 2), 16), parseInt(digits.slice(2, 4), 16), parseInt(digits.slice(4, 6), 16)];
	};
	const luminance = ([r, g, b]: [number, number, number]): number => {
		const channel = (value: number) => {
			const normalized = value / 255;
			return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
		};
		return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
	};
	const contrast = (a: [number, number, number], b: [number, number, number]): number => {
		const l1 = luminance(a);
		const l2 = luminance(b);
		return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
	};
	const canvas: [number, number, number] = [11, 14, 20];
	const paper: [number, number, number] = [255, 255, 255];
	const TEXT_TOKENS = [
		"text",
		"textMuted",
		"userInput",
		"thinking",
		"toolName",
		"toolArgs",
		"toolOutput",
		"success",
		"warning",
		"error",
		"permission",
		"pending",
		"agent",
		"accent",
		"selection",
		"codeText",
		"tableHeader",
		"path",
		"link",
	] as const;
	const MIN_CONTRAST = 4.5;

	test("every readable text token meets 4.5:1 contrast on its canvas", () => {
		for (const theme of ALL) {
			const background = theme.appearance === "light" ? paper : canvas;
			const check = (name: string, value: string) => {
				const rgb = toRgb(value);
				expect(rgb, `${theme.name}.${name}: unparseable color ${value}`).not.toBeNull();
				if (!rgb) return;
				expect(contrast(rgb, background), `${theme.name}.${name} (${value})`).toBeGreaterThanOrEqual(MIN_CONTRAST);
			};
			for (const token of TEXT_TOKENS) check(token, theme[token]);
			for (const [kind, color] of Object.entries(theme.syntax)) check(`syntax.${kind}`, color);
		}
	});
});
