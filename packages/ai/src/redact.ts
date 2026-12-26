/**
 * Secret and credential redaction for tool results and outbound model context.
 *
 * A coding agent reads files and command output on the user's behalf. A `.env`,
 * a private key, an API token or a connection string in a log is exactly the
 * kind of thing a model may ask for without meaning to leak it, and the next
 * request would carry it to a cloud provider. The redaction layer replaces
 * those values with an explicit marker before they enter the transcript and
 * again at the provider boundary as a second line of defence.
 *
 * Patterns are deliberately high-confidence: a bare word such as `token` in
 * prose or a numeric timestamp is untouched, while a value assigned to a
 * credential-shaped name, a PEM private key block, a well-known vendor token,
 * URL userinfo/query secrets or an Authorization header is replaced.
 */

import type { AgentMessage, Context, WireTool } from "./types.ts";

const MARKER = "[REDACTED]";

/** One replacement made by {@link redactWithSummary}. */
export interface Redaction {
	kind: string;
}

export interface RedactionResult {
	text: string;
	redactions: Redaction[];
}

function isSensitiveKey(key: string): boolean {
	const separated =
		/(?:^|[_.-])(?:password|passwd|passphrase|pass|secret|token|credentials?|apikey|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth(?:orization|orization|token)?|cookie|dsn|database[_-]?url|connection[_-]?string)(?:$|[_.-])/i;
	if (separated.test(key)) return true;
	return /(?:apiKey|apikey|accessKey|privateKey|clientSecret|authToken|accessToken|refreshToken|databaseUrl|connectionString|secretKey)/i.test(
		key,
	);
}

