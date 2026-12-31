import { afterEach, describe, expect, test } from "bun:test";
import { rangeName } from "../src/components/ActivityPanel.tsx";
import { queuedHint } from "../src/components/QueuedMessages.tsx";
import { helpPanelData } from "../src/help-panel.ts";
import {
	catalogParityIssues,
	getLocale,
	languagePromptName,
	normalizeLocale,
	parseCatalogYaml,
	resetTranslationDiagnostics,
	resolveLocale,
	setLocale,
	subscribeLocale,
	t,
	tn,
	tr,
	translateCommandDescription,
	translationDiagnostics,
} from "../src/i18n.ts";
import { permissionOptions } from "../src/permission-options.ts";
import { hintLine } from "../src/shortcuts.ts";

afterEach(() => {
	setLocale("en");
	resetTranslationDiagnostics();
});

describe("locale catalogs", () => {
	test("YAML catalogs parse cleanly and stay in parity", () => {
		expect(translationDiagnostics().issues).toEqual([]);
		expect(catalogParityIssues()).toEqual([]);
	});

	test("malformed YAML and non-string values are reported instead of throwing", () => {
		const malformed = parseCatalogYaml("app: [unterminated", "zh-CN");
		expect(malformed.issues.length).toBeGreaterThan(0);
		expect(malformed.messages).toEqual({});
		const badValues = parseCatalogYaml('app:\n  count: 3\n  empty: ""\n  ok: "value"\n', "en");
		expect(badValues.messages).toEqual({ "app.ok": "value" });
		expect(badValues.issues.map((issue) => issue.message).join("\n")).toContain("app.count");
		expect(badValues.issues.map((issue) => issue.message).join("\n")).toContain("app.empty");
	});
});

describe("locale resolution", () => {
	test("accepts common aliases and ignores encoding suffixes", () => {
		for (const input of ["zh", "zh-CN", "zh_CN", "zh_CN.UTF-8", "zh-Hans", "Chinese", "中文", "简体中文", "普通话"]) {
			expect(resolveLocale(input), input).toBe("zh-CN");
		}
		for (const input of ["en", "en-US", "en_GB.UTF-8", "English", "英语"]) {
			expect(resolveLocale(input), input).toBe("en");
		}
		expect(resolveLocale("Japanese")).toBeUndefined();
		expect(resolveLocale("")).toBeUndefined();
		expect(normalizeLocale("fr")).toBe("en");
	});

	test("setLocale notifies subscribers and can switch back", () => {
		let calls = 0;
		const unsubscribe = subscribeLocale(() => calls++);
		expect(setLocale("zh-CN")).toBe("zh-CN");
		expect(getLocale()).toBe("zh-CN");
		expect(setLocale("zh-CN")).toBe("zh-CN");
		expect(calls).toBe(1);
		expect(setLocale("en")).toBe("en");
		expect(calls).toBe(2);
		unsubscribe();
	});

	test("prompt language names keep arbitrary values and expand locale tags", () => {
		expect(languagePromptName("Chinese")).toBe("Chinese");
		expect(languagePromptName("Japanese")).toBe("Japanese");
		expect(languagePromptName("zh-CN")).toBe("Simplified Chinese");
		expect(languagePromptName("zh_CN")).toBe("Simplified Chinese");
		expect(languagePromptName("en")).toBe("English");
	});
});

