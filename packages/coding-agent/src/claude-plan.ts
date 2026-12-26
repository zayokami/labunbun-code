/**
 * Claude Code's configuration in the target's shape: permission modes, rules,
 * hooks, and the assembled plan.
 *
 * The hook *vocabulary* — the timeout counts, the matcher syntax, the normalized
 * entry — is in `migrate-core.ts` and `migrate-types.ts` rather than here,
 * because Kimi's hooks are written against the same target schema and reuse all
 * of it. `normalizeClaudeHandler` keeps its name for the same reason it keeps
 * this file's history: renaming it would be a change, and this is a move.
 */

import { type PermissionMode, parseRuleText, type SandboxMode } from "@labunbun/agent";
import { McpServerConfigSchema } from "@labunbun/mcp";
import type { RawClaudeCode } from "./claude-read.ts";
import { HooksConfigSchema } from "./hooks.ts";
import {
	DEFAULT_HOOK_TIMEOUT_MS,
	isRecord,
	MAX_HOOK_TIMEOUT_MS,
	normalizeClaudeHooks,
	placeholderNote,
	reportUnhandledKeys,
	summarizeNames,
	urlCredentialProblem,
} from "./migrate-core.ts";
import type {
	ClaimEnv,
	ClaimHooks,
	ClaimModePair,
	ClaimPermissionList,
	ClaimScalar,
	MigrationItem,
} from "./migrate-types.ts";

export { normalizeClaudeHooks } from "./migrate-core.ts";

import {
	CLAUDE_SETTINGS_HANDLED,
	CLAUDE_STATE_HANDLED,
	looksLikeSecretName,
	looksLikeSecretValue,
	resolveModelReference,
	STATE_TELEMETRY_KEYS,
} from "./migrate-types.ts";
import type { RawSettingsInput } from "./settings.ts";

/**
 * Claude Code's `permissions.defaultMode` → this build's two mode axes.
 *
 * `manual` is an older spelling of `default`. `auto` is deliberately absent: it
 * means a classifier decides, and the nearest mode here (`ask`) means the
 * opposite — a human decides — so carrying it over under a different name would
 * be a lie about what the session will do.
 *
 * `acceptEdits` maps to `ask`, which is narrower than what it says: this build
 * has no "edits run, everything else asks" mode, and an import that silently
 * widened writes to unasked would be the worse error of the two. The report line
 * says so in those words rather than calling it a rename.
 *
 * `bypassPermissions` was one value doing two jobs — never ask, and no
 * confinement — which is why it is the one row that maps to the unconfined
 * sandbox. Claude Code's own `sandbox` object is a separate axis over there too
 * (`danger-full-access` replaced it), and when that object is present it wins:
 * see {@link planClaudeSandbox}.
 *
 * Exported for the row count, not for the values: a row added here without a
 * line in the mapper test's table is an import whose claim nobody has checked.
 */
export const CLAUDE_PERMISSION_MODES: Record<string, { mode: PermissionMode; sandbox: SandboxMode }> = {
	default: { mode: "ask", sandbox: "workspace-write" },
	manual: { mode: "ask", sandbox: "workspace-write" },
	plan: { mode: "plan", sandbox: "workspace-write" },
	acceptEdits: { mode: "ask", sandbox: "workspace-write" },
	bypassPermissions: { mode: "agent", sandbox: "danger-full-access" },
};

/** Tool names that exist in this build and can be named by a bare permission rule. */
const TARGET_RULE_TOOLS: ReadonlySet<string> = new Set([
	"AskUserQuestion",
	"Bash",
	"BashOutput",
	"CompareArtifacts",
	"DetectReverseEngines",
	"Digest",
	"Edit",
	"EnterPlanMode",
	"ExitPlanMode",
	"Glob",
	"Grep",
	"InspectArtifact",
	"InspectBinary",
	"InspectSourceMap",
	"InspectSqlite",
	"InspectWebCapture",
	"KillBash",
	"LS",
	"NotebookEdit",
	"Read",
	"RepoMap",
	"Skill",
	"Task",
	"TaskCreate",
	"TaskGet",
	"TaskList",
	"TaskStop",
	"TaskUpdate",
	"WebFetch",
	"WebSearch",
	"Write",
]);

/** Tools whose rules can carry a specifier this build actually evaluates. */
const SPECIFIER_RULE_TOOLS: ReadonlySet<string> = new Set(["Bash", "Edit", "NotebookEdit", "Read", "Write"]);

