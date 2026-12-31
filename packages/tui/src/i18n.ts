import { useSyncExternalStore } from "react";
import enYaml from "./i18n/locales/en.yaml" with { type: "text" };
import zhYaml from "./i18n/locales/zh-CN.yaml" with { type: "text" };

export const SUPPORTED_LOCALES = ["en", "zh-CN"] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const LOCALE_LABELS: Record<Locale, string> = {
	en: "English",
	"zh-CN": "简体中文",
};

const LOCALE_ALIASES: Record<string, Locale> = {
	en: "en",
	"en-us": "en",
	"en-gb": "en",
	english: "en",
	英语: "en",
	英文: "en",
	zh: "zh-CN",
	"zh-cn": "zh-CN",
	"zh-hans": "zh-CN",
	"zh-hans-cn": "zh-CN",
	"zh-sg": "zh-CN",
	chinese: "zh-CN",
	中文: "zh-CN",
	简体中文: "zh-CN",
	汉语: "zh-CN",
	普通话: "zh-CN",
};

export interface CatalogIssue {
	locale: string;
	message: string;
}

export interface TranslationDiagnostics {
	locale: Locale;
	issues: CatalogIssue[];
	missingKeys: string[];
}

function parseBunYaml(text: string): unknown {
	const parser = (globalThis as unknown as { Bun?: { YAML?: { parse(input: string): unknown } } }).Bun?.YAML?.parse;
	if (typeof parser !== "function") throw new Error("Bun.YAML parser is unavailable");
	return parser(text);
}

function flattenCatalog(
	value: unknown,
	prefix: string,
	out: Record<string, string>,
	issues: CatalogIssue[],
	locale: string,
): void {
	if (typeof value === "string") {
		const key = prefix;
		if (key.length === 0) {
			issues.push({ locale, message: "empty translation key" });
			return;
		}
		if (value === "") {
			issues.push({ locale, message: `${key}: empty translation value` });
			return;
		}
		out[key] = value;
		return;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		issues.push({ locale, message: `${prefix || "(root)"}: expected a string or mapping` });
		return;
	}
	for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
		const next = prefix ? `${prefix}.${name}` : name;
		flattenCatalog(child, next, out, issues, locale);
	}
}

export function parseCatalogYaml(
	text: string,
	locale: string,
): { messages: Record<string, string>; issues: CatalogIssue[] } {
	const messages: Record<string, string> = {};
	const issues: CatalogIssue[] = [];
	let parsed: unknown;
	try {
		parsed = parseBunYaml(text);
	} catch (error) {
		issues.push({ locale, message: error instanceof Error ? error.message : String(error) });
		return { messages, issues };
	}
	flattenCatalog(parsed, "", messages, issues, locale);
	return { messages, issues };
}

const parsedEn = parseCatalogYaml(enYaml, "en");
const parsedZh = parseCatalogYaml(zhYaml, "zh-CN");
const catalogIssues: CatalogIssue[] = [...parsedEn.issues, ...parsedZh.issues];
const catalogs: Record<Locale, Record<string, string>> = {
	en: parsedEn.messages,
	"zh-CN": parsedZh.messages,
};

let currentLocale: Locale = "en";
const listeners = new Set<() => void>();
const missingKeys = new Set<string>();

export function resolveLocale(input: string | undefined | null): Locale | undefined {
	if (typeof input !== "string") return undefined;
	const raw = input
		.trim()
		.toLowerCase()
		.replace(/\.(utf-?8)$/i, "")
		.replace(/_.*$/, (suffix) => suffix.replace(/_/g, "-"))
		.replace(/_/g, "-");
	if (!raw) return undefined;
	return LOCALE_ALIASES[raw];
}

export function normalizeLocale(input: string | undefined | null): Locale {
	return resolveLocale(input) ?? "en";
}

export function getLocale(): Locale {
	return currentLocale;
}

