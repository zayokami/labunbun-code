/**
 * Cursor's configuration in the target's shape: rules, MCP servers, permission
 * lists, hooks, and everything this importer found and will not carry.
 *
 * Read `cursor-read.ts` and `cursor-home.ts` first — this file is only about
 * *translation*, and every one of its decisions is a statement about the target's
 * grammar rather than about where Cursor keeps things.
 *
 * Four translations, none of them obvious, and all four of them reported:
 *
 *  1. **`.mdc` rules are a downgrade** because this build's `collectRules` is
 *    flat: no recursion, no globs, no frontmatter parsing. The frontmatter is
 *    therefore carried over **byte for byte** at the head of the imported file,
 *    which is strictly better than stripping it — the model reads the globs as
 *    prose, so nothing is destroyed — and what is lost is named: the
 *    *activation*. A rule Cursor attaches to matching files, or attaches only
 *    when the model asks for it, becomes a rule that is always in context.
 *  2. **Flattening collides, and a collision is reported by name.** Two
 *    subdirectories can each hold `style.mdc`; the target's rules directory has
 *    no subdirectories, so one of them would be silently lost. The first is kept
 *    and the second is named, exactly as `mergeProviderSpecs` treats a provider
 *    id — the thing that survives is a choice somebody made, and the thing that
 *    does not is a fact the user is owed.
 *  3. **A specifier this build cannot evaluate is a skip, not a widening.**
 *    `WebFetch(docs.example.com)` is a real rule in Cursor and a rule that can
 *    never match here: `inputMatchesSpecifier` evaluates a specifier only for
 *    `Bash`, the four file tools and `mcp__*`, and answers `false` for
 *    everything else. Importing it as an allow would turn "this one domain" into
 *    "this tool, unconstrained" — the exact opposite of what the file says — so
 *    it is named instead. Bare tool names are carried: a bare rule matches by
 *    name alone, so its shape survives even when this build has no such tool.
 *  4. **The two MCP documents do not share a target.** This run writes one MCP
 *    file, `~/.labunbun/.mcp.json`. Cursor's project document belongs in
 *    `<cwd>/.mcp.json`, which is the repository's own file and is not something
 *    an import should rewrite, so its servers are named with the path to put
 *    them in — the same treatment the `claude-code` source gives its local-scope
 *    servers, for the same reason.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PermissionMode, SandboxMode } from "@labunbun/agent";
import { McpServerConfigSchema } from "@labunbun/mcp";
import type { CursorDocument, RawCursor } from "./cursor-read.ts";
import { CURSOR_COMMAND_ARGUMENTS, cursorCommandDescription } from "./cursor-read.ts";
import { HooksConfigSchema } from "./hooks.ts";
import {
	collectFileWrites,
	isRecord,
	MAX_HOOK_TIMEOUT_MS,
	normalizeClaudeHooks,
	placeholderNote,
	planAssetTrees,
	reportUnhandledKeys,
	summarizeNames,
	tildePath,
	urlCredentialProblem,
} from "./migrate-core.ts";
import {
	type ClaimHooks,
	type ClaimModePair,
	type ClaimPermissionList,
	type ClaimScalar,
	looksLikeSecretName,
	type MigrationItem,
	type PlannedWrite,
	type RawFile,
	resolveModelReference,
} from "./migrate-types.ts";

/** Keys of `hooks.json` this importer accounts for; the rest is named. */
const CURSOR_HOOKS_HANDLED = new Set(["version", "hooks"]);

/**
 * The `version` Cursor writes into `hooks.json`.
 *
 * Read but not trusted: a hooks file for a schema this build does not know how
 * to interpret is named rather than half-applied. `1` is the value the official
 * documentation gives, and it is the only one observed.
 */
const CURSOR_HOOKS_VERSION = 1;

/**
 * The tools whose specifiers this build actually evaluates.
 *
 * Read off `inputMatchesSpecifier`, and the exclusion is the point: its `default:`
 * branch answers `false` for any tool that is neither `Bash`, one of the four
 * file tools, nor an `mcp__` server. A `WebFetch(…)` rule written here would
 * parse, validate, be written to the file and never match — and because the
 * parser accepts it, nothing downstream would ever say so.
 */
const CURSOR_SPECIFIER_TOOLS: ReadonlySet<string> = new Set(["Bash", "Read", "Edit", "Write", "NotebookEdit"]);

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/**
 * What the frontmatter of one rule says, read without a YAML parser.
 *
 * A parser would be the wrong tool here for a reason worth stating: the point of
 * carrying the frontmatter over verbatim is that nothing parses it on the way, and
 * on the way *back* out (a user editing the imported file) a half-correct parse
 * would be a second, disagreeing source of truth. Three keys are read out of the
 * text for the report, and only three, because only three change what the report
 * says.
 */