/** Renamed tools: Claude's name on the left, this build's name on the right. */
const CLAUDE_RULE_TOOL_MAP: Readonly<Record<string, string>> = {
	KillShell: "KillBash",
};

type RuleTranslation = { rules: string[]; rewritten: boolean } | { error: string };

function translateClaudePathSpecifier(tool: string, specifier: string): string {
	// Claude's leading `//` means "absolute from the filesystem root". This
	// build's path matcher treats a leading `/` as absolute already, and `//`
	// would be read as an empty first segment.
	if (specifier.startsWith("//")) return `${tool}(${specifier.slice(1)})`;
	return `${tool}(${specifier})`;
}

/**
 * Translate one Claude Code permission rule to this build's grammar.
 *
 * Claude's `Bash(prefix:*)` prefix form is not literally understood by the
 * target's wildcard matcher (`:` is a literal there), so it becomes two rules:
 * the exact command and the command with arguments. Unknown tools or shapes
 * are refused rather than copied as a rule that silently never matches —
 * especially dangerous for a deny rule.
 */
export function translateClaudePermissionRule(text: string): RuleTranslation {
	const parsed = parseRuleText(text);
	if (!parsed) return { error: "not in the Tool(specifier) form this build parses" };
	const originalTool = parsed.toolName;
	let tool = originalTool;
	if (tool.startsWith("mcp__")) {
		if (!/^mcp__[A-Za-z0-9_-]+(__[A-Za-z0-9_*-]+)?$/.test(tool)) {
			return { error: `MCP rule "${originalTool}" is not in the mcp__server__tool shape` };
		}
		if (parsed.specifier !== undefined) return { error: "MCP rules here carry no specifier" };
	} else if (tool === "*") {
		if (parsed.specifier !== undefined) return { error: "a wildcard tool rule cannot carry a specifier" };
		return { rules: ["*"], rewritten: false };
	} else {
		tool = CLAUDE_RULE_TOOL_MAP[originalTool] ?? originalTool;
		if (!TARGET_RULE_TOOLS.has(tool)) {
			return { error: `tool "${originalTool}" has no rule here` };
		}
	}
	if (parsed.specifier === undefined) return { rules: [tool], rewritten: tool !== originalTool };
	const specifier = parsed.specifier.trim();
	if (specifier.length === 0) return { error: "empty specifier" };

	if (specifier.includes(":*")) {
		if (tool !== "Bash" || !specifier.endsWith(":*")) {
			return { error: "the :* prefix syntax is only translated for Bash rules" };
		}
		const prefix = specifier.slice(0, -2).trim();
		if (prefix.length === 0) return { error: "Bash(:*) names no command prefix" };
		return { rules: [`Bash(${prefix})`, `Bash(${prefix} *)`], rewritten: true };
	}

	if (tool.startsWith("mcp__")) {
		return { error: "MCP rules here carry no specifier" };
	}
	if (!SPECIFIER_RULE_TOOLS.has(tool)) {
		return {
			error: `specifier rules for "${originalTool}" are not evaluated by this build; only a bare "${tool}" rule is enforced`,
		};
	}
	const translated = translateClaudePathSpecifier(tool, specifier);
	return { rules: [translated], rewritten: tool !== originalTool || translated !== text.trim() };
}

const ENDPOINT_ENV = /(?:^|_)(?:BASE_URL|PROXY|ENDPOINT|HOST)(?:$|_)/i;

function envDetail(name: string, value: string): string | undefined {
	if (ENDPOINT_ENV.test(name)) {
		return "copied verbatim — this variable can change a provider endpoint or proxy; review it before using the imported configuration";
	}
	if (looksLikeSecretValue(value)) return "copied verbatim — value looks like a credential";
	return undefined;
}

function redactForReport(command: string): string {
	const redacted = command
		.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, "$1[REDACTED]@")
		.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{6,}=*/gi, "$1[REDACTED]")
		.replace(/\b(sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{6,}|AIza[0-9A-Za-z_-]{6,})/g, "[REDACTED]")
		.replace(
			/\b([A-Za-z0-9_-]*(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH)[A-Za-z0-9_-]*\s*[:=]\s*)(?:Bearer\s+)?[^\s"']+/gi,
			"$1[REDACTED]",
		)
		.replace(/\s+/g, " ")
		.trim();
	return redacted.length > 80 ? `${redacted.slice(0, 79)}…` : redacted;
}