function placeholderValue(raw: string): boolean {
	const value = raw.trim().replace(/^["']|["']$/g, "");
	if (value === "") return true;
	if (/^\[REDACTED[^\]]*\]$/.test(value)) return true;
	if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(value)) return true;
	if (/^<[^>]+>$/.test(value)) return true;
	if (/^\*+$/.test(value)) return true;
	// Code references, not literal credentials: `token = getToken()` or
	// `password = process.env.PASSWORD` in a source file stays readable.
	if (/^[A-Za-z_$][\w$]*\s*\(/.test(value)) return true;
	if (/^(?:process\.env|os\.environ|os\.getenv|import\.meta\.env|Deno\.env|env\.|config\.|this\.|self\.)/.test(value)) {
		return true;
	}
	return false;
}

function replacePattern(
	text: string,
	pattern: RegExp,
	kind: string,
	replacement: string,
	redactions: Redaction[],
): string {
	return text.replace(pattern, (matched: string, ...groups: unknown[]) => {
		const next = replacement.replace(/\$(\d+)/g, (_, index: string) => String(groups[Number(index) - 1] ?? ""));
		if (next === matched) return matched;
		redactions.push({ kind });
		return next;
	});
}

/**
 * Replace credential-shaped values in `text`, preserving the surrounding code
 * or document structure. Idempotent: running it twice changes nothing more.
 */
export function redactWithSummary(text: string): RedactionResult {
	if (text === "") return { text, redactions: [] };
	const redactions: Redaction[] = [];
	let out = text;

	// PEM private key blocks, complete or truncated at end of text. Certificates
	// and public keys are not secrets and stay.
	out = out.replace(
		/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----([\s\S]*?)(?:-----END \1-----|$)/g,
		(full, label: string) => {
			redactions.push({ kind: "private-key" });
			const end = `-----END ${label}-----`;
			return full.endsWith(end)
				? `-----BEGIN ${label}-----\n[REDACTED: private key]\n${end}`
				: `-----BEGIN ${label}-----\n[REDACTED: private key]`;
		},
	);

	// Well-known provider token formats.
	const tokenPatterns: Array<[RegExp, string, string]> = [
		[/\bsk-(?:proj-|svcacct-|admin-|ant-)?[A-Za-z0-9_-]{16,}\b/g, "api-key", "[REDACTED: api key]"],
		[/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "github-token", "[REDACTED: GitHub token]"],
		[/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "github-token", "[REDACTED: GitHub token]"],
		[/\bglpat-[A-Za-z0-9_-]{20,}\b/g, "gitlab-token", "[REDACTED: GitLab token]"],
		[/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "aws-key", "[REDACTED: AWS access key]"],
		[/\bAIza[0-9A-Za-z_-]{30,}\b/g, "google-key", "[REDACTED: Google API key]"],
		[/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "slack-token", "[REDACTED: Slack token]"],
		[/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, "stripe-key", "[REDACTED: payment key]"],
		[/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "jwt", "[REDACTED: JWT]"],
		[/\b(?:npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/g, "package-token", "[REDACTED: package token]"],
	];
	for (const [pattern, kind, marker] of tokenPatterns) {
		out = replacePattern(out, pattern, kind, marker, redactions);
	}

	// URL userinfo passwords and credential-bearing query parameters.
	out = replacePattern(
		out,
		// Schemes are short; bounding the scan keeps long identifier runs linear.
		/([a-z][a-z0-9+.-]{0,15}:\/\/[^/\s:@]+):([^/\s@]+)@/gi,
		"url-password",
		"$1:[REDACTED]@",
		redactions,
	);
	out = replacePattern(
		out,
		/([?&](?:access_token|refresh_token|id_token|api_?key|apikey|key|secret|password|passwd|pwd|token|signature|sig|auth|credential)=)[^&#\s]+/gi,
		"url-query-secret",
		"$1[REDACTED]",
		redactions,
	);

	// Authorization headers and standalone bearer tokens.
	out = replacePattern(
		out,
		/\b((?:proxy-)?authorization\s*:\s*(?:bearer|basic|token)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
		"authorization",
		"$1[REDACTED]",
		redactions,
	);
	out = replacePattern(out, /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/g, "bearer-token", "$1[REDACTED]", redactions);
	out = replacePattern(out, /\b(Cookie\s*:\s*)[^\r\n]+/gi, "cookie", "$1[REDACTED]", redactions);

	// Dotenv / shell assignments, and quoted JSON/JS/YAML-style assignments.
	out = out.replace(
		/^([ \t]*(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_]*)([ \t]*=[ \t]*)([^\r\n]*)$/gm,
		(whole, pre: string, key: string, sep: string, rawValue: string) => {
			if (!isSensitiveKey(key) || placeholderValue(rawValue)) return whole;
			redactions.push({ kind: "assignment" });
			return `${pre}${key}${sep}${MARKER}`;
		},
	);
	// Key names are bounded to keep these scans linear on long identifier-like
	// runs (minified code, repeated characters in an error message).
	out = out.replace(
		/(["']?)([A-Za-z_][A-Za-z0-9_.-]{0,63})\1([ \t]*[:=][ \t]*)"([^"\n]*)"/g,
		(whole, quote: string, key: string, sep: string, rawValue: string) => {
			if (!isSensitiveKey(key) || placeholderValue(rawValue)) return whole;
			redactions.push({ kind: "quoted-assignment" });
			return `${quote}${key}${quote}${sep}"${MARKER}"`;
		},
	);
	out = out.replace(
		/(["']?)([A-Za-z_][A-Za-z0-9_.-]{0,63})\1([ \t]*[:=][ \t]*)'([^'\n]*)'/g,
		(whole, quote: string, key: string, sep: string, rawValue: string) => {
			if (!isSensitiveKey(key) || placeholderValue(rawValue)) return whole;
			redactions.push({ kind: "quoted-assignment" });
			return `${quote}${key}${quote}${sep}'${MARKER}'`;
		},
	);
	// Unquoted YAML / JS-object assignments such as `password: hunter2` and
	// `aws_secret_access_key: ...`. The quoted pass above already handled quoted
	// values; this catches the bare form.
	out = out.replace(
		/^([ \t]*(?:-[ \t]+)?)([A-Za-z_][A-Za-z0-9_.-]{0,63})([ \t]*:[ \t]*)([^\r\n]+)$/gm,
		(whole, pre: string, key: string, sep: string, rawValue: string) => {
			if (!isSensitiveKey(key) || placeholderValue(rawValue) || rawValue.includes("[REDACTED")) return whole;
			redactions.push({ kind: "yaml-assignment" });
			return `${pre}${key}${sep}${MARKER}`;
		},
	);
	out = replacePattern(
		out,
		/(-{1,2}(?:password|passwd|token|api-key|apikey|secret|access-key|client-secret)(?:=|[ \t]+))(?!-)(?:"[^"\n]*"|'[^'\n]*'|[^\s]+)/gi,
		"cli-flag-secret",
		"$1[REDACTED]",
		redactions,
	);

	return { text: out, redactions };
}

/**
 * Bounded cache of redacted strings: outbound context redaction runs on every
 * request, and most strings (system prompt, unchanged messages, tool schemas)
 * are identical from turn to turn. Keyed by content; strings are immutable.
 */
const REDACT_CACHE_MAX_ENTRIES = 512;
const REDACT_CACHE_MAX_CHARS = 2_000_000;
const redactCache = new Map<string, string>();
let redactCacheChars = 0;

/** The redacted text, for callers that only need the string. */
export function redactSecrets(text: string): string {
	if (text === "") return text;
	const cached = redactCache.get(text);
	if (cached !== undefined) {
		// Refresh insertion order so hot entries survive eviction.
		redactCache.delete(text);
		redactCache.set(text, cached);
		return cached;
	}
	const result = redactWithSummary(text).text;
	if (text.length <= REDACT_CACHE_MAX_CHARS / 8) {
		while (redactCache.size >= REDACT_CACHE_MAX_ENTRIES || redactCacheChars + text.length > REDACT_CACHE_MAX_CHARS) {
			const oldest = redactCache.keys().next().value as string | undefined;
			if (oldest === undefined) break;
			redactCache.delete(oldest);
			redactCacheChars -= oldest.length;
		}
		redactCache.set(text, result);
		redactCacheChars += text.length;
	}
	return result;
}

/** Whether `text` contains any value the redactor would change. */
export function hasSecrets(text: string): boolean {
	return redactWithSummary(text).redactions.length > 0;
}

function redactAgentMessage(message: AgentMessage): AgentMessage {
	if (message.role === "user") {
		if (typeof message.content === "string") {
			const text = redactSecrets(message.content);
			return text === message.content ? message : { ...message, content: text };
		}
		let changed = false;
		const content = message.content.map((block) => {
			if (block.type !== "text") return block;
			const text = redactSecrets(block.text);
			if (text === block.text) return block;
			changed = true;
			return { ...block, text };
		});
		return changed ? { ...message, content } : message;
	}
	if (message.role === "assistant") {
		let changed = false;
		const content = message.content.map((block) => {
			if (block.type === "text") {
				const text = redactSecrets(block.text);
				if (text === block.text) return block;
				changed = true;
				return { ...block, text };
			}
			if (block.type === "thinking") {
				const thinking = redactSecrets(block.thinking);
				if (thinking === block.thinking) return block;
				changed = true;
				return { ...block, thinking };
			}
			const args = redactSecrets(block.arguments);
			if (args === block.arguments) return block;
			changed = true;
			return { ...block, arguments: args };
		});
		return changed ? { ...message, content } : message;
	}
	let changed = false;
	const content = message.content.map((block) => {
		if (block.type !== "text") return block;
		const text = redactSecrets(block.text);
		if (text === block.text) return block;
		changed = true;
		return { ...block, text };
	});
	return changed ? { ...message, content } : message;
}

function redactWireTool(tool: WireTool): WireTool {
	const description = redactSecrets(tool.description);
	// Parameters are arbitrary JSON; redact their string values without changing
	// the schema shape. A schema carrying a literal secret is unusual, but the
	// boundary should not have a hole for it.
	const parameters = redactJson(tool.parameters) as WireTool["parameters"];
	return description === tool.description && parameters === tool.parameters
		? tool
		: { ...tool, description, parameters };
}

function redactSchemaSecretValues(value: unknown): unknown {
	if (typeof value === "string") return placeholderValue(value) ? value : MARKER;
	if (Array.isArray(value)) return value.map(redactSchemaSecretValues);
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			out[key] = redactSchemaSecretValues(entry);
		}
		return out;
	}
	return value;
}

function redactJson(value: unknown): unknown {
	if (typeof value === "string") return redactSecrets(value);
	if (Array.isArray(value)) {
		let changed = false;
		const next = value.map((entry) => {
			const redacted = redactJson(entry);
			if (redacted !== entry) changed = true;
			return redacted;
		});
		return changed ? next : value;
	}
	if (value !== null && typeof value === "object") {
		let changed = false;
		const next: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			let redacted: unknown;
			if (isSensitiveKey(key)) {
				if (typeof entry === "string" && !placeholderValue(entry)) redacted = MARKER;
				else if (entry !== null && typeof entry === "object") {
					// A schema property named for a credential: redact its stated
					// default/const/enum values without touching keywords such as type.
					const schema = entry as Record<string, unknown>;
					const cleaned: Record<string, unknown> = { ...schema };
					let schemaChanged = false;
					for (const field of ["default", "const", "example", "examples", "enum"]) {
						if (field in schema) {
							const valueBefore = cleaned[field];
							const valueAfter = redactSchemaSecretValues(valueBefore);
							if (valueAfter !== valueBefore) {
								cleaned[field] = valueAfter;
								schemaChanged = true;
							}
						}
					}
					redacted = schemaChanged ? cleaned : entry;
				} else redacted = redactJson(entry);
			} else {
				redacted = redactJson(entry);
			}
			if (redacted !== entry) changed = true;
			next[key] = redacted;
		}
		return changed ? next : value;
	}
	return value;
}

/**
 * Identity caches for messages and wire tools. Outbound context redaction runs
 * on every request, and everything except the newest turn is immutable once it
 * has entered the transcript — so a message or tool schema already redacted
 * needs no second pass. This avoids re-scanning large tool results and Write
 * arguments on every request when the string cache has evicted or refused them.
 */
const redactedMessageCache = new WeakMap<AgentMessage, AgentMessage>();
const redactedToolCache = new WeakMap<WireTool, WireTool>();

function cachedRedactAgentMessage(message: AgentMessage): AgentMessage {
	const cached = redactedMessageCache.get(message);
	if (cached !== undefined) return cached;
	const redacted = redactAgentMessage(message);
	redactedMessageCache.set(message, redacted);
	return redacted;
}

function cachedRedactWireTool(tool: WireTool): WireTool {
	const cached = redactedToolCache.get(tool);
	if (cached !== undefined) return cached;
	const redacted = redactWireTool(tool);
	redactedToolCache.set(tool, redacted);
	return redacted;
}

/**
 * Redact every text field of an outbound request context. Returns the same
 * object when nothing matched, so callers can compare by identity.
 */
export function redactContext(context: Context): Context {
	const systemPrompt = redactSecrets(context.systemPrompt);
	let changed = systemPrompt !== context.systemPrompt;
	const messages = context.messages.map((message) => {
		const redacted = cachedRedactAgentMessage(message);
		if (redacted !== message) changed = true;
		return redacted;
	});
	let tools = context.tools;
	if (context.tools) {
		const redactedTools = context.tools.map((tool) => {
			const redacted = cachedRedactWireTool(tool);
			if (redacted !== tool) changed = true;
			return redacted;
		});
		if (redactedTools.some((tool, index) => tool !== context.tools?.[index])) tools = redactedTools;
	}
	return changed ? { ...context, systemPrompt, messages, ...(tools ? { tools } : {}) } : context;
}
