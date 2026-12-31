/**
 * Third-party theme files: what loads, what is reported, and what a bad file is
 * not allowed to do — namely, stop the REPL from starting or take other themes
 * down with it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appearanceFromEnvironment, BUILT_IN_THEME_NAMES, DARK_THEME, LIGHT_THEME } from "@labunbun/tui";
import {
	cachedAppearance,
	loadThemeFiles,
	persistThemeChoice,
	resetAppearanceCache,
	resolveTheme,
	selectableThemeNames,
	ThemeFileSchema,
	themeFromFile,
} from "../src/theme-file.ts";

/** A home and cwd pair with themes directories ready to write into. */
function makeDirs() {
	const root = mkdtempSync(join(tmpdir(), "lbb-theme-"));
	const home = join(root, "home");
	const cwd = join(root, "project");
	const userThemes = join(home, ".labunbun", "themes");
	const projectThemes = join(cwd, ".labunbun", "themes");
	mkdirSync(userThemes, { recursive: true });
	mkdirSync(projectThemes, { recursive: true });
	return { root, home, cwd, userThemes, projectThemes };
}

/** U+FEFF: the mark a Windows editor puts in front of a UTF-8 file. */
const BOM = String.fromCharCode(0xfeff);

function writeTheme(dir: string, file: string, body: unknown): void {
	writeFileSync(join(dir, file), typeof body === "string" ? body : JSON.stringify(body));
}