/** Map Claude Code's `permissions` block onto this build's, sub-key by sub-key. */
function planClaudePermissions(
	settings: Record<string, unknown>,
	items: MigrationItem[],
	claimModePair: ClaimModePair,
	claimPermissionList: ClaimPermissionList,
	allowDangerous: boolean,
): void {
	const permissions = isRecord(settings.permissions) ? settings.permissions : undefined;
	if (!permissions) return;
	const from = "~/.claude/settings.json → permissions";

	const mode = typeof permissions.defaultMode === "string" ? permissions.defaultMode.trim() : "";
	if (mode) {
		const mapped = CLAUDE_PERMISSION_MODES[mode];
		if (mapped) {
			const dangerous = mapped.mode === "agent" || mapped.sandbox === "danger-full-access";
			if (dangerous && !allowDangerous) {
				claimModePair(
					"claude-code",
					"ask",
					"workspace-write",
					`${from}.defaultMode ("${mode}")`,
					`source requested "${mode}" (never ask, unconfined); downgraded to "ask" + "workspace-write" for safety — pass --allow-dangerous to carry the dangerous posture exactly`,
					"downgrade",
				);
			} else {
				claimModePair(
					"claude-code",
					mapped.mode,
					mapped.sandbox,
					`${from}.defaultMode ("${mode}")`,
					mode === "acceptEdits"
						? 'mapped to "ask": this build has no mode that applies edits without asking, so a write is asked like everything else. Narrower than the mode it replaced, deliberately'
						: `mapped to "${mapped.mode}"`,
				);
			}
		} else {
			items.push({
				source: "claude-code",
				from: `${from}.defaultMode ("${mode}")`,
				to: "—",
				action: "skip",
				detail:
					mode === "auto"
						? '"auto" has no equivalent here: it is a classifier that approves calls it judges safe, and the nearest mode, "ask", is the opposite — a person decides'
						: "no permission mode here corresponds to this value — the session keeps the mode it would otherwise start in",
				containsSecret: false,
			});
		}
	}

	// A rule list the target cannot parse is a list that would take effect
	// silently as nothing; translate and validate every rule before claiming it.
	for (const behavior of ["allow", "deny"] as const) {
		const list = permissions[behavior];
		if (!Array.isArray(list)) continue;
		const rules = list.filter((rule): rule is string => typeof rule === "string" && rule.trim() !== "");
		if (rules.length === 0) continue;
		const translated: string[] = [];
		const failures: string[] = [];
		let rewritten = false;
		for (const rule of rules) {
			const result = translateClaudePermissionRule(rule);
			if ("error" in result) {
				failures.push(`${rule} (${result.error})`);
			} else {
				translated.push(...result.rules);
				rewritten = rewritten || result.rewritten;
			}
		}
		if (failures.length > 0) {
			items.push({
				source: "claude-code",
				from: `${from}.${behavior}`,
				to: "—",
				action: "skip",
				detail:
					`${failures.length} of ${rules.length} rule(s) not imported because this build cannot represent them safely: ` +
					`${summarizeNames(failures, 3)}` +
					(behavior === "deny"
						? " — these DENY rules will NOT be enforced here; review and rewrite them with /permissions"
						: ""),
				containsSecret: false,
			});
		}
		if (translated.length > 0) {
			claimPermissionList(
				"claude-code",
				behavior,
				translated,
				`${from}.${behavior}`,
				`${translated.length} rule(s) mapped after Claude syntax validation; a Bash rule matches the whole command line here, so a chained command counts as a match too${
					behavior === "allow" ? " — review broad allows with /permissions" : ""
				}`,
				rewritten ? "downgrade" : "map",
			);
		}
	}

	const dirs = permissions.additionalDirectories;
	if (Array.isArray(dirs)) {
		const paths = dirs.filter((dir): dir is string => typeof dir === "string" && dir.trim() !== "");
		if (paths.length > 0) {
			claimPermissionList(
				"claude-code",
				"additionalDirectories",
				paths,
				`${from}.additionalDirectories`,
				`${paths.length} path(s) added to the directories this session may work in`,
			);
		}
	}

	const ask = permissions.ask;
	if (Array.isArray(ask) && ask.length > 0) {
		items.push({
			source: "claude-code",
			from: `${from}.ask`,
			to: "—",
			action: "skip",
			detail: `${ask.length} rule(s) did not come across: there is no ask tier here, and a call that is neither denied nor allowed simply runs under the session's permission mode — move the ones you still want to be asked about into permissions.deny`,
			containsSecret: false,
		});
	}

	const lockdown = permissions.disableBypassPermissionsMode;
	if (lockdown !== undefined) {
		items.push({
			source: "claude-code",
			from: `${from}.disableBypassPermissionsMode`,
			to: "—",
			action: "downgrade",
			detail: `not written to ~/.labunbun/settings.json: this key is honoured only from the policy tier, where the file being restricted cannot lift its own restriction — put "disableBypassPermissionsMode": ${JSON.stringify(lockdown)} in ~/.labunbun/managed-settings.json instead`,
			containsSecret: false,
		});
	}
}