function readRuleActivation(content: string): { alwaysApply: boolean | undefined; globs: string | undefined } {
	const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
	if (!front) return { alwaysApply: undefined, globs: undefined };
	const body = front[1];
	const always = /^[ \t]*alwaysApply[ \t]*:[ \t]*(\S+)/m.exec(body);
	const globs = /^[ \t]*globs[ \t]*:[ \t]*(.+)$/m.exec(body);
	return {
		alwaysApply: always
			? always[1]
					.trim()
					.replace(/^["']|["']$/g, "")
					.toLowerCase() === "true"
			: undefined,
		// Written as a comma-delimited *string* by Cursor, not as a YAML list, which
		// is the detail that makes a naive parse produce a string where an array
		// was expected. Kept as written and quoted in the report.
		globs: globs ? globs[1].trim().replace(/^["']|["']$/g, "") : undefined,
	};
}

/**
 * Cursor's rules become rule files: one write each, and the loss named.
 *
 * `alwaysApply: true` is the one activation that survives verbatim — a flat rule
 * directory *is* "always in context", which is the same statement — and it is the
 * only case scored `map`. Everything else is a `downgrade`, because a rule that
 * Cursor attaches to matching files or holds back until the model asks for it is
 * a rule this build would put in front of the model unconditionally.
 */
function planCursorRules(
	raw: RawCursor,
	home: string,
	force: boolean,
	items: MigrationItem[],
	writes: PlannedWrite[],
): void {
	const taken = new Set<string>();
	for (const rule of raw.rules) {
		const from = tildePath(home, rule.sourcePath);
		const path = join(home, ".labunbun", "rules", `${rule.name}.md`);
		// A second `style.mdc` under a different subdirectory arrives with the same
		// name as the first. The first is kept and the second is named, because the
		// alternative — writing both and letting the second overwrite the first — is
		// a report that claims two imports and produced one file.
		if (taken.has(rule.name)) {
			items.push({
				source: "cursor",
				from,
				to: "—",
				action: "skip",
				detail: `another rule in this run is already named "${rule.name}", and the rules directory here is flat: cursor's subdirectories have no equivalent, so importing this one would overwrite the other — kept the first`,
				containsSecret: false,
			});
			continue;
		}
		if (existsSync(path) && !force) {
			items.push({
				source: "cursor",
				from,
				to: "—",
				action: "skip",
				detail: "target rule file already exists — kept (use --force to overwrite)",
				containsSecret: false,
			});
			continue;
		}
		taken.add(rule.name);
		const { alwaysApply, globs } = readRuleActivation(rule.content);
		const losses: string[] = [];
		if (globs) {
			losses.push(
				`cursor attaches this only for files matching its globs ("${globs}"), and there is no glob-aware rule directory here — the file text is carried over unchanged, so the model can still read which files it was written for`,
			);
		}
		if (alwaysApply !== true) {
			losses.push(
				alwaysApply === false
					? "cursor holds this back until the model asks for it (alwaysApply: false); here it is loaded with the other rules"
					: "cursor attaches this by its description when the model judges it relevant; here it is loaded with the other rules",
			);
		}
		if (rule.notLoaded) losses.push(rule.notLoaded);
		const scope = rule.scope === "project" ? "the project's rules" : "your user rules";
		writes.push({ path, kind: "rule", content: rule.content, containsSecret: false });
		items.push({
			source: "cursor",
			from,
			to: tildePath(home, path),
			action: losses.length > 0 ? "downgrade" : "map",
			detail:
				losses.length > 0
					? `imported from ${scope} with its frontmatter intact, but ${losses.join("; ")}`
					: `imported from ${scope} with its frontmatter intact; it applies always, which is what it did in cursor too`,
			containsSecret: false,
		});
	}
}

// ---------------------------------------------------------------------------
// Permission rules
// ---------------------------------------------------------------------------

/**
 * Cursor's `Bash(cmd:*)` prefix spelling → the anchored wildcard written here.
 *
 * Cursor separates the command word from its arguments with a colon; this build
 * has one anchored wildcard over the whole command line, so `git:*` is `git*`
 * here. Two consequences, both stated in the report rather than left for the
 * user to discover: the match is anchored (so `git*` is the whole line, not a
 * prefix of it), and it is a translation rather than a copy.
 */
function translateCursorPermissionRule(rule: string): { text: string; note?: string } {
	const open = rule.indexOf("(");
	if (!rule.endsWith(")") || open < 0) return { text: rule };
	const tool = rule.slice(0, open).trim();
	const spec = rule.slice(open + 1, -1).trim();
	if (tool !== "Bash" || !spec.includes(":")) return { text: rule };
	const prefix = spec.slice(0, spec.lastIndexOf(":")).trim();
	if (!prefix) return { text: rule };
	return {
		text: `Bash(${prefix}*)`,
		note: `cursor writes command prefixes as "${spec}"; this build matches the whole command line with one wildcard, so it becomes "${prefix}*"`,
	};
}

/** One permission entry, split into the part that survives and the part that does not. */
interface TranslatedPermissions {
	kept: string[];
	/** Rules named with the reason each cannot be expressed here. */
	lost: Array<{ rule: string; reason: string }>;
	/** Notes about rules that came across in another shape. */
	notes: string[];
}

function translateCursorPermissions(rules: string[]): TranslatedPermissions {
	const kept: string[] = [];
	const lost: TranslatedPermissions["lost"] = [];
	const notes: string[] = [];
	for (const rule of rules) {
		const open = rule.indexOf("(");
		const hasSpecifier = rule.endsWith(")") && open >= 0;
		const tool = (hasSpecifier ? rule.slice(0, open) : rule).trim();
		if (hasSpecifier && !CURSOR_SPECIFIER_TOOLS.has(tool) && !tool.startsWith("mcp__")) {
			lost.push({
				rule,
				reason: `a specifier on ${tool} cannot be evaluated here: this build matches a specifier only for Bash, the file tools and mcp servers, and answers "no match" for everything else — carried as a plain allow it would cover the whole tool, which is wider than what cursor said`,
			});
			continue;
		}
		const { text, note } = translateCursorPermissionRule(rule);
		if (note) notes.push(note);
		kept.push(text);
	}
	return { kept, lost, notes };
}

/**
 * `permissions.allow` / `permissions.deny` from one of the CLI's two files.
 *
 * Both files are read and kept apart in the report, because they are not two
 * scopes of one list: the project file is documented as permissions-only, and
 * this build's `additionalDirectories` is the one entry of Cursor's set with no
 * equivalent — it is a session scope, and the session it referred to is not the
 * session these rules land in.
 */
function planCursorPermissions(
	raw: RawCursor,
	home: string,
	items: MigrationItem[],
	claimPermissionList: ClaimPermissionList,
): void {
	const files: Array<[string, CursorDocument, string]> = [
		["~/.cursor/cli-config.json", raw.cli.global, "the CLI's global configuration"],
		[tildePath(home, join(raw.roots.project, "cli.json")), raw.cli.project, "the project's CLI file"],
	];
	for (const [file, doc, what] of files) {
		if (doc.kind !== "document") continue;
		const permissions = doc.value.permissions;
		if (permissions === undefined) continue;
		const from = `${file} → permissions`;
		if (!isRecord(permissions)) {
			items.push({
				source: "cursor",
				from,
				to: "—",
				action: "skip",
				detail: `${what} holds a "permissions" value that is not an object — nothing could be read out of it`,
				containsSecret: false,
			});
			continue;
		}
		for (const behavior of ["allow", "deny"] as const) {
			const list = permissions[behavior];
			if (!Array.isArray(list)) continue;
			const rules = list.filter((rule): rule is string => typeof rule === "string" && rule.trim() !== "");
			if (rules.length === 0) continue;
			const { kept, lost, notes } = translateCursorPermissions(rules);
			if (kept.length > 0) {
				claimPermissionList(
					"cursor",
					behavior,
					kept,
					`${from}.${behavior}`,
					`${kept.length} of ${rules.length} rule(s) copied; a Bash rule matches the whole command line here, so a chained command counts as a match too${
						notes.length > 0 ? `; ${summarizeNames([...new Set(notes)])}` : ""
					}`,
					notes.length > 0 || lost.length > 0 ? "downgrade" : "map",
				);
			} else if (lost.length > 0) {
				// The rule names are in this sentence too, not only in the mixed case
				// below. A list where nothing came across is the case a user most
				// needs to read the rules back from the report against, and a count
				// with a reason and no names does not let them do that.
				items.push({
					source: "cursor",
					from: `${from}.${behavior}`,
					to: "—",
					action: "skip",
					detail: `none of the ${rules.length} rule(s) can be expressed here — ${summarizeNames(
						lost.map((entry) => entry.rule),
					)}: ${lost[0].reason}`,
					containsSecret: false,
				});
			}
			if (lost.length > 0) {
				items.push({
					source: "cursor",
					from: `${from}.${behavior}`,
					to: "—",
					action: "skip",
					detail: `${lost.length} of ${rules.length} rule(s) did not come across: ${summarizeNames(
						lost.map((entry) => entry.rule),
					)} — ${lost[0].reason}`,
					containsSecret: false,
				});
			}
		}
		for (const key of Object.keys(permissions)) {
			if (key === "allow" || key === "deny") continue;
			items.push({
				source: "cursor",
				from: `${from}.${key}`,
				to: "—",
				action: "skip",
				detail:
					key === "additionalDirectories"
						? "extra directories cursor searched: that is a session setting here too, and this import configures the next one, not a session already in progress"
						: `no permission list here has a "${key}" entry — this build's set is allow, deny and additionalDirectories, and the report does not claim a list it did not find`,
				containsSecret: false,
			});
		}
	}
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/**
 * Cursor's flat hook entries → the shape {@link normalizeClaudeHooks} reads.
 *
 * Cursor writes `[{ "command": "…" }]` where the shared schema wants
 * `{ hooks: [{ type: "command", command }] }`, so an adapter is unavoidable and
 * the question is only what happens to an entry it cannot read. Those are
 * counted, not dropped: a hooks file where a third of the entries are
 * unrecognised is a fact about the source, and a migration that silently kept
 * two thirds of it is the defect this repo's report shape exists to prevent.
 */
function cursorHookEntries(value: unknown): {
	hooks: Record<string, unknown> | undefined;
	malformed: number;
	noCommand: number;
} {
	if (!isRecord(value)) return { hooks: undefined, malformed: value === undefined ? 0 : 1, noCommand: 0 };
	const malformed = typeof value.malformed === "number" ? value.malformed : 0;
	if (value.hooks === undefined) return { hooks: undefined, malformed, noCommand: 0 };
	if (!isRecord(value.hooks)) return { hooks: undefined, malformed: malformed + 1, noCommand: 0 };
	const events: Record<string, unknown> = {};
	// A flat entry with no command has nothing to run, and the `flatMap` below
	// throws it away. It used to go uncounted, which is the one thing this
	// function's own comment promises not to do: a hooks file where half the
	// entries are `{ type: "prompt" }` reported as half the file imported, with
	// nothing anywhere saying the other half stayed behind.
	let noCommand = 0;
	for (const [event, entries] of Object.entries(value.hooks)) {
		if (!Array.isArray(entries)) {
			events[event] = [];
			continue;
		}
		events[event] = entries.flatMap((entry) => {
			if (!isRecord(entry) || typeof entry.command !== "string" || entry.command.trim() === "") {
				noCommand += 1;
				return [];
			}
			const handler: Record<string, unknown> = { type: "command", command: entry.command };
			// Cursor writes its timeout in seconds, the same as Claude Code does and
			// for the same reason the seconds conversion lives in the shared
			// normalizer: putting a bare `timeout` here would read 30 as 30 ms.
			if (typeof entry.timeout === "number" && Number.isFinite(entry.timeout)) handler.timeout = entry.timeout;
			return [{ hooks: [handler] }];
		});
	}
	return { hooks: events, malformed, noCommand };
}

function planCursorHooks(raw: RawCursor, home: string, items: MigrationItem[], claimHooks: ClaimHooks): void {
	const files: Array<[string, CursorDocument]> = [
		["~/.cursor/hooks.json", raw.hooks.global],
		[tildePath(home, join(raw.roots.project, "hooks.json")), raw.hooks.project],
	];
	for (const [file, doc] of files) {
		if (doc.kind !== "document") continue;
		const from = `${file} → hooks`;
		if (doc.value.version !== undefined && doc.value.version !== CURSOR_HOOKS_VERSION) {
			items.push({
				source: "cursor",
				from: `${file} → version`,
				to: "—",
				action: "skip",
				detail: `hooks written for a schema version this importer cannot interpret (${JSON.stringify(doc.value.version)}; the documented one is ${CURSOR_HOOKS_VERSION}) — nothing from this file was applied`,
				containsSecret: false,
			});
			continue;
		}
		const { hooks, malformed, noCommand } = cursorHookEntries(doc.value);
		if (hooks === undefined) {
			if (malformed > 0) {
				items.push({
					source: "cursor",
					from,
					to: "—",
					action: "skip",
					detail: 'this file has a "hooks" key this importer could not read, and none of its hooks are applied',
					containsSecret: false,
				});
			}
			reportUnhandledKeys("cursor", doc.value, CURSOR_HOOKS_HANDLED, file, items);
			continue;
		}
		const normalized = normalizeClaudeHooks(hooks);
		const losses: string[] = [];
		if (malformed > 0) losses.push(`${malformed} entr(ies) not in the shape cursor writes hooks in`);
		if (noCommand > 0)
			losses.push(`${noCommand} entr(ies) with no command in them, so there is nothing here that could fire`);
		if (normalized.droppedEvents.length > 0) {
			losses.push(
				`${normalized.droppedEvents.length} cursor event(s) with no event here (${summarizeNames(
					normalized.droppedEvents,
				)}) — a hook under one of those would never fire`,
			);
		}
		if (normalized.droppedHandlers > 0)
			losses.push(`${normalized.droppedHandlers} handler(s) that are not shell commands`);
		if (normalized.droppedMatchers.length > 0) {
			losses.push(`${normalized.droppedMatchers.length} matcher(s) using pattern characters this build escapes`);
		}
		if (normalized.malformed > 0) losses.push(`${normalized.malformed} entr(ies) not in the hook shape`);
		if (normalized.clampedTimeouts > 0) {
			losses.push(
				`${normalized.clampedTimeouts} timeout(s) longer than the ${MAX_HOOK_TIMEOUT_MS / 1000} s this build waits`,
			);
		}
		const events = Object.keys(normalized.config);
		if (events.length === 0) {
			if (losses.length > 0) {
				items.push({
					source: "cursor",
					from,
					to: "—",
					action: "skip",
					detail: `nothing here would run: ${losses.join("; ")}`,
					containsSecret: false,
				});
			} else if (Object.keys(hooks).length === 0) {
				items.push({
					source: "cursor",
					from,
					to: "—",
					action: "skip",
					detail: "an empty hooks block is not a hook file with nothing runnable; it is nothing",
					containsSecret: false,
				});
			}
			continue;
		}
		if (!HooksConfigSchema.safeParse(normalized.config).success) {
			items.push({
				source: "cursor",
				from,
				to: "—",
				action: "skip",
				detail: "hooks are not in a shape this build accepts, even after rewriting",
				containsSecret: false,
			});
			continue;
		}
		const entries = events.reduce((count, event) => count + normalized.config[event].length, 0);
		claimHooks(
			"cursor",
			normalized.config,
			from,
			`${entries} hook(s) over ${events.length} event(s)${
				normalized.convertedTimeouts > 0
					? `; ${normalized.convertedTimeouts} timeout(s) converted from the seconds cursor writes to milliseconds here`
					: ""
			}${losses.length > 0 ? `; not carried: ${losses.join("; ")}` : ""}`,
			losses.length > 0 ? "downgrade" : "map",
		);
		reportUnhandledKeys("cursor", doc.value, CURSOR_HOOKS_HANDLED, file, items);
	}
}

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

function planCursorMcp(
	raw: RawCursor,
	home: string,
	items: MigrationItem[],
	mcpServers: Record<string, unknown>,
	markMcpSecret: (hasSecret: boolean) => void,
	existingMcpServers: Record<string, unknown>,
	force: boolean,
): void {
	for (const doc of raw.mcp) {
		const global = doc.path === join(raw.roots.user, "mcp.json");
		const from = `${tildePath(home, doc.path)} → mcpServers`;
		if (doc.unreadable) {
			items.push({
				source: "cursor",
				from: tildePath(home, doc.path),
				to: "—",
				action: "skip",
				detail: "the file is there but is not a JSON object, so no server could be read out of it",
				containsSecret: false,
			});
			continue;
		}
		if (doc.malformed) {
			items.push({
				source: "cursor",
				from: `${tildePath(home, doc.path)} → mcpServers`,
				to: "—",
				action: "skip",
				detail: 'the file parses, but its "mcpServers" is not a table of servers',
				containsSecret: false,
			});
			continue;
		}
		const names = Object.keys(doc.servers);
		if (names.length === 0) continue;
		if (!global) {
			// This run writes one MCP file and it is the global one. A project's
			// servers belong in the repository's own file, which is not something an
			// import should rewrite — so they are named, with the path that would
			// carry them.
			items.push({
				source: "cursor",
				from: `${tildePath(home, doc.path)} → mcpServers`,
				to: "—",
				action: "skip",
				detail: `project-scope server(s) ${summarizeNames(names)}: this import writes the global file only — copy them into <cwd>/.mcp.json to keep them with the repository, or into ~/.labunbun/.mcp.json to have them everywhere`,
				containsSecret: false,
			});
			continue;
		}
		for (const name of names) {
			const config = doc.servers[name];
			const parsed = McpServerConfigSchema.safeParse(config);
			if (!parsed.success) {
				items.push({
					source: "cursor",
					from: `${from}.${name}`,
					to: "—",
					action: "skip",
					detail: "server definition does not match the supported stdio/http shapes",
					containsSecret: false,
				});
				continue;
			}
			if (name in existingMcpServers && !force) {
				items.push({
					source: "cursor",
					from: `${from}.${name}`,
					to: "—",
					action: "skip",
					detail: "target already defines a server with this name — kept (use --force to overwrite)",
					containsSecret: false,
				});
				continue;
			}
			const record = config as { headers?: Record<string, string>; env?: Record<string, string>; url?: unknown };
			// The record is copied below exactly as it was read, `url` included, and a
			// URL is the one credential channel a name-based scan cannot reach: the
			// token is inside the one string every importer treats as a safe
			// identifier, not under a secret-shaped key. `headers` and `env` can be
			// dropped whole and leave a working server; a URL cannot — the same
			// address with its userinfo or its `?access_token=` stripped is a
			// different address pointing at nothing — so nothing is written.
			// `containsSecret` is `true` even so, because the value this line is about
			// was one, and no `markMcpSecret` runs because no file receives it.
			if (typeof record.url === "string") {
				const problem = urlCredentialProblem(record.url);
				if (problem !== null) {
					items.push({
						source: "cursor",
						from: `${from}.${name}`,
						to: "—",
						action: "skip",
						detail:
							`left off, because its url ${problem} — unlike a header or an environment variable there is no way to drop ` +
							"the credential and keep the address, so nothing was written; add the server again here with the credential " +
							"in your environment instead",
						containsSecret: true,
					});
					continue;
				}
			}
			const secret =
				Object.keys(record.headers ?? {}).length > 0 ||
				Object.keys(record.env ?? {}).some((key) => looksLikeSecretName(key));
			// Cursor writes environment references as `${env:NAME}`; the shared
			// placeholder reader only recognises the bare `${NAME}` form, so the
			// colon spelling is named here rather than passed through as text that
			// would be expanded by nothing.
			const envPlaceholders = Object.values(record.env ?? {}).flatMap((value) =>
				[...String(value).matchAll(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((match) => `\${env:${match[1]}}`),
			);
			const placeholder = placeholderNote(config as Record<string, unknown>);
			const placeholders = [
				...(placeholder ? [placeholder] : []),
				...(envPlaceholders.length > 0
					? [`${[...new Set(envPlaceholders)].join(", ")} is not expanded here — replace it with the value itself`]
					: []),
			];
			mcpServers[name] = config;
			markMcpSecret(secret);
			const copied = secret ? "copied verbatim, including credential headers" : "copied verbatim";
			items.push({
				source: "cursor",
				from: `${from}.${name}`,
				to: `~/.labunbun/.mcp.json → mcpServers.${name}`,
				action: placeholders.length > 0 ? "downgrade" : "map",
				detail: placeholders.length > 0 ? `${copied} — ${placeholders.join("; ")}` : copied,
				containsSecret: secret,
			});
		}
	}
}

// ---------------------------------------------------------------------------
// The three asset directories
// ---------------------------------------------------------------------------

/**
 * A Cursor command file, rewritten as a skill.
 *
 * **Not `migrate-core.ts`'s `commandAsSkill`, and the two differences are both
 * forced by the source rather than chosen.** That function reports
 * 「`$ARGUMENTS` is substituted, $1..$9 … are not」, which is right for the
 * sources it serves and **exactly backwards for Cursor**: the bundle
 * substitutes `$ARGUMENTS` *and* `$1` through `$99`
 * ({@link CURSOR_COMMAND_ARGUMENTS}). Shipping the borrowed sentence would have
 * told a user the opposite of the truth about the one behaviour a command is
 * mostly used for.
 *
 * Nor can it be made to work by editing the shared function — `parseFrontmatter`
 * is what produces the rewrite, and a Cursor command has no frontmatter to
 * parse, so the shared path would emit a header carrying an empty description
 * and eat the first `---` block of a file that happens to have one.
 *
 * **The body is the file, whole.** Cursor reads a command as its entire text
 * (`content: t.trim()`), so a `---` block at the top of a user's command was
 * text the model saw, and it stays text. The header this writes is above it,
 * which is the only part of the file that is new.
 */
function cursorCommandAsSkill(file: RawFile): RawFile {
	const description = cursorCommandDescription(file.name, file.content);
	return {
		...file,
		// No quoting around the value, and that is deliberate rather than
		// careless: `skills.ts`'s `parseFrontmatter` — the reader the loader
		// itself uses — takes everything after the *first* colon, so
		// `description: Task: deploy` reads back as `Task: deploy` while
		// `description: "Task: deploy"` reads back with the quotes still in it.
		// Quoting here would survive the round trip as literal quote characters in
		// every description this build reads back.
		content: `---\nname: ${file.name}\ndescription: ${description}\n---\n${file.content}`,
		detail: [
			file.detail ?? "",
			"command imported as a skill: cursor has no frontmatter for one, so the name and description here are this build's, not cursor's",
			`the description is the first heading in the file, or its first line of text ("${description}")`,
			CURSOR_COMMAND_ARGUMENTS,
		]
			.filter(Boolean)
			.join("; "),
	};
}

/**
 * The three reusable-text directories Cursor reads, and the vendor trees it
 * shares with the sources that own them.
 *
 * Skills and agents go through the shared {@link planAssetTrees}, which is what
 * every other source's two directories go through — the target paths, the
 * same-path collision rule, the "already exists, kept" rule and the attachment
 * handling are one code path on purpose, and a second copy of it is a second set
 * of behaviours to keep in step.
 *
 * Commands do not, and the reason is in {@link cursorCommandAsSkill}.
 */
export function planCursorAssets(
	raw: RawCursor,
	home: string,
	force: boolean,
	items: MigrationItem[],
	writes: PlannedWrite[],
): void {
	planAssetTrees(
		"cursor",
		{ skills: raw.assets.skills, agents: raw.assets.agents, memory: null },
		home,
		force,
		items,
		writes,
	);

	if (raw.assets.commands.skips.length > 0) {
		items.push({
			source: "cursor",
			from: "~/.cursor/commands, <project>/.cursor/commands",
			to: "—",
			action: "skip",
			detail: `${raw.assets.commands.skips.length} command file(s) not imported — ${summarizeNames(
				raw.assets.commands.skips.map((skip) => `${tildePath(home, skip.path)} (${skip.reason})`),
			)}`,
			containsSecret: false,
		});
	}
	collectFileWrites(
		"cursor",
		raw.assets.commands.files.map(cursorCommandAsSkill),
		(name) => join(home, ".labunbun", "skills", name, "SKILL.md"),
		"skill",
		force,
		items,
		writes,
		home,
	);

	// The two skip lists the shared tree planner has no place for: it takes
	// `RawFile[]`, and both of these are reasons a file that *looked* importable
	// was not one. A `.md` beside an agent that has no frontmatter is the case
	// worth naming — the user wrote it in the right place, and the only thing
	// missing is the block Cursor would have needed.
	for (const [label, skips] of [
		["<project>/.cursor/agents", raw.assets.agentSkips],
		["~/.cursor/skills, <project>/.cursor/skills", raw.assets.skillSkips],
	] as const) {
		if (skips.length === 0) continue;
		items.push({
			source: "cursor",
			from: label,
			to: "—",
			action: "skip",
			detail: `${skips.length} path(s) not imported — ${summarizeNames(
				skips.map((skip) => `${tildePath(home, skip.path)} (${skip.reason})`),
			)}`,
			containsSecret: false,
		});
	}

	// One line for the whole set rather than one per tree, and the `~/<dir>` and
	// not `<dir>` spelling for the same reason `opencode-plan.ts` gives: these
	// names carry a leading dot, and reporting `.claude` as `~claude` names a
	// directory the user does not have.
	//
	// **The tilde is only right for the user half.** A `<cwd>/.claude/skills` is
	// spelled `<project>/.claude/skills`, because printing it as `~/.claude/skills`
	// names a path in the home that does not exist — and the same directory at two
	// levels is two findings, not one, which is why the scope is part of the
	// spelling rather than something folded away.
	//
	// No `Set` here, where there was one. It used to be load-bearing, and stopped
	// being so the moment the scope joined the spelling: `CURSOR_VENDOR_TREES` has
	// one row per (kind, `dir`), two rows differ in `dir`, and two scopes of one row
	// differ in scope — so the mapping is injective and the `Set` can only ever
	// return its input. A mechanism that can only be a no-op is one more thing that
	// looks load-bearing.
	if (raw.assets.vendorTrees.length > 0) {
		const spelled = raw.assets.vendorTrees
			.map((tree) => (tree.scope === "user" ? `~/${tree.dir}/${tree.kind}` : `<project>/${tree.dir}/${tree.kind}`))
			.sort();
		const owners = [...new Set(raw.assets.vendorTrees.map((tree) => tree.owner))];
		items.push({
			source: "cursor",
			from: spelled.join(", "),
			to: "—",
			action: "skip",
			detail:
				`cursor harvests ${summarizeNames(spelled)} as well as its own .cursor directories, and this importer does not copy them a second time — the ${owners.join(
					" and ",
				)} source${owners.length > 1 ? "s" : ""} already import${owners.length > 1 ? "" : "s"} those trees` +
				" (and the same is true whether or not cursor's third-party extensibility is on: if it is off, those trees are none of its business either)",
			containsSecret: false,
		});
	}
}

// ---------------------------------------------------------------------------
// What is left behind
// ---------------------------------------------------------------------------

/**
 * Entries the reader found and nothing imports, each with a reason.
 *
 * The well-known ones get their own sentence because the generic one would be
 * useless for them: `permissions.json` is a file a Cursor user is certain is
 * their permission configuration, and it is not — it is the IDE's, and this
 * importer read the CLI's instead. Saying "no mapping for permissions.json"
 * would be technically true and practically misleading.
 */
const CURSOR_OTHER_ENTRY_REASONS: Readonly<Record<string, string>> = {
	"permissions.json":
		"the IDE's permission list, which the cursor CLI neither reads nor applies — the CLI's own permissions were read from cli-config.json instead, and a migration that imported this one would import the list that was never in effect",
	"extensions.json": "installed editor extensions, which are the editor's own and have no equivalent in an agent",
	// **Source-level** — module `src/ephemeral-bridge.ts`, the path table it hands
	// the editor (build `2026.09.26-dd393fe`). The name appears exactly once in the
	// whole bundle, as a `home`-scoped entry between `/etc/ssl/cert.pem` and the
	// other CA-bundle paths, and **no reader in this build constructs it**. That is
	// worth saying rather than leaving to the generic sentence, because the
	// generic one reads as "we did not bother" and this is the other thing: there
	// is nothing behind the name to read.
	"sandbox-policies":
		"a name cursor hands the editor for its file watcher, sitting in the same table as the CA-bundle paths — and nothing in this build of the CLI reads it, so there is nothing behind the name to bring across",
};

function planCursorLeftovers(raw: RawCursor, home: string, items: MigrationItem[]): void {
	for (const [label, entries] of [
		["~/.cursor", raw.otherUserFiles],
		["<project>/.cursor", raw.otherProjectEntries],
	] as const) {
		if (entries.length === 0) continue;
		items.push({
			source: "cursor",
			from: label,
			to: "—",
			action: "skip",
			detail: `${entries.length} entr(ies) this importer reads nothing out of: ${summarizeNames(
				entries.map((name) =>
					CURSOR_OTHER_ENTRY_REASONS[name] ? `${name} (${CURSOR_OTHER_ENTRY_REASONS[name]})` : name,
				),
			)}`,
			containsSecret: false,
		});
	}
	if (raw.ignored.length > 0) {
		const byReason = new Map<string, string[]>();
		for (const file of raw.ignored) {
			const list = byReason.get(file.reason) ?? [];
			list.push(tildePath(home, file.path));
			byReason.set(file.reason, list);
		}
		for (const [reason, paths] of byReason) {
			items.push({
				source: "cursor",
				from: "<project>/.cursor/rules and ~/.cursor/rules",
				to: "—",
				action: "skip",
				detail: `${paths.length} file(s) not imported — ${reason}: ${summarizeNames(paths)}`,
				containsSecret: false,
			});
		}
	}
	// The databases are the one part of a Cursor install a reader might expect to
	// find in a transcript, so the reason is spelled out rather than left as a
	// count. A chat here is an editor state record, not a conversation, and the key
	// it is stored under cannot be recomputed from the folder path.
	if (raw.stateDatabases.length > 0) {
		const workspaces = raw.stateDatabases.filter((db) => db.kind === "workspace").length;
		items.push({
			source: "cursor",
			from: "cursor's editor storage",
			to: "—",
			action: "skip",
			detail: `${raw.stateDatabases.length} state database(s) (${workspaces} workspace, ${raw.stateDatabases.length - workspaces} global) opened by name only, never read: cursor is a vs code fork, so a chat is an editor state record rather than a transcript, and the workspace key it is filed under mixes in the folder's creation time and cannot be recomputed from the path`,
			containsSecret: false,
		});
	}

	// The CLI's own per-workspace tree. Up to three lines, and the split is the
	// whole point: the credential and the two decision lists get different
	// sentences because they are different kinds of file. Folding them together
	// would either call a list of approvals a secret, which spends the one
	// warning a user actually reads, or call a token store a list, which is the
	// error the whole credential-naming convention exists to prevent.
	if (raw.projectData.root !== null) {
		const credentials = raw.projectData.files.filter((file) => file.kind === "credential");
		const decisions = raw.projectData.files.filter((file) => file.kind === "decision");
		const workspaces = new Set(raw.projectData.files.map((file) => file.workspace));
		if (raw.projectData.files.length === 0) {
			items.push({
				source: "cursor",
				from: tildePath(home, raw.projectData.root),
				to: "—",
				action: "skip",
				detail:
					"cursor's per-workspace data directory, which is there and holds nothing this importer has a name for. It hangs off cursor's data root, which is a different root from its config root once CURSOR_DATA_DIR is set, and this one the importer has never read",
				containsSecret: false,
			});
		}
		if (credentials.length > 0) {
			items.push({
				source: "cursor",
				from: `${tildePath(home, raw.projectData.root)} → ${summarizeNames(
					credentials.map((file) => file.name),
					6,
				)}`,
				to: "—",
				action: "skip",
				detail: `cursor's own MCP OAuth tokens, for ${workspaces.size} workspace(s), named so you know they were here and never opened. The values are not carried across, so a server that authenticated this way is not authenticated by this import — and this importer has no MCP OAuth of its own to offer in exchange, so there is nothing on the other side to set`,
				containsSecret: false,
			});
		}
		if (decisions.length > 0) {
			items.push({
				source: "cursor",
				from: `${tildePath(home, raw.projectData.root)} → ${summarizeNames(
					decisions.map((file) => file.name),
					6,
				)}`,
				to: "—",
				action: "skip",
				detail:
					"cursor's own record of which MCP servers you approved and which you switched off, named and not read: these are answers cursor asked its own user, and an approval given in another tool's file is not an approval here",
				containsSecret: false,
			});
		}
	}
}

/** Keys of `cli-config.json` this importer accounts for; the rest is named. */
const CURSOR_CLI_CONFIG_HANDLED = new Set([
	"permissions",
	"model",
	"approvalMode",
	"sandbox",
	"network",
	"outputFormat",
	"terminal",
]);

/** Keys of the project `cli.json`; the documented set is permissions only. */
const CURSOR_CLI_PROJECT_HANDLED = new Set(["permissions"]);

/**
 * Cursor's `approvalMode` → this build's two mode axes.
 *
 * The values are the ones the bundled CLI actually declares, read out of
 * the Cursor CLI bundle (`index.js`): `s.k5(["allowlist","unrestricted","auto-review"])
 * .default("allowlist")`, with `"allowlist"` also the value its own default
 * config writes. The table used to be keyed `ask` / `auto` / `yolo` — none of
 * which that CLI can produce — so it matched nothing, every real value fell
 * through to the "no equivalent here" skip, and the three comments above it
 * described three different promises in the wrong order. A table that reads as
 * load-bearing and cannot fire is the shape of thing this repo's own rule is
 * about; it is keyed off the source now, and `cursor-approval-modes.test.ts`
 * asserts each key is a value the bundle really declares.
 *
 * `unrestricted` maps to the unconfined sandbox because it is exactly that
 * elsewhere in the same bundle: `always-approve-decision-provider.ts` answers
 * every request with `{approved: true}` and nothing gates the process.
 */
export const CURSOR_APPROVAL_MODES: Record<string, { mode: PermissionMode; sandbox: SandboxMode }> = {
	// Every call the rules do not already cover is put to you.
	allowlist: { mode: "ask", sandbox: "workspace-write" },
	// A classifier reviews calls and approves the ones it judges safe. There is
	// no mode here that does that, and `ask` is the opposite of it, so this one
	// is reported as unread rather than quietly rounded to something.
	"auto-review": { mode: "ask", sandbox: "workspace-write" },
	// Nothing is denied and nothing is asked.
	unrestricted: { mode: "agent", sandbox: "danger-full-access" },
};

/**
 * `approvalMode` values this build has no honest counterpart for.
 *
 * Exported beside {@link CURSOR_APPROVAL_MODES} because the pair is only
 * meaningful together: a note with no row behind it is a sentence about a
 * translation that cannot happen, and nothing else would notice.
 */
export const CURSOR_APPROVAL_MODE_NOTES: Record<string, string> = {
	"auto-review":
		'read as "ask": cursor classifies a call and approves the ones it judges safe, and no mode here does that. A classifier is a different answer, not a nearer one, so this is narrower than what the config asked for',
};

export function planCursor(
	raw: RawCursor,
	home: string,
	items: MigrationItem[],
	writes: PlannedWrite[],
	claimScalar: ClaimScalar,
	claimModePair: ClaimModePair,
	claimPermissionList: ClaimPermissionList,
	claimHooks: ClaimHooks,
	mcpServers: Record<string, unknown>,
	markMcpSecret: (hasSecret: boolean) => void,
	existingMcpServers: Record<string, unknown>,
	force: boolean,
): void {
	planCursorRules(raw, home, force, items, writes);
	planCursorMcp(raw, home, items, mcpServers, markMcpSecret, existingMcpServers, force);
	planCursorPermissions(raw, home, items, claimPermissionList);
	planCursorHooks(raw, home, items, claimHooks);

	// The model. Cursor's CLI takes a model *name*; whether it is one this build
	// can resolve is checked against the registry rather than copied on the
	// assumption that it can, and an unresolvable name is a skip.
	if (raw.cli.global.kind === "document" && typeof raw.cli.global.value.model === "string") {
		const value = raw.cli.global.value.model.trim();
		if (value) {
			const resolved = resolveModelReference(value);
			if (resolved) {
				claimScalar(
					"cursor",
					"model",
					resolved,
					`~/.cursor/cli-config.json → model ("${value}")`,
					`resolved to ${resolved}`,
				);
			} else {
				items.push({
					source: "cursor",
					from: `~/.cursor/cli-config.json → model ("${value}")`,
					to: "—",
					action: "skip",
					detail: "no model in the registry matches this name — set a model reference manually",
					containsSecret: false,
				});
			}
		}
	}
	if (raw.cli.global.kind === "document" && typeof raw.cli.global.value.approvalMode === "string") {
		const value = raw.cli.global.value.approvalMode.trim();
		const key = value.toLowerCase();
		const mapped = CURSOR_APPROVAL_MODES[key];
		if (mapped) {
			claimModePair(
				"cursor",
				mapped.mode,
				mapped.sandbox,
				`~/.cursor/cli-config.json → approvalMode ("${value}")`,
				CURSOR_APPROVAL_MODE_NOTES[key] ?? `read as "${mapped.mode}"`,
			);
		} else {
			items.push({
				source: "cursor",
				from: `~/.cursor/cli-config.json → approvalMode ("${value}")`,
				to: "—",
				action: "skip",
				detail:
					"no permission mode here corresponds to this value — the session keeps the mode it would otherwise start in",
				containsSecret: false,
			});
		}
	}
	// `sandbox` is the second axis, and unlike `network` it has a direct
	// counterpart. Cursor's own values are `enabled` / `disabled`
	// (`sandboxMode:"enabled"` / `:"disabled"` in the bundled CLI), carried
	// under `sandbox.mode`; `approvalMode: "unrestricted"` above already implies
	// `disabled`, so an explicit block only speaks when the two agree or the
	// sandbox key is the only one present.
	if (raw.cli.global.kind === "document" && raw.cli.global.value.sandbox !== undefined) {
		const sandbox = raw.cli.global.value.sandbox;
		if (!isRecord(sandbox)) {
			// The key is in `CURSOR_CLI_CONFIG_HANDLED`, so `reportUnhandledKeys`
			// will not name it, and without this line a `sandbox` that is not an
			// object produces no report line at all — the file claims to have read a
			// key and says nothing about it. Not a shape the real CLI writes, which
			// is exactly why silence is the wrong answer to it.
			items.push({
				source: "cursor",
				from: "~/.cursor/cli-config.json → sandbox",
				to: "—",
				action: "skip",
				detail: `cursor's \`sandbox\` key is present but is ${typeof sandbox}, not an object, so there was no \`mode\` in it to read and nothing under it was imported`,
				containsSecret: false,
			});
		} else {
			if (typeof sandbox.mode === "string") {
				const disabled = sandbox.mode.trim().toLowerCase() === "disabled";
				const from = `~/.cursor/cli-config.json → sandbox.mode ("${sandbox.mode}")`;
				items.push({
					source: "cursor",
					from,
					to: "—",
					action: "skip",
					detail: disabled
						? 'cursor runs unconfined here, and that is what approvalMode "unrestricted" already maps to — importing it separately would write the same key twice'
						: 'cursor runs confined here, which is what approvalMode "allowlist" already maps to. Where approvalMode says otherwise the two disagree, and approvalMode is the one that decides whether you are asked',
					containsSecret: false,
				});
			}
			// Every *other* key in the block, named one by one.
			//
			// `sandbox` is a whole key in `CURSOR_CLI_CONFIG_HANDLED`, so a block
			// holding `networkAccess` or `networkAllowlist` produced exactly one
			// line — about `mode` — and nothing at all about the rest. A user
			// reading that report has no way to tell the importer looked at their
			// network settings and decided they did not matter, from the importer
			// never having seen them.
			//
			// Enumerated from the object rather than from a list of names cursor is
			// known to use, for the same reason the mode enums have a single
			// source: a name written out here is a name that stops being checked
			// the day cursor adds another one.
			for (const key of Object.keys(sandbox).sort()) {
				if (key === "mode") continue;
				items.push({
					source: "cursor",
					from: `~/.cursor/cli-config.json → sandbox.${key}`,
					to: "—",
					action: "skip",
					// The value is deliberately not printed. A key nobody recognises
					// is exactly the kind that turns out to hold a token, and the
					// report's job is to name what was left behind, not to reproduce it.
					detail: `cursor's \`sandbox.${key}\` is not read: this importer reads that block's \`mode\` and nothing else, so this one stayed behind in the file. The value is not shown here in case it is not only a setting`,
					containsSecret: false,
				});
			}
		}
	}
	// `network`, which has no equivalent here — and the sentence says *which*
	// setting it is, because "there is no equivalent for a thing that was never
	// what the user thought it was" is the least useful report in this file.
	//
	// The key used to be described here as deciding "what its own process may
	// reach", and that is not what the bundled CLI puts there. `index.js`
	// declares `network:w.default({useHttp1ForAgent:!1})`, where
	// `w=s.Ik({useHttp1ForAgent:s.zM().default(!1)})` — a switch on the transport
	// the agent talks to the model endpoint over, not an allowlist of anywhere.
	// What governs reach is `sandbox.networkAccess`, which sits *under* the
	// sandbox block above. Saying otherwise sent a user looking for a permission
	// setting in a key that never held one, so the description below names the
	// shape the file actually has.
	for (const key of ["network"] as const) {
		if (raw.cli.global.kind !== "document" || raw.cli.global.value[key] === undefined) continue;
		items.push({
			source: "cursor",
			from: `~/.cursor/cli-config.json → ${key}`,
			to: "—",
			action: "skip",
			detail: `cursor's \`${key}\` key is not a list of anywhere its process may go: in the CLI it is \`{useHttp1ForAgent}\`, a switch on the transport to the model endpoint, and there is nothing here for that. What governs reach is \`sandbox.networkAccess\`, which sits under the sandbox block and is not read either — this importer reads that block's \`mode\` and no more`,
			containsSecret: false,
		});
	}
	if (raw.cli.global.kind === "document") {
		reportUnhandledKeys("cursor", raw.cli.global.value, CURSOR_CLI_CONFIG_HANDLED, "~/.cursor/cli-config.json", items);
	}
	if (raw.cli.project.kind === "document") {
		reportUnhandledKeys(
			"cursor",
			raw.cli.project.value,
			CURSOR_CLI_PROJECT_HANDLED,
			"<project>/.cursor/cli.json",
			items,
		);
	}
	planCursorLeftovers(raw, home, items);
}