describe("translation lookup", () => {
	test("interpolates named variables and leaves unknown placeholders intact", () => {
		expect(t("tui.permission.allow", { tool: "Bash" })).toBe("Allow Bash?");
		expect(t("tui.permission.allow")).toBe("Allow {tool}?");
		setLocale("zh-CN");
		expect(t("tui.permission.allow", { tool: "Bash" })).toBe("允许 Bash？");
		expect(t("app.language.notSaved", { label: "简体中文", code: "zh-CN", shadowed: "", error: "disk full" })).toBe(
			"当前语言：简体中文（zh-CN）（未保存：disk full）",
		);
	});

	test("falls back to English, then a caller fallback, then the key and records misses", () => {
		setLocale("zh-CN");
		expect(tr("missing.key", "Fallback text")).toBe("Fallback text");
		expect(t("missing.key")).toBe("missing.key");
		expect(translationDiagnostics().missingKeys).toContain("missing.key");
		resetTranslationDiagnostics();
		expect(translationDiagnostics().missingKeys).toEqual([]);
	});

	test("plural selection uses one/other forms per locale", () => {
		expect(tn("tui.help.summary_commands", 1, { count: 1 })).toBe("1 command · Tab completes · ? shortcuts");
		expect(tn("tui.help.summary_commands", 2, { count: 2 })).toBe("2 commands · Tab completes · ? shortcuts");
		setLocale("zh-CN");
		expect(tn("tui.help.summary_commands", 1, { count: 1 })).toBe("1 条命令 · Tab 补全 · ? 快捷键");
		expect(tn("tui.help.summary_commands", 2, { count: 2 })).toBe("2 条命令 · Tab 补全 · ? 快捷键");
	});
});

describe("localized UI surfaces", () => {
	test("command descriptions translate while command names and usage stay English", () => {
		expect(translateCommandDescription("/model", "Switch model: /model [provider/id]")).toBe(
			"Switch model: /model [provider/id]",
		);
		setLocale("zh-CN");
		expect(translateCommandDescription("/model", "Switch model: /model [provider/id]")).toBe(
			"切换模型: /model [provider/id]",
		);
		const panel = helpPanelData([["/model", "Switch model: /model [provider/id]"]], "none");
		expect(panel.groups.find((group) => group.commands.some((command) => command.name === "/model"))?.title).toBe(
			"模型与权限",
		);
		const model = panel.groups.flatMap((group) => group.commands).find((command) => command.name === "/model");
		expect(model?.description).toBe("切换模型");
		expect(model?.usage).toBe("[provider/id]");
		expect(panel.groups.flatMap((group) => group.commands).some((command) => command.name === "/help")).toBe(true);
	});

	test("newly covered activity, queued, wheel, status and prompt strings localize without changing English", () => {
		expect(t("tui.activity.streakLongestNote", { range: rangeName("30d") })).toBe("in the last 30 days");
		expect(queuedHint(true)).toBe("Enter steer · Esc interrupt & send");
		expect(queuedHint(true, true)).toBe("Enter steer · Esc interrupt");
		setLocale("zh-CN");
		expect(t("tui.activity.streakLongestNote", { range: rangeName("30d") })).toBe("范围：最近 30 天");
		expect(queuedHint(true)).toBe("Enter 引导 · Esc 中断并发送");
		expect(queuedHint(true, true)).toBe("Enter 引导 · Esc 中断");
		expect(t("tui.commandWheel.title")).toBe("命令");
		expect(t("tui.commandWheel.empty")).toBe("没有命令或短语");
		expect(t("tui.commandWheel.footer")).toContain("Esc 关闭");
		expect(t("tui.prompt.noMatchingCommands")).toBe("没有匹配的命令");
		expect(t("tui.prompt.fileListFailed")).toBe("无法列出文件");
		expect(t("tui.prompt.suggestionFooter")).toBe("↑↓ 选择 · Enter 运行 · Esc 关闭");
		expect(t("tui.prompt.fileFooter")).toBe("↑↓ 选择 · Tab 补全 · Esc 关闭");
		expect(t("tui.status.retryingCountdown", { attempt: 2, seconds: 5 })).toBe("正在重试第 2 次 · 5 秒");
		expect(t("tui.status.escToCancel")).toBe("Esc 取消");
	});

	test("prompt hints and permission choices localize", () => {
		setLocale("zh-CN");
		expect(hintLine(120, { editor: "none", vimMode: "insert" })).toContain("Enter 发送");
		expect(hintLine(120, { editor: "none", vimMode: "insert" })).toContain("? 快捷键");
		const options = permissionOptions("Bash", { command: "git status" }, "/work");
		expect(options[0]?.label).toBe("允许，仅此一次");
		expect(options[1]?.label).toBe("允许，并且本会话不再询问 针对以 `git ` 开头的命令");
	});
});