/**
 * Claude Code's `sandbox` object → this build's sandbox axis.
 *
 * Claude Code already treats confinement as separate from approval, which is
 * why this build does: `permissions.defaultMode` decides who answers, `sandbox`
 * decides what Bash may touch. `examples/settings/settings-bash-sandbox.json:3`
 * is the shape, and the two switches that matter are `enabled` and
 * `filesystem.disabled` (the latter added in `CHANGELOG.md:543`, "skip
 * filesystem isolation while keeping network egress control").
 *
 * `filesystem.disabled: true` maps to `danger-full-access`, and the report says
 * the other half of that sentence out loud: the network egress control it pairs
 * with there has no counterpart on this axis, which covers the filesystem only.
 * Importing it as though it had would be the exact overclaim this build's own
 * `/doctor` text warns against.
 *
 * `autoAllowBashIfSandboxed` is the opposite axis's business — it decides
 * whether a sandboxed Bash still prompts — so it is reported as unread rather
 * than guessed at.
 */
function planClaudeSandbox(
	settings: Record<string, unknown>,
	items: MigrationItem[],
	claimScalar: ClaimScalar,
	allowDangerous: boolean,
): void {
	const sandbox = isRecord(settings.sandbox) ? settings.sandbox : undefined;
	if (!sandbox) return;
	const from = "~/.claude/settings.json → sandbox";

	const filesystem = isRecord(sandbox.filesystem) ? sandbox.filesystem : undefined;
	const disabled = filesystem?.disabled === true;
	if (disabled) {
		if (allowDangerous) {
			claimScalar(
				"claude-code",
				"sandbox",
				"danger-full-access",
				`${from}.filesystem.disabled`,
				'mapped to "danger-full-access": commands run with no filesystem confinement. The network egress control this pairs with in Claude Code has no counterpart on this axis, which covers the filesystem only — nothing was imported for it',
			);
		} else {
			claimScalar(
				"claude-code",
				"sandbox",
				"workspace-write",
				`${from}.filesystem.disabled`,
				'source disabled the sandbox filesystem isolation; downgraded to "workspace-write" for safety — pass --allow-dangerous to carry the unrestricted sandbox exactly',
				"downgrade",
			);
		}
	} else if (sandbox.enabled === false) {
		if (allowDangerous) {
			claimScalar(
				"claude-code",
				"sandbox",
				"danger-full-access",
				`${from}.enabled`,
				'mapped to "danger-full-access": the sandbox is off there, so Bash is unconfined here too',
			);
		} else {
			claimScalar(
				"claude-code",
				"sandbox",
				"workspace-write",
				`${from}.enabled`,
				'source turned the sandbox off; downgraded to "workspace-write" for safety — pass --allow-dangerous to carry the unrestricted sandbox exactly',
				"downgrade",
			);
		}
	} else {
		claimScalar(
			"claude-code",
			"sandbox",
			"workspace-write",
			from,
			'mapped to "workspace-write": the sandbox is on there, so commands run confined here too',
		);
	}

	if (typeof sandbox.autoAllowBashIfSandboxed === "boolean") {
		items.push({
			source: "claude-code",
			from: `${from}.autoAllowBashIfSandboxed`,
			to: "—",
			action: "skip",
			detail:
				"not imported: it decides whether a sandboxed command still gets asked about, which is the permission mode's question rather than the sandbox's. There is no mode here that pairs a confined session with auto-approved commands",
			containsSecret: false,
		});
	}
}