describe("themeFromFile", () => {
	test("fills every unset token from the extended theme", () => {
		const parsed = ThemeFileSchema.parse({
			name: "mine",
			extends: "dark",
			tokens: { error: "#ff00ff", accent: "#00ffff", codeText: "#888888" },
		});
		const { theme, problems } = themeFromFile(parsed, "mine.json");
		expect(problems).toEqual([]);
		expect(theme?.error).toBe("#ff00ff");
		expect(theme?.accent).toBe("#00ffff");
		expect(theme?.codeText).toBe("#888888");
		// Everything else is the base theme, which is the entire point of extends.
		for (const key of ["text", "textMuted", "toolBorder", "diffAdded", "path", "border"] as const) {
			expect(theme?.[key]).toBe(DARK_THEME[key]);
		}
		expect(theme?.marks).toEqual(DARK_THEME.marks);
	});

	// The tokens that used to alias another one are gone from the contract, and a
	// file that still writes them is told so rather than being quietly ignored.
	test("a file setting a token the contract dropped is reported", () => {
		const parsed = ThemeFileSchema.parse({ name: "mine", tokens: { cursor: "#ff0000", primary: "#00ff00" } });
		const { theme, problems } = themeFromFile(parsed, "mine.json");
		expect(problems).toEqual(['mine.json: unknown token "cursor"', 'mine.json: unknown token "primary"']);
		expect(theme?.accent).toBe(DARK_THEME.accent);
	});

	test("appearance picks the base theme when extends is omitted", () => {
		const dark = themeFromFile(ThemeFileSchema.parse({ name: "d" }), "d.json");
		const light = themeFromFile(ThemeFileSchema.parse({ name: "l", appearance: "light" }), "l.json");
		expect(dark.theme?.text).toBe(DARK_THEME.text);
		expect(dark.theme?.appearance).toBe("dark");
		expect(light.theme?.text).toBe(LIGHT_THEME.text);
		expect(light.theme?.appearance).toBe("light");
	});

	test("merges marks per key, keeping the ones the file left alone", () => {
		const parsed = ThemeFileSchema.parse({ name: "mine", tokens: { marks: { error: "XX" } } });
		const { theme, problems } = themeFromFile(parsed, "mine.json");
		expect(problems).toEqual([]);
		expect(theme?.marks.error).toBe("XX");
		expect(theme?.marks.success).toBe(DARK_THEME.marks.success);
	});

	test("rejects the reserved auto name", () => {
		const { theme, problems } = themeFromFile(ThemeFileSchema.parse({ name: "auto" }), "auto.json");
		expect(theme).toBeUndefined();
		expect(problems.join("\n")).toContain("reserved");
	});

	test("rejects an extends that names no built-in theme", () => {
		const parsed = ThemeFileSchema.parse({ name: "mine", extends: "nonexistent" });
		const { theme, problems } = themeFromFile(parsed, "mine.json");
		expect(theme).toBeUndefined();
		expect(problems.join("\n")).toContain("nonexistent");
	});

	// A misspelled token is the most common mistake in a hand-written theme and
	// has no visible effect, so it is reported while the rest of the file loads.
	test("reports an unknown token but keeps the valid ones", () => {
		const parsed = ThemeFileSchema.parse({ name: "mine", tokens: { errorColor: "#ff0000", error: "#00ff00" } });
		const { theme, problems } = themeFromFile(parsed, "mine.json");
		expect(problems.join("\n")).toContain("errorColor");
		expect(theme?.error).toBe("#00ff00");
	});

	test("accepts an agentTags palette and rejects malformed palettes", () => {
		const parsed = ThemeFileSchema.parse({
			name: "mine",
			tokens: { agentTags: ["#ff0000", "#00ff00"] },
		});
		const { theme, problems } = themeFromFile(parsed, "mine.json");
		expect(problems).toEqual([]);
		expect(theme?.agentTags).toEqual(["#ff0000", "#00ff00"]);

		const bad = ThemeFileSchema.parse({
			name: "mine",
			tokens: { agentTags: ["#ff0000", ""] },
		});
		const rejected = themeFromFile(bad, "mine.json");
		expect(rejected.problems).toEqual(['mine.json: token "agentTags" must be a non-empty list of non-empty strings']);
		expect(rejected.theme?.agentTags).toEqual(DARK_THEME.agentTags);
	});

	test("reports a token given the wrong type instead of passing it through", () => {
		const parsed = ThemeFileSchema.parse({ name: "mine", tokens: { error: 42, text: "", marks: "nope" } });
		const { theme, problems } = themeFromFile(parsed, "mine.json");
		expect(problems).toHaveLength(3);
		expect(theme?.error).toBe(DARK_THEME.error);
		expect(theme?.text).toBe(DARK_THEME.text);
		expect(theme?.marks).toEqual(DARK_THEME.marks);
	});

	test("reports identity keys placed inside tokens", () => {
		const parsed = ThemeFileSchema.parse({ name: "mine", tokens: { name: "other", appearance: "light" } });
		const { theme, problems } = themeFromFile(parsed, "mine.json");
		expect(problems).toHaveLength(2);
		expect(problems.join("\n")).toContain("top level");
		expect(theme?.name).toBe("mine");
	});

	// `syntax` is a group like marks and bold, not a color: a file that sets it
	// used to be told it "must be a non-empty string".
	test("a file can set the syntax group", () => {
		const parsed = ThemeFileSchema.parse({
			name: "mine",
			tokens: { syntax: { keyword: "#ff0000", comment: "#888888" } },
		});
		const { theme, problems } = themeFromFile(parsed, "mine.json");
		expect(problems).toEqual([]);
		expect(theme?.syntax.keyword).toBe("#ff0000");
		expect(theme?.syntax.comment).toBe("#888888");
		// Merged per key: the classes it did not name keep the base's colors.
		expect(theme?.syntax.number).toBe(DARK_THEME.syntax.number);
	});

	test("reports a group member of the wrong type, keeping the others", () => {
		const parsed = ThemeFileSchema.parse({
			name: "mine",
			tokens: { marks: { error: 7, success: "OK" }, bold: { warning: "yes" }, syntax: { keyword: "" } },
		});
		const { theme, problems } = themeFromFile(parsed, "mine.json");
		expect(problems).toEqual([
			'mine.json: token "marks.error" must be a non-empty string',
			'mine.json: token "bold.warning" must be true or false',
			'mine.json: token "syntax.keyword" must be a non-empty string',
		]);
		expect(theme?.marks.error).toBe(DARK_THEME.marks.error);
		expect(theme?.bold.warning).toBe(DARK_THEME.bold.warning);
		expect(theme?.marks.success).toBe("OK");
	});

	// A typo inside a group is the same silent failure as a typo at the top
	// level, and takes the same route out: named, and skipped.
	test("reports a group member the contract does not have", () => {
		const parsed = ThemeFileSchema.parse({ name: "mine", tokens: { marks: { sucess: "✓", toString: "x" } } });
		const { theme, problems } = themeFromFile(parsed, "mine.json");
		expect(problems).toHaveLength(2);
		expect(problems.join("\n")).toContain("sucess");
		expect(problems.join("\n")).toContain("toString");
		expect(theme?.marks).toEqual(DARK_THEME.marks);
	});

	// The file's own appearance is what `auto` matches on, so a theme derived
	// from the light built-in is light — stating nothing is not stating "dark".
	test("a file that states no appearance takes the one it extends", () => {
		const { theme, problems } = themeFromFile(ThemeFileSchema.parse({ name: "mine", extends: "light" }), "mine.json");
		expect(problems).toEqual([]);
		expect(theme?.appearance).toBe("light");
		expect(theme?.text).toBe(LIGHT_THEME.text);
	});

	test("a stated appearance still wins over the extended theme's", () => {
		const { theme } = themeFromFile(
			ThemeFileSchema.parse({ name: "mine", extends: "dark", appearance: "light" }),
			"mine.json",
		);
		expect(theme?.appearance).toBe("light");
		expect(theme?.text).toBe(DARK_THEME.text);
	});
});