export function setLocale(input: Locale | string | undefined | null): Locale {
	const next = resolveLocale(input) ?? "en";
	if (next === currentLocale) return currentLocale;
	currentLocale = next;
	for (const listener of [...listeners]) listener();
	return currentLocale;
}

export function subscribeLocale(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function hasMessage(locale: Locale, key: string): boolean {
	return Object.hasOwn(catalogs[locale], key);
}

function lookup(key: string): string | undefined {
	if (hasMessage(currentLocale, key)) return catalogs[currentLocale][key];
	if (hasMessage("en", key)) return catalogs.en[key];
	return undefined;
}

function interpolate(template: string, vars?: Record<string, string | number>): string {
	if (!vars) return template;
	return template.replace(/\{(\w+)\}/g, (match, name: string) => {
		if (!Object.hasOwn(vars, name)) return match;
		const value = vars[name];
		return value === undefined ? match : String(value);
	});
}

export function t(key: string, vars?: Record<string, string | number>): string {
	const template = lookup(key);
	if (template === undefined) {
		missingKeys.add(key);
		return key;
	}
	return interpolate(template, vars);
}

export function tr(key: string, fallback: string, vars?: Record<string, string | number>): string {
	const template = lookup(key);
	return interpolate(template ?? fallback, vars);
}

export function tn(key: string, count: number, vars?: Record<string, string | number>): string {
	const suffix = count === 1 ? "one" : "other";
	const selected = `${key}.${suffix}`;
	if (hasMessage(currentLocale, selected) || hasMessage("en", selected)) {
		return t(selected, { count, ...(vars ?? {}) });
	}
	return t(key, { count, ...(vars ?? {}) });
}

export function localeLabel(locale: Locale): string {
	return LOCALE_LABELS[locale];
}

export function supportedLocaleList(): string {
	return SUPPORTED_LOCALES.map((locale) => `${LOCALE_LABELS[locale]} (${locale})`).join(", ");
}

export function useT(): typeof t {
	useSyncExternalStore(subscribeLocale, getLocale, getLocale);
	return t;
}

export function translationDiagnostics(): TranslationDiagnostics {
	return {
		locale: currentLocale,
		issues: catalogIssues,
		missingKeys: [...missingKeys].sort(),
	};
}

export function catalogParityIssues(): string[] {
	const enKeys = Object.keys(catalogs.en);
	const zhKeys = Object.keys(catalogs["zh-CN"]);
	const missingInZh = enKeys.filter((key) => !hasMessage("zh-CN", key));
	const missingInEn = zhKeys.filter((key) => !hasMessage("en", key));
	return [
		...missingInZh.map((key) => `zh-CN missing key: ${key}`),
		...missingInEn.map((key) => `en missing key: ${key}`),
	];
}

export function resetTranslationDiagnostics(): void {
	missingKeys.clear();
}

export function catalogKeys(locale: Locale): string[] {
	return Object.keys(catalogs[locale]).sort();
}

export function languagePromptName(value: string): string {
	const raw = value.trim().toLowerCase();
	if (raw === "en" || raw === "en-us" || raw === "en-gb" || raw === "english") return "English";
	if (raw === "zh" || raw === "zh-cn" || raw === "zh-hans" || raw === "zh-hans-cn" || raw === "zh_cn") {
		return "Simplified Chinese";
	}
	return value;
}

export function translateCommandDescription(name: string, description: string): string {
	if (currentLocale === "en") return description;
	const slug = name
		.replace(/^\//, "")
		.replace(/[^a-zA-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toLowerCase();
	const key = `app.commands.${slug}.desc`;
	if (!hasMessage(currentLocale, key)) return description;
	const translated = t(key);
	if (!description.includes(`: ${name}`)) return translated;
	const usageIndex = description.indexOf(`: ${name}`);
	const usage = description.slice(usageIndex + 2);
	return `${translated}: ${usage}`;
}