/** Map source hooks onto the target's hook config, reporting what cannot run. */
function planClaudeHooks(
	settings: Record<string, unknown>,
	items: MigrationItem[],
	claimHooks: ClaimHooks,
	existing: RawSettingsInput,
	force: boolean,
): void {
	if (settings.hooks === undefined) return;
	// An empty block is not a hook file with nothing runnable; it is nothing.
	if (isRecord(settings.hooks) && Object.keys(settings.hooks).length === 0) return;
	const from = "~/.claude/settings.json → hooks";
	const normalized = normalizeClaudeHooks(settings.hooks);
	const losses: string[] = [];
	if (normalized.droppedEvents.length > 0) {
		losses.push(
			`${normalized.droppedEvents.length} event(s) with no hook here (${summarizeNames(normalized.droppedEvents)})`,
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
			`${normalized.clampedTimeouts} timeout(s) longer than the ${MAX_HOOK_TIMEOUT_MS / 1000} s this build waits, clamped to it`,
		);
	}

	const events = Object.keys(normalized.config);
	if (events.length === 0) {
		items.push({
			source: "claude-code",
			from,
			to: "—",
			action: "skip",
			detail:
				losses.length > 0
					? `nothing here would run: ${losses.join("; ")}`
					: "no hook in this file has a command this build could run",
			containsSecret: false,
		});
		return;
	}
	if (!HooksConfigSchema.safeParse(normalized.config).success) {
		items.push({
			source: "claude-code",
			from,
			to: "—",
			action: "skip",
			detail: "hooks are not in a shape this build accepts, even after rewriting",
			containsSecret: false,
		});
		return;
	}
	if (existing.hooks !== undefined && !force) {
		items.push({
			source: "claude-code",
			from,
			to: "—",
			action: "skip",
			detail: "target already defines hooks — kept (use --force to overwrite)",
			containsSecret: false,
		});
		return;
	}
	const entries = events.reduce((count, event) => count + normalized.config[event].length, 0);
	const split =
		normalized.splitMatchers.length > 0
			? `; ${summarizeNames(normalized.splitMatchers)} written as A|B, split into one entry per name`
			: "";
	// Converting a timeout is not a loss — the wait is the one the source asked
	// for — so it belongs beside the rewrite, not in the "not carried" list. The
	// default does have to be said out loud: the source's ten minutes become this
	// build's sixty seconds for every handler that named no timeout of its own.
	const timeouts = [
		normalized.convertedTimeouts > 0
			? `${normalized.convertedTimeouts} timeout(s) converted from the seconds the source writes to milliseconds here`
			: "",
		normalized.untimedHandlers > 0
			? `a handler that names no timeout runs for ${DEFAULT_HOOK_TIMEOUT_MS / 1000} s here, where the source allowed 10 minutes`
			: "",
	]
		.filter(Boolean)
		.join("; ");
	const commands = Object.values(normalized.config).flatMap((groups) =>
		groups.flatMap((group) => group.hooks.map((handler) => handler.command)),
	);
	const previews = commands.map(redactForReport).filter((command) => command.length > 0);
	const runs = previews.length > 0 ? `; runs: ${summarizeNames(previews, 3)}` : "";
	const hooksHaveSecret = commands.some(
		(command) =>
			looksLikeSecretValue(command) ||
			/\b[A-Za-z0-9_-]*(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH)[A-Za-z0-9_-]*\s*[:=]\s*\S+/i.test(command),
	);
	claimHooks(
		"claude-code",
		normalized.config,
		from,
		`${entries} matcher entr(ies) over ${events.length} event(s) rewritten${runs}${split}${timeouts ? `; ${timeouts}` : ""}${losses.length > 0 ? `; not carried: ${losses.join("; ")}` : ""}`,
		losses.length > 0 ? "downgrade" : "map",
		hooksHaveSecret,
	);
}