describe("loadThemeFiles", () => {
	test("returns nothing and no problems when no themes directories exist", () => {
		const root = mkdtempSync(join(tmpdir(), "lbb-theme-empty-"));
		const loaded = loadThemeFiles(join(root, "project"), join(root, "home"));
		expect(loaded.themes.size).toBe(0);
		expect(loaded.problems).toEqual([]);
	});

	test("loads themes from both scopes", () => {
		const { home, cwd, userThemes, projectThemes } = makeDirs();
		writeTheme(userThemes, "ocean.json", { name: "ocean", tokens: { accent: "#0000ff" } });
		writeTheme(projectThemes, "forest.json", { name: "forest", tokens: { accent: "#00ff00" } });
		const loaded = loadThemeFiles(cwd, home);
		expect([...loaded.themes.keys()].sort()).toEqual(["forest", "ocean"]);
		expect(loaded.problems).toEqual([]);
	});

	test("a project theme overrides a user theme of the same name", () => {
		const { home, cwd, userThemes, projectThemes } = makeDirs();
		writeTheme(userThemes, "shared.json", { name: "shared", tokens: { accent: "#111111" } });
		writeTheme(projectThemes, "shared.json", { name: "shared", tokens: { accent: "#222222" } });
		const loaded = loadThemeFiles(cwd, home);
		expect(loaded.themes.size).toBe(1);
		expect(loaded.themes.get("shared")?.accent).toBe("#222222");
	});

	test("ignores files that are not .json", () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "notes.txt", "not a theme");
		writeTheme(userThemes, "ok.json", { name: "ok" });
		const loaded = loadThemeFiles(cwd, home);
		expect([...loaded.themes.keys()]).toEqual(["ok"]);
		expect(loaded.problems).toEqual([]);
	});

	// The load path must not throw: a broken theme file cannot be allowed to
	// stop the REPL from starting.
	test("unparseable JSON is reported without throwing and without taking other files down", () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "broken.json", "{ not json");
		writeTheme(userThemes, "good.json", { name: "good", tokens: { accent: "#333333" } });
		const loaded = loadThemeFiles(cwd, home);
		expect([...loaded.themes.keys()]).toEqual(["good"]);
		expect(loaded.problems).toHaveLength(1);
		expect(loaded.problems[0]).toContain("broken.json");
	});

	test("a file failing schema validation is reported, naming the path", () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "nameless.json", { tokens: { accent: "#444444" } });
		writeTheme(userThemes, "good.json", { name: "good" });
		const loaded = loadThemeFiles(cwd, home);
		expect([...loaded.themes.keys()]).toEqual(["good"]);
		expect(loaded.problems).toHaveLength(1);
		expect(loaded.problems[0]).toContain("nameless.json");
	});

	test("an unknown extends is reported and only that theme is dropped", () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "orphan.json", { name: "orphan", extends: "ghost" });
		writeTheme(userThemes, "good.json", { name: "good" });
		const loaded = loadThemeFiles(cwd, home);
		expect([...loaded.themes.keys()]).toEqual(["good"]);
		expect(loaded.problems.join("\n")).toContain("ghost");
	});

	test("problems from both scopes are collected together", () => {
		const { home, cwd, userThemes, projectThemes } = makeDirs();
		writeTheme(userThemes, "a.json", "{{{");
		writeTheme(projectThemes, "b.json", { name: "b", tokens: { bogusToken: "#555555" } });
		const loaded = loadThemeFiles(cwd, home);
		expect(loaded.problems).toHaveLength(2);
		expect(loaded.themes.has("b")).toBe(true);
	});

	test("a theme file can extend a built-in variant, not just the base themes", () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "hc.json", { name: "hc", extends: "high-contrast-dark", tokens: { accent: "#ff00ff" } });
		const loaded = loadThemeFiles(cwd, home);
		expect(loaded.themes.get("hc")?.bold).toEqual({ error: true, warning: true, success: true });
		expect(loaded.themes.get("hc")?.accent).toBe("#ff00ff");
	});
});