export function planClaudeCode(
	raw: RawClaudeCode,
	items: MigrationItem[],
	claimEnv: ClaimEnv,
	claimScalar: ClaimScalar,
	claimModePair: ClaimModePair,
	claimPermissionList: ClaimPermissionList,
	claimHooks: ClaimHooks,
	mcpServers: Record<string, unknown>,
	markMcpSecret: (hasSecret: boolean) => void,
	existing: RawSettingsInput,
	existingMcpServers: Record<string, unknown>,
	force: boolean,
	allowDangerous = false,
): void {
	for (const issue of raw.readIssues) {
		items.push({
			source: "claude-code",
			from: issue,
			to: "—",
			action: "skip",
			detail: "source file was not read safely or could not be read; nothing from it was imported",
			containsSecret: false,
		});
	}
	items.push({
		source: "claude-code",
		from: "project-level .claude/",
		to: "—",
		action: "skip",
		detail:
			"not read: this import only carries the user-level ~/.claude tree; project CLAUDE.md, settings, commands, agents, rules and skills stay per-project and should be reviewed there",
		containsSecret: false,
	});
	// env: the settings file first, then the state file. Both hold the same kind
	// of values and either may carry the proxy credentials.
	for (const [file, container] of [
		["~/.claude/settings.json", raw.settings],
		["~/.claude.json", raw.state],
	] as const) {
		const envBlock = container.env;
		if (typeof envBlock !== "object" || envBlock === null || Array.isArray(envBlock)) continue;
		for (const [name, value] of Object.entries(envBlock as Record<string, unknown>)) {
			if (typeof value !== "string") continue;
			claimEnv("claude-code", name, value, `${file} → env.${name}`, "map", envDetail(name, value));
		}
	}

	// model alias
	const modelValue = typeof raw.settings.model === "string" ? raw.settings.model : raw.state.model;
	if (typeof modelValue === "string" && modelValue.trim()) {
		const resolved = resolveModelReference(modelValue);
		if (resolved) {
			claimScalar(
				"claude-code",
				"model",
				resolved,
				`~/.claude/settings.json → model ("${modelValue}")`,
				`resolved to ${resolved}`,
			);
		} else {
			items.push({
				source: "claude-code",
				from: `~/.claude/settings.json → model ("${modelValue}")`,
				to: "—",
				action: "skip",
				detail: "no model in the registry matches this name — set a model reference manually",
				containsSecret: false,
			});
		}
	}

	// MCP servers
	const servers = raw.state.mcpServers;
	if (typeof servers === "object" && servers !== null && !Array.isArray(servers)) {
		for (const [name, config] of Object.entries(servers as Record<string, unknown>)) {
			const parsed = McpServerConfigSchema.safeParse(config);
			if (!parsed.success) {
				items.push({
					source: "claude-code",
					from: `~/.claude.json → mcpServers.${name}`,
					to: "—",
					action: "skip",
					detail: "server definition does not match the supported stdio/http shapes",
					containsSecret: false,
				});
				continue;
			}
			if (name in existingMcpServers && !force) {
				items.push({
					source: "claude-code",
					from: `~/.claude.json → mcpServers.${name}`,
					to: "—",
					action: "skip",
					detail: "target already defines a server with this name — kept (use --force to overwrite)",
					containsSecret: false,
				});
				continue;
			}
			const record = config as { headers?: Record<string, string>; env?: Record<string, string>; url?: unknown };
			// The whole record is copied below, `url` included, and a URL is the one
			// credential channel a name-based scan cannot reach: the token is not under
			// a secret-shaped key, it is inside the one string every importer treats as
			// a safe identifier. `headers` and `env` are dropped whole and the server
			// survives; a URL cannot be — `https://alice:pw@host/sse` with the userinfo
			// removed is a different address pointing at nothing — so the server is not
			// carried across. `containsSecret` is `true` although nothing is written:
			// the value this line is about was one. No `markMcpSecret`, because no file
			// receives it.
			if (typeof record.url === "string") {
				const problem = urlCredentialProblem(record.url);
				if (problem !== null) {
					items.push({
						source: "claude-code",
						from: `~/.claude.json → mcpServers.${name}`,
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
			const placeholder = placeholderNote(record as Record<string, unknown>);
			mcpServers[name] = config;
			markMcpSecret(secret);
			const copied = secret ? "copied verbatim, including credential headers" : "copied verbatim";
			items.push({
				source: "claude-code",
				from: `~/.claude.json → mcpServers.${name}`,
				to: `~/.labunbun/.mcp.json → mcpServers.${name}`,
				action: placeholder ? "downgrade" : "map",
				detail: placeholder ? `${copied} — ${placeholder}` : copied,
				containsSecret: secret,
			});
		}
	}

	// Each `projects` entry holds that project's local-scope MCP servers —
	// `services/mcp/config.ts` reads them for scope `local`. This build has no
	// local scope: its servers live in `<cwd>/.mcp.json`, which is the
	// repository's file, or in `~/.labunbun/.mcp.json`, which serves every
	// project. A local server fits neither — carrying it into the second runs it
	// everywhere — so each one is named, with both doors spelled out.
	const projects = raw.state.projects;
	if (isRecord(projects)) {
		for (const [project, entry] of Object.entries(projects)) {
			const local = isRecord(entry) && isRecord(entry.mcpServers) ? Object.keys(entry.mcpServers) : [];
			for (const name of local) {
				items.push({
					source: "claude-code",
					from: `~/.claude.json → projects["${project}"].mcpServers.${name}`,
					to: "—",
					action: "skip",
					detail:
						"local-scope server: the source holds it for this one project and there is no local scope here — " +
						"copy it into <cwd>/.mcp.json to keep it to this project (that file belongs to the repository), or " +
						"into ~/.labunbun/.mcp.json to have it everywhere",
					containsSecret: false,
				});
			}
		}
		items.push({
			source: "claude-code",
			from: "~/.claude.json → projects",
			to: "—",
			action: "skip",
			detail:
				"per-project bookkeeping — run history and onboarding flags, none of it configuration this build reads; " +
				"the local-scope MCP servers it also holds are named one by one when there are any",
			containsSecret: false,
		});
	}

	// fallback model: the source names one, the target keeps a list.
	const fallback = typeof raw.settings.fallbackModel === "string" ? raw.settings.fallbackModel : undefined;
	if (fallback?.trim()) {
		const resolved = resolveModelReference(fallback);
		if (resolved) {
			claimScalar(
				"claude-code",
				"fallbackModels",
				[resolved],
				`~/.claude/settings.json → fallbackModel ("${fallback}")`,
				`resolved to ${resolved}`,
			);
		} else {
			items.push({
				source: "claude-code",
				from: `~/.claude/settings.json → fallbackModel ("${fallback}")`,
				to: "—",
				action: "skip",
				detail:
					"no model in the registry matches this name — set fallbackModels manually if you want it tried after the primary",
				containsSecret: false,
			});
		}
	}

	planClaudePermissions(raw.settings, items, claimModePair, claimPermissionList, allowDangerous);
	planClaudeSandbox(raw.settings, items, claimScalar, allowDangerous);
	planClaudeHooks(raw.settings, items, claimHooks, existing, force);

	if (raw.settings.effortLevel !== undefined) {
		items.push({
			source: "claude-code",
			from: "~/.claude/settings.json → effortLevel",
			to: "—",
			action: "skip",
			detail: "thinking level here is one session-wide setting — set it with /think; this value is not carried",
			containsSecret: false,
		});
	}
	if (raw.settings.enabledPlugins !== undefined) {
		// The old wording claimed skills and MCP servers covered the same ground.
		// They do not: a plugin is where all of those live at once — its skills,
		// agents, commands, hooks and MCP servers — and nothing under a plugin's
		// directory is read by this import. Naming the enabled ones at least says
		// what is on the other side of the gap.
		const enabled = isRecord(raw.settings.enabledPlugins)
			? Object.entries(raw.settings.enabledPlugins)
					.filter(([, on]) => on === true)
					.map(([id]) => id)
			: null;
		const names =
			enabled === null
				? ""
				: enabled.length > 0
					? `; enabled in the source: ${summarizeNames(enabled)}`
					: "; none of them is enabled in the source";
		items.push({
			source: "claude-code",
			from: "~/.claude/settings.json → enabledPlugins",
			to: "—",
			action: "skip",
			detail:
				"no plugin system here, and nothing under a plugin's own directory is read — a plugin carries skills, " +
				`agents, commands, hooks and MCP servers, none of which this import takes from it${names}`,
			containsSecret: false,
		});
	}
	for (const key of Object.keys(raw.state)) {
		if (!STATE_TELEMETRY_KEYS.has(key)) continue;
		items.push({
			source: "claude-code",
			from: `~/.claude.json → ${key}`,
			to: "—",
			action: "skip",
			detail: "usage statistics and runtime bookkeeping, not configuration",
			containsSecret: false,
		});
	}

	// Everything else, so that no key is absent from the report without saying
	// so. One line per file, names only: the user's settings may hold values
	// this importer has no business printing.
	reportUnhandledKeys("claude-code", raw.settings, CLAUDE_SETTINGS_HANDLED, "~/.claude/settings.json", items);
	reportUnhandledKeys("claude-code", raw.state, CLAUDE_STATE_HANDLED, "~/.claude.json", items);
}