/**
 * Files that are unusual rather than wrong.
 *
 * The load path reads files people wrote by hand, with the editors and shells
 * that are on their machines — so what arrives is not always what an author
 * imagined. Each of these used to be reported as a problem, or is one today.
 */
describe("theme files that are merely strange", () => {
	test("a file saved with a byte-order mark loads instead of being refused", () => {
		// What Windows editors and PowerShell's `Set-Content` write by default. The
		// mark is not JSON, so JSON.parse names it "Unexpected token" at position 0
		// — a report about the parser, in a file whose whole point is to say what
		// is wrong with the file.
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "bom.json", `${BOM}${JSON.stringify({ name: "bommed", tokens: { accent: "#123456" } })}`);
		const loaded = loadThemeFiles(cwd, home);
		expect(loaded.problems).toEqual([]);
		expect(loaded.themes.get("bommed")?.accent).toBe("#123456");
	});

	// Reported rather than resolved quietly: a theme that extends another theme
	// file is a reasonable thing to try, and the message is the only thing that
	// says the base name has to be a built-in.
	test("extends names a built-in, not another theme file", () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "base.json", { name: "base", tokens: { accent: "#010203" } });
		writeTheme(userThemes, "child.json", { name: "child", extends: "base", tokens: { text: "#040506" } });
		const loaded = loadThemeFiles(cwd, home);
		expect(loaded.themes.has("child")).toBe(false);
		expect(loaded.themes.has("base")).toBe(true);
		expect(loaded.problems.join("\n")).toContain('extends unknown theme "base"');
	});
});

describe("selectableThemeNames", () => {
	// Order is part of the contract: the built-ins are what `/theme` opens on and
	// what the unknown-name message lists first, so a set that reordered them
	// would be a visible change to both.
	test("lists the built-ins in order, then the names only a file has", () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "ocean.json", { name: "ocean" });
		expect(selectableThemeNames(loadThemeFiles(cwd, home))).toEqual([...BUILT_IN_THEME_NAMES, "ocean"]);
	});

	// A file may legitimately be named after a built-in — it wins, and that is
	// what shadowing means. What it must not do is put a second row in the list
	// that resolves to the same theme as the first.
	test("a file named after a built-in takes that one row, not a second one", () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "dark.json", { name: "dark", tokens: { accent: "#c0ffee" } });
		const names = selectableThemeNames(loadThemeFiles(cwd, home));
		expect(names).toEqual([...BUILT_IN_THEME_NAMES]);
		expect(names.filter((name) => name === "dark")).toHaveLength(1);
	});
});

describe("resolveTheme", () => {
	test("no configured name resolves the default and still lists what is available", async () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "mine.json", { name: "mine" });
		const resolved = await resolveTheme(undefined, cwd, home);
		expect(resolved.theme).toBe(DARK_THEME);
		expect(resolved.available).toContain("mine");
		expect(resolved.available).toContain("dark");
		expect(resolved.problems).toEqual([]);
	});

	test("resolves a built-in theme by name", async () => {
		const { home, cwd } = makeDirs();
		const resolved = await resolveTheme("light", cwd, home);
		expect(resolved.theme).toBe(LIGHT_THEME);
	});

	test("a theme file wins over a built-in of the same name", async () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "dark.json", { name: "dark", tokens: { accent: "#c0ffee" } });
		const resolved = await resolveTheme("dark", cwd, home);
		expect(resolved.theme.accent).toBe("#c0ffee");
	});

	// Falling back rather than failing: an unresolved name should not stop
	// startup, but it must be visible in /doctor.
	test("an unknown name falls back to the default and reports the miss", async () => {
		const { home, cwd } = makeDirs();
		const resolved = await resolveTheme("ghost", cwd, home);
		expect(resolved.theme).toBe(DARK_THEME);
		expect(resolved.problems.join("\n")).toContain("ghost");
	});

	test("theme-file problems reach the caller alongside a resolved theme", async () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "broken.json", "nope");
		const resolved = await resolveTheme("light", cwd, home);
		expect(resolved.theme).toBe(LIGHT_THEME);
		expect(resolved.problems).toHaveLength(1);
	});

	test("auto resolves to a built-in theme without a terminal to probe", async () => {
		const { home, cwd } = makeDirs();
		const resolved = await resolveTheme("auto", cwd, home);
		// No TTY here, so detection declines to probe and returns dark.
		expect(resolved.theme).toBe(DARK_THEME);
	});

	// Every test below leans on the same fact as the one above: with no terminal
	// to probe, `auto` means dark.

	test("auto prefers a theme file written for the detected background", async () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "midnight.json", { name: "midnight", appearance: "dark", tokens: { accent: "#0a0b0c" } });
		const resolved = await resolveTheme("auto", cwd, home);
		expect(resolved.theme.name).toBe("midnight");
		// The choice stays `auto`: what is on screen is a theme file, but what the
		// user asked for — and what gets written back — is still detection.
		expect(resolved.choice).toBe("auto");
	});

	test("auto does not take a theme file written for the other background", async () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "day.json", { name: "day", appearance: "light" });
		const resolved = await resolveTheme("auto", cwd, home);
		expect(resolved.theme).toBe(DARK_THEME);
	});

	test("auto takes the project's theme file over the user's", async () => {
		const { home, cwd, userThemes, projectThemes } = makeDirs();
		writeTheme(userThemes, "a-user.json", { name: "user-dark", appearance: "dark" });
		writeTheme(projectThemes, "b-project.json", { name: "project-dark", appearance: "dark" });
		// Last one loaded wins, the same rule the loader applies everywhere else:
		// sorted within a directory, project after user.
		const resolved = await resolveTheme("auto", cwd, home);
		expect(resolved.theme.name).toBe("project-dark");
	});

	test("a theme file claiming a built-in's name is shadowing it, not replacing it twice", async () => {
		const { home, cwd, userThemes } = makeDirs();
		writeTheme(userThemes, "dark.json", { name: "dark", tokens: { accent: "#c0ffee" } });
		const resolved = await resolveTheme("dark", cwd, home);
		expect(resolved.theme.accent).toBe("#c0ffee");
		expect(resolved.available.filter((name) => name === "dark")).toHaveLength(1);
	});
});

/**
 * `auto` and the terminal: who is allowed to ask, and what a caller that may
 * not ask gets instead.
 *
 * The probe is the one thing on this path that touches stdin — it stands the
 * REPL's readers down for its timeout window — so the `/theme` picker's open
 * path must resolve every row, `auto` included, without one. These tests pin
 * that with the input trace as the witness: `detectAppearance` writes a
 * `probe.enter` line the moment it is called, before it decides anything, so
 * "no probe line in the file" is evidence about the whole call and not about
 * the terminal state the test happened to run under.
 */
describe("resolveTheme probing", () => {
	const originalColorFgBg = process.env.COLORFGBG;

	beforeEach(() => {
		// The guarded path answers from the environment, and the tests assert the
		// dark default, so the environment is held to "unset". The probe cache is
		// module-level and shared across this file, so it is dropped too —
		// otherwise the first test to probe decides what every later one sees.
		delete process.env.COLORFGBG;
		resetAppearanceCache();
	});
	afterEach(() => {
		resetAppearanceCache();
		if (originalColorFgBg === undefined) delete process.env.COLORFGBG;
		else process.env.COLORFGBG = originalColorFgBg;
	});

	/** Trace the probe into a scratch file for the duration of one test. */
	function traced(): { path: string; log: () => string } {
		const path = join(
			tmpdir(),
			`lbb-theme-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.log`,
		);
		process.env.LBB_INPUT_TRACE = path;
		return {
			path,
			log: () => (existsSync(path) ? readFileSync(path, "utf8") : ""),
		};
	}

	test("the picker's open path resolves auto without asking the terminal", async () => {
		const { home, cwd } = makeDirs();
		const trace = traced();
		try {
			const resolved = await resolveTheme("auto", cwd, home, { allowProbe: false });
			expect(resolved.theme).toBe(DARK_THEME);
			expect(resolved.choice).toBe("auto");
			expect(trace.log()).not.toContain("probe.enter");
		} finally {
			delete process.env.LBB_INPUT_TRACE;
			rmSync(trace.path, { force: true });
		}
	});

	// The guard is only meaningful if the unguarded path still probes: a
	// resolveTheme that never asked the terminal at all would pass the test
	// above, and the second `resolveTheme` pins the cache — the probe runs once
	// per process, not once per call.
	test("resolving auto without the guard probes, and only once", async () => {
		const { home, cwd } = makeDirs();
		const trace = traced();
		try {
			await resolveTheme("auto", cwd, home);
			await resolveTheme("auto", cwd, home);
			expect(trace.log().split("probe.enter").length - 1).toBe(1);
		} finally {
			delete process.env.LBB_INPUT_TRACE;
			rmSync(trace.path, { force: true });
		}
	});

	// Concurrent is the shape the old `/theme` open path had — `Promise.all`
	// over every name, with `auto` among them — and the one the shared promise
	// exists for: two callers racing on an empty cache must wait on one probe,
	// not stand stdin down twice over. Sequential calls cannot tell `??=` from
	// `=`; this one can.
	test("concurrent resolves share one probe", async () => {
		const { home, cwd } = makeDirs();
		const trace = traced();
		try {
			await Promise.all([resolveTheme("auto", cwd, home), resolveTheme("auto", cwd, home)]);
			expect(trace.log().split("probe.enter").length - 1).toBe(1);
		} finally {
			delete process.env.LBB_INPUT_TRACE;
			rmSync(trace.path, { force: true });
		}
	});

	test("the guarded answer is not cached, so the commit that chooses auto still probes", async () => {
		const { home, cwd } = makeDirs();
		const previewed = await resolveTheme("auto", cwd, home, { allowProbe: false });
		expect(previewed.theme).toBe(DARK_THEME);
		// The preview's environment read is a guess, not a finding: caching it
		// would let the commit below skip the terminal and save the guess.
		expect(cachedAppearance()).toBeUndefined();
		const committed = await resolveTheme("auto", cwd, home);
		expect(committed.theme).toBe(DARK_THEME);
		expect(cachedAppearance()).toBe(appearanceFromEnvironment());
	});
});

describe("persistThemeChoice", () => {
	test("creates the settings file when there is none", async () => {
		const { home } = makeDirs();
		persistThemeChoice("splatoon", home);
		const written = JSON.parse(await Bun.file(join(home, ".labunbun", "settings.json")).text());
		expect(written).toEqual({ theme: "splatoon" });
	});

	test("writes the theme key and leaves every other key alone", async () => {
		const { home } = makeDirs();
		const path = join(home, ".labunbun", "settings.json");
		writeFileSync(path, JSON.stringify({ model: "anthropic/claude-sonnet-5", permissions: { allow: ["Bash"] } }));
		persistThemeChoice("spiderman", home);
		const written = JSON.parse(await Bun.file(path).text());
		expect(written).toEqual({
			model: "anthropic/claude-sonnet-5",
			permissions: { allow: ["Bash"] },
			theme: "spiderman",
		});
	});

	test("replaces an existing theme key rather than duplicating it", async () => {
		const { home } = makeDirs();
		const path = join(home, ".labunbun", "settings.json");
		writeFileSync(path, JSON.stringify({ theme: "dark", model: "x" }));
		persistThemeChoice("light", home);
		const written = JSON.parse(await Bun.file(path).text());
		expect(written).toEqual({ theme: "light", model: "x" });
	});

	// A byte-order mark is not a broken file, and refusing to write over one
	// meant `/theme` reported "not valid JSON" about a settings file that was
	// perfectly valid.
	test("updates a settings file that starts with a byte-order mark", async () => {
		const { home } = makeDirs();
		const path = join(home, ".labunbun", "settings.json");
		mkdirSync(join(home, ".labunbun"), { recursive: true });
		writeFileSync(path, `${BOM}${JSON.stringify({ model: "anthropic/claude-sonnet-5" })}`);
		persistThemeChoice("light", home);
		const written = JSON.parse(await Bun.file(path).text());
		expect(written).toEqual({ model: "anthropic/claude-sonnet-5", theme: "light" });
	});

	// Overwriting a file we cannot parse would discard whatever the user has in
	// it, so this refuses instead.
	test("refuses to overwrite a settings file that is not valid JSON, leaving it intact", async () => {
		const { home } = makeDirs();
		const path = join(home, ".labunbun", "settings.json");
		writeFileSync(path, "{ broken");
		expect(() => persistThemeChoice("light", home)).toThrow(/valid JSON/);
		expect(await Bun.file(path).text()).toBe("{ broken");
	});
});
