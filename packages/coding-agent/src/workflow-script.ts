/**
 * The workflow script runner: one async function body, a handful of hooks, and
 * a sandbox with no way out.
 *
 * The script is JavaScript, evaluated in a fresh `node:vm` context whose only
 * globals are the hooks below. There is no `process`, no `require`, no
 * `fetch`, and no filesystem — a workflow orchestrates agents, and everything
 * else is the agents' job. Two built-ins are deliberately broken:
 *
 * - `Date` and `Math.random()` throw. Resume depends on the script replaying
 *   the same calls in the same order, and a script that calls either would make
 *   the second run a different run. Timestamps belong in `args` or the result.
 *
 * `agent()` resolves errors to `null` instead of rejecting, so a failed call
 * drops out of a `.filter(Boolean)` rather than taking the whole script down.
 * `parallel()` and `pipeline()` follow the same rule per item. A stage that
 * throws is reported, not hidden: the harness² lesson that a missing result is
 * never evidence of success.
 */
import { availableParallelism } from "node:os";
import vm from "node:vm";
import { THINKING_LEVELS, type ThinkingLevel } from "@labunbun/ai";
import { checkWorkflowSchemaShape, type WorkflowJsonSchema } from "./workflow-schema.ts";

/** A runaway-loop backstop set far above any real workflow. */
export const MAX_WORKFLOW_AGENTS = 1000;
/** The largest list one `parallel()` or `pipeline()` call accepts. */
export const MAX_WORKFLOW_ITEMS = 4096;
/** How the synchronous part of a script may run before the vm cuts it off. */
export const WORKFLOW_SYNC_TIMEOUT_MS = 5000;

/** Concurrent agents: enough to use a laptop without starving it. */
export function workflowConcurrency(): number {
	return Math.max(1, Math.min(16, availableParallelism() - 2));
}

/** Whether an agent failure looks like provider throttling rather than a bad task. */
export function isWorkflowThrottleError(error: string | undefined): boolean {
	if (!error) return false;
	return /\b(?:429|rate[ -]?limit(?:ed|ing)?|too many requests|quota exceeded|resource[ _]exhausted)\b|overloaded|throttl/i.test(
		error,
	);
}

export class WorkflowAbortedError extends Error {
	constructor() {
		super("Workflow aborted");
		this.name = "WorkflowAbortedError";
	}
}

export interface WorkflowMeta {
	name?: string;
	description?: string;
	whenToUse?: string;
}

export interface WorkflowAgentRequest {
	prompt: string;
	label: string;
	phase?: string;
	schema?: WorkflowJsonSchema;
	model?: string;
	effort?: ThinkingLevel;
	agentType?: string;
	isolation?: "worktree";
}

export interface WorkflowAgentOutcome {
	ok: boolean;
	value?: unknown;
	cached?: boolean;
	error?: string;
}

export type WorkflowAgentFn = (request: WorkflowAgentRequest, signal: AbortSignal) => Promise<WorkflowAgentOutcome>;

export interface RunWorkflowScriptOptions {
	script: string;
	args?: unknown;
	agent: WorkflowAgentFn;
	signal: AbortSignal;
	maxAgents?: number;
	concurrency?: number;
	/** Progress lines, one call per line; the caller prefixes the run's name. */
	report?: (line: string) => void;
	timeoutMs?: number;
}

export interface WorkflowScriptResult {
	value: unknown;
	meta: WorkflowMeta | null;
	agentsRun: number;
	agentsCached: number;
	agentsFailed: number;
	logs: string[];
	phases: string[];
	truncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * An error's sentence, including one thrown inside the vm: a value from another
 * realm is not `instanceof Error` here, but it is still an error with a message,
 * and reading it keeps the script's own words instead of `Error: <words>`.
 */
export function formatWorkflowError(error: unknown): string {
	if (error !== null && typeof error === "object" && "message" in error) {
		const message = (error as { message: unknown }).message;
		if (typeof message === "string") return message;
	}
	return String(error);
}

function messageOf(error: unknown): string {
	return formatWorkflowError(error);
}

/** Replace a source range with spaces, keeping newlines so line numbers stay put. */
function maskRange(script: string, start: number, end: number): string {
	const masked = script.slice(start, end).replace(/[^\n]/g, " ");
	return script.slice(0, start) + masked + script.slice(end);
}

interface MetaLiteral {
	start: number;
	end: number;
	literal: string;
}

/**
 * Blank out everything that is not code — comments, string literals and
 * template literals — keeping newlines so every index still points at the same
 * place in the original script. The meta declaration and the `export` guard are
 * statements, so a mention of either inside a comment or a string must not be
 * mistaken for one.
 */
function maskNonCode(script: string): string {
	let out = "";
	let mode: "code" | "'" | '"' | "`" | "line" | "block" = "code";
	for (let index = 0; index < script.length; index++) {
		const char = script[index];
		const next = script[index + 1];
		if (mode === "code") {
			if (char === "/" && next === "/") {
				mode = "line";
				out += "  ";
				index++;
				continue;
			}
			if (char === "/" && next === "*") {
				mode = "block";
				out += "  ";
				index++;
				continue;
			}
			if (char === "'" || char === '"' || char === "`") {
				mode = char;
				out += " ";
				continue;
			}
			out += char;
			continue;
		}
		if (mode === "line") {
			if (char === "\n") {
				mode = "code";
				out += "\n";
			} else out += " ";
			continue;
		}
		if (mode === "block") {
			if (char === "*" && next === "/") {
				mode = "code";
				out += "  ";
				index++;
				continue;
			}
			out += char === "\n" ? "\n" : " ";
			continue;
		}
		// Inside a string or template: keep the length and the newlines, drop the text.
		if (char === "\\") {
			out += "  ";
			index++;
			continue;
		}
		if (char === mode) mode = "code";
		out += char === "\n" ? "\n" : " ";
	}
	return out;
}

/** Find `export const meta = <object literal>` and the extent of the statement. */
function findMetaLiteral(script: string): MetaLiteral | undefined {
	const code = maskNonCode(script);
	const declaration = /(^|\n)([ \t]*)export\s+const\s+meta\s*=\s*/g.exec(code);
	if (!declaration) return undefined;
	const start = declaration.index + declaration[1].length;
	let index = declaration.index + declaration[0].length;
	while (index < script.length && /\s/.test(code[index])) index++;
	if (code[index] !== "{") return undefined;
	const literalStart = index;
	let depth = 0;
	let mode: "code" | "'" | '"' | "`" | "line" | "block" = "code";
	for (; index < script.length; index++) {
		const char = script[index];
		const next = script[index + 1];
		if (mode === "line") {
			if (char === "\n") mode = "code";
			continue;
		}
		if (mode === "block") {
			if (char === "*" && next === "/") {
				mode = "code";
				index++;
			}
			continue;
		}
		if (mode === "'" || mode === '"' || mode === "`") {
			if (char === "\\") {
				index++;
				continue;
			}
			if (char === mode) mode = "code";
			continue;
		}
		if (char === "/" && next === "/") {
			mode = "line";
			index++;
			continue;
		}
		if (char === "/" && next === "*") {
			mode = "block";
			index++;
			continue;
		}
		if (char === "'" || char === '"' || char === "`") {
			mode = char;
			continue;
		}
		if (char === "{") {
			depth++;
			continue;
		}
		if (char === "}") {
			depth--;
			if (depth === 0) return { start, end: index + 1, literal: script.slice(literalStart, index + 1) };
		}
	}
	return undefined;
}

function evaluateMeta(literal: string): WorkflowMeta {
	// Null-prototype context: the contextified global's constructor is the guest
	// Object, and string code generation is disabled, so a getter cannot reach
	// the host realm through `this.constructor.constructor`.
	const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
	let value: unknown;
	try {
		value = vm.runInContext(`(${literal})`, context, { timeout: 1000 });
	} catch (error) {
		throw new Error(`meta must be a pure object literal (${messageOf(error)})`);
	}
	if (!isRecord(value)) throw new Error("meta must be an object literal");
	const meta: WorkflowMeta = {};
	for (const key of ["name", "description", "whenToUse"] as const) {
		const field = value[key];
		if (field === undefined) continue;
		if (typeof field !== "string") throw new Error(`meta.${key} must be a string`);
		meta[key] = field;
	}
	return meta;
}

export interface ParsedWorkflowScript {
	/** The script body with the meta statement blanked out. */
	body: string;
	meta: WorkflowMeta | null;
	error?: string;
}

/**
 * Split a saved workflow script into its meta and its body. The meta is data,
 * not code: it is evaluated in its own empty context so a saved definition can
 * be described without running the workflow it describes.
 */
export function parseWorkflowScript(script: string): ParsedWorkflowScript {
	const found = findMetaLiteral(script);
	let meta: WorkflowMeta | null = null;
	let body = script;
	if (found) {
		try {
			meta = evaluateMeta(found.literal);
		} catch (error) {
			return { body: script, meta: null, error: `Invalid workflow meta: ${messageOf(error)}` };
		}
		body = maskRange(script, found.start, found.end);
	}
	if (/(^|\n)\s*export\s+/.test(maskNonCode(body))) {
		return { body, meta, error: "workflow scripts run as a function body; only `export const meta` is supported" };
	}
	return { body, meta };
}

/** Render one `log()` or `console.log()` argument for the progress display. */
function renderLogValue(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "undefined";
	if (value === null) return "null";
	try {
		const text = JSON.stringify(value);
		if (text !== undefined) return text;
	} catch {
		// Fall through to String.
	}
	return String(value);
}

/**
 * An adaptive counting gate: up to `max` holders run at once, the rest wait in
 * order. It starts at one and grows one slot after each limit's worth of
 * successes (capped by `max`), so a workflow scales horizontally as work
 * proves healthy. A throttling failure (429, rate limit, quota, overload)
 * halves the limit — once per burst, so concurrent failures do not collapse
 * it to one — and later successes ramp it back up. Waiting is abort-aware: a
 * queued call must not keep the run alive after the user interrupts.
 */
export class WorkflowGate {
	#max: number;
	#limit = 1;
	#active = 0;
	#successes = 0;
	#backoff = false;
	#waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];

	constructor(max: number) {
		this.#max = Math.max(1, max);
		this.#limit = Math.min(this.#max, 1);
	}

	get limit(): number {
		return this.#limit;
	}

	async acquire(signal: AbortSignal): Promise<void> {
		if (signal.aborted) throw new WorkflowAbortedError();
		if (this.#active < this.#limit) {
			this.#active++;
			return;
		}
		await new Promise<void>((resolve, reject) => {
			const waiter = { resolve, reject };
			const onAbort = () => {
				const at = this.#waiters.indexOf(waiter);
				if (at >= 0) this.#waiters.splice(at, 1);
				reject(new WorkflowAbortedError());
			};
			signal.addEventListener("abort", onAbort, { once: true });
			this.#waiters.push({
				resolve: () => {
					signal.removeEventListener("abort", onAbort);
					resolve();
				},
				reject: (error) => {
					signal.removeEventListener("abort", onAbort);
					reject(error);
				},
			});
		});
	}

	/** Release a permit; `ok` is whether the agent run finished successfully. */
	release(ok: boolean, throttled = false): void {
		this.#active = Math.max(0, this.#active - 1);
		if (throttled) {
			this.#successes = 0;
			if (!this.#backoff && this.#limit > 1) {
				this.#limit = Math.max(1, Math.floor(this.#limit / 2));
			}
			this.#backoff = true;
		} else if (ok) {
			this.#backoff = false;
			this.#successes++;
			if (this.#limit < this.#max && this.#successes >= Math.max(2, this.#limit)) {
				this.#limit++;
				this.#successes = 0;
			}
		} else {
			this.#successes = 0;
		}
		this.#pump();
	}

	#pump(): void {
		while (this.#active < this.#limit) {
			const waiter = this.#waiters.shift();
			if (!waiter) break;
			this.#active++;
			waiter.resolve();
		}
	}
}

/** Run a workflow script to completion. Throws when the script itself throws. */
export async function runWorkflowScript(options: RunWorkflowScriptOptions): Promise<WorkflowScriptResult> {
	const parsed = parseWorkflowScript(options.script);
	if (parsed.error) throw new Error(parsed.error);
	const signal = options.signal;
	const logs: string[] = [];
	const phases: string[] = [];
	const report = (line: string) => options.report?.(line);
	const maxAgents = Math.max(1, Math.min(options.maxAgents ?? MAX_WORKFLOW_AGENTS, MAX_WORKFLOW_AGENTS));
	const concurrency = Math.max(1, options.concurrency ?? workflowConcurrency());
	// One gate for every agent in the run, not one per parallel() call: nested
	// parallel/pipeline stages must share the same cap, or 10 outer items each
	// fanning out 10 ways would spawn 100 at once. The gate wraps the agent call
	// itself, never a stage, so a stage waiting on nested calls holds no permit
	// and cannot deadlock against them.
	const gate = new WorkflowGate(concurrency);

	let agentsStarted = 0;
	let agentsRun = 0;
	let agentsCached = 0;
	let agentsFailed = 0;
	let truncated = false;
	let currentPhase: string | undefined;

	const log = (value: unknown) => {
		const text = renderLogValue(value);
		logs.push(text);
		for (const line of text.split("\n")) report(line);
	};

	const phase = (title: unknown) => {
		if (typeof title !== "string" || title.trim() === "") throw new Error("phase(title) needs a non-empty string");
		currentPhase = title.trim();
		if (!phases.includes(currentPhase)) phases.push(currentPhase);
		report(`▸ phase: ${currentPhase}`);
	};

	const agent = async (prompt: unknown, rawOptions?: unknown): Promise<unknown> => {
		if (typeof prompt !== "string" || prompt.trim() === "") {
			throw new Error("agent(prompt): prompt must be a non-empty string");
		}
		if (signal.aborted) throw new WorkflowAbortedError();
		if (rawOptions !== undefined && rawOptions !== null && !isRecord(rawOptions)) {
			throw new Error("agent(prompt, options): options must be an object");
		}
		const callOptions = (rawOptions ?? {}) as Record<string, unknown>;
		let schema: WorkflowJsonSchema | undefined;
		if (callOptions.schema !== undefined) {
			if (!isRecord(callOptions.schema)) throw new Error("agent(): schema must be a JSON Schema object");
			const shapeError = checkWorkflowSchemaShape(callOptions.schema);
			if (shapeError) throw new Error(`agent(): ${shapeError}`);
			schema = callOptions.schema;
		}
		const effort = callOptions.effort;
		if (
			effort !== undefined &&
			!(typeof effort === "string" && (THINKING_LEVELS as readonly string[]).includes(effort))
		) {
			throw new Error(`agent(): effort must be one of ${THINKING_LEVELS.join(", ")}`);
		}
		const model = callOptions.model;
		if (model !== undefined && (typeof model !== "string" || model.trim() === "")) {
			throw new Error("agent(): model must be a model reference string");
		}
		const agentType = callOptions.agentType;
		if (agentType !== undefined && (typeof agentType !== "string" || agentType.trim() === "")) {
			throw new Error("agent(): agentType must be an agent definition name");
		}
		const isolation = callOptions.isolation;
		if (isolation !== undefined && isolation !== "worktree") {
			throw new Error('agent(): isolation must be "worktree"');
		}
		const labelValue = callOptions.label;
		const label =
			typeof labelValue === "string" && labelValue.trim() !== "" ? labelValue.trim() : `agent ${agentsStarted + 1}`;
		const callPhase =
			typeof callOptions.phase === "string" && callOptions.phase.trim() !== ""
				? callOptions.phase.trim()
				: currentPhase;
		if (agentsStarted >= maxAgents) {
			truncated = true;
			report(`! agent budget reached (${maxAgents}); refusing "${label}"`);
			throw new Error(`Workflow agent budget reached (${maxAgents} agents); this call was refused.`);
		}
		agentsStarted++;
		report(`· ${label}${callPhase ? ` [${callPhase}]` : ""}`);
		let outcome: WorkflowAgentOutcome;
		let succeeded = false;
		let throttled = false;
		await gate.acquire(signal);
		try {
			outcome = await options.agent(
				{
					prompt,
					label,
					phase: callPhase,
					schema,
					model: model as string | undefined,
					effort: effort as ThinkingLevel | undefined,
					agentType: agentType as string | undefined,
					isolation: isolation === "worktree" ? "worktree" : undefined,
				},
				signal,
			);
			succeeded = outcome.ok;
			throttled = !outcome.ok && isWorkflowThrottleError(outcome.error);
		} finally {
			gate.release(succeeded, throttled);
		}
		if (outcome.ok) {
			if (outcome.cached) agentsCached++;
			else agentsRun++;
			report(`✓ ${label}${outcome.cached ? " (cached)" : ""}`);
			return outcome.value;
		}
		agentsFailed++;
		report(`✗ ${label}: ${outcome.error ?? "failed"}`);
		return null;
	};

	// The script runs in a vm context, which is NOT a security boundary on its
	// own: any host object or function reachable from guest code exposes the
	// host realm's Function constructor (`x.constructor.constructor`). The
	// bridge below never passes a host object or promise into the guest. Host
	// callbacks are synchronous, have a null prototype, are frozen, and return
	// only primitives; all guest values (args, agent results, options) cross as
	// JSON strings parsed inside the guest realm. The context itself is created
	// from a null-prototype sandbox so `this.constructor` is the guest Object,
	// and string code generation is disabled.
	const safeBridge = <T extends (...args: never[]) => unknown>(fn: T): T => {
		Object.setPrototypeOf(fn, null);
		return Object.freeze(fn) as T;
	};
	const hostAgent = safeBridge((payload: unknown, callback: unknown): void => {
		const respond = (encoded: string) => {
			if (typeof callback !== "function") return;
			try {
				(callback as (value: string) => void)(encoded);
			} catch {
				// A guest callback throwing must not surface a host error into the host.
			}
		};
		try {
			const request = JSON.parse(String(payload)) as { prompt?: unknown; options?: unknown };
			const options = request.options === null ? undefined : request.options;
			agent(request.prompt, options).then(
				(value) => {
					try {
						respond(JSON.stringify({ ok: true, value }));
					} catch {
						respond(JSON.stringify({ ok: false, message: "agent() result is not JSON-serializable" }));
					}
				},
				(error) => respond(JSON.stringify({ ok: false, message: messageOf(error) })),
			);
		} catch (error) {
			respond(JSON.stringify({ ok: false, message: messageOf(error) }));
		}
	});
	const hostLog = safeBridge((value: unknown): void => {
		try {
			log(value);
		} catch {}
	});
	const hostPhase = safeBridge((title: unknown): string => {
		try {
			phase(title);
			return "";
		} catch (error) {
			return messageOf(error);
		}
	});
	const hostReport = safeBridge((text: unknown): void => {
		try {
			report(String(text));
		} catch {}
	});
	const hostAborted = safeBridge((): boolean => signal.aborted);

	const argsLiteral = JSON.stringify(JSON.stringify(options.args ?? null));
	const guestBootstrap = `
(() => {
	const hostAgent = globalThis.__lbbHostAgent;
	const hostLog = globalThis.__lbbHostLog;
	const hostPhase = globalThis.__lbbHostPhase;
	const hostReport = globalThis.__lbbHostReport;
	const hostAborted = globalThis.__lbbHostAborted;
	delete globalThis.__lbbHostAgent;
	delete globalThis.__lbbHostLog;
	delete globalThis.__lbbHostPhase;
	delete globalThis.__lbbHostReport;
	delete globalThis.__lbbHostAborted;
	const JSONParse = JSON.parse;
	const JSONStringify = JSON.stringify;
	const GuestPromise = Promise;
	const GuestError = Error;
	const GuestArray = Array;
	const messageOf = (error) => {
		try {
			if (error && typeof error === "object" && typeof error.message === "string") return error.message;
			return String(error);
		} catch {
			return "unknown error";
		}
	};
	const report = (text) => {
		try { hostReport(String(text)); } catch {}
	};
	const log = (value) => {
		try { hostLog(value); } catch {}
	};
	const phase = (title) => {
		if (typeof title !== "string" || title.trim() === "") throw new GuestError("phase(title) needs a non-empty string");
		const problem = hostPhase(title.trim());
		if (typeof problem === "string" && problem !== "") throw new GuestError(problem);
	};
	const agent = async (prompt, options) => {
		let payload;
		try {
			payload = JSONStringify({ prompt, options: options === undefined ? null : options });
		} catch {
			throw new GuestError("agent(): options must be JSON-serializable");
		}
		return await new GuestPromise((resolve, reject) => {
			try {
				hostAgent(payload, (encoded) => {
					try {
						const answer = JSONParse(encoded);
						if (answer && answer.ok) resolve(answer.value);
						else reject(new GuestError(answer && typeof answer.message === "string" ? answer.message : "agent() failed"));
					} catch {
						reject(new GuestError("agent(): unreadable result from host"));
					}
				});
			} catch (error) {
				reject(new GuestError(messageOf(error)));
			}
		});
	};
	const parallel = async (thunks) => {
		if (!GuestArray.isArray(thunks)) throw new GuestError("parallel(thunks) expects an array of functions");
		if (thunks.length > ${MAX_WORKFLOW_ITEMS}) {
			throw new GuestError("parallel() accepts at most ${MAX_WORKFLOW_ITEMS} thunks; received " + thunks.length);
		}
		return GuestPromise.all(
			thunks.map((thunk, index) => (async () => {
				if (typeof thunk !== "function") {
					report("✗ parallel item " + index + " is not a function");
					return null;
				}
				if (hostAborted()) return null;
				try {
					return await thunk();
				} catch (error) {
					report("✗ parallel item " + index + ": " + messageOf(error));
					return null;
				}
			})()),
		);
	};
	const pipeline = async (items, ...stages) => {
		if (!GuestArray.isArray(items)) throw new GuestError("pipeline(items, ...stages) expects an array");
		if (items.length > ${MAX_WORKFLOW_ITEMS}) {
			throw new GuestError("pipeline() accepts at most ${MAX_WORKFLOW_ITEMS} items; received " + items.length);
		}
		for (const stage of stages) {
			if (typeof stage !== "function") throw new GuestError("pipeline() stages must be functions");
		}
		if (stages.length === 0) return [...items];
		return GuestPromise.all(
			items.map((item, index) => (async () => {
				let value;
				for (const stage of stages) {
					if (hostAborted()) return null;
					try {
						value = await stage(value, item, index);
					} catch (error) {
						report("✗ pipeline item " + index + ": " + messageOf(error));
						return null;
					}
				}
				return value;
			})()),
		);
	};
	const forbiddenClock = (name) => function forbidden() {
		throw new GuestError(name + " is not available in a workflow script: it would break resume. Pass timestamps through args instead.");
	};
	const realMath = globalThis.Math;
	const mathStub = Object.create(realMath);
	Object.defineProperty(mathStub, "random", { value: forbiddenClock("Math.random()") });
	globalThis.Math = mathStub;
	const realDate = globalThis.Date;
	const dateStub = forbiddenClock("Date");
	dateStub.now = forbiddenClock("Date.now()");
	dateStub.parse = realDate.parse;
	dateStub.UTC = realDate.UTC;
	globalThis.Date = dateStub;
	const consoleStub = { log, info: log, warn: log, error: log, debug: log };
	globalThis.console = consoleStub;
	globalThis.agent = agent;
	globalThis.parallel = parallel;
	globalThis.pipeline = pipeline;
	globalThis.log = log;
	globalThis.phase = phase;
	globalThis.args = JSONParse(${argsLiteral});
	globalThis.budget = { total: null, spent: () => 0, remaining: () => Infinity };
	globalThis.__lbbMain = async () => {
${parsed.body}
	};
})();
`;
	const sandbox: Record<string, unknown> = Object.assign(Object.create(null), {
		__lbbHostAgent: hostAgent,
		__lbbHostLog: hostLog,
		__lbbHostPhase: hostPhase,
		__lbbHostReport: hostReport,
		__lbbHostAborted: hostAborted,
	});
	const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
	const timeoutMs = options.timeoutMs ?? WORKFLOW_SYNC_TIMEOUT_MS;
	vm.runInContext(guestBootstrap, context, { filename: "workflow-bootstrap.js", timeout: timeoutMs });
	const promise = vm.runInContext("globalThis.__lbbMain()", context, {
		filename: "workflow.js",
		timeout: timeoutMs,
	}) as Promise<unknown>;
	let value: unknown;
	let onAbort: (() => void) | undefined;
	// Race the script with the cancel rather than checking after it: a script
	// awaiting something that never settles would otherwise hold the run open
	// long after the user stopped it. The script cannot be unwound, but the run
	// can stop waiting for it — and every `agent()` call it makes afterwards
	// refuses on the aborted signal.
	const aborted = new Promise<never>((_resolve, reject) => {
		if (signal.aborted) {
			reject(new WorkflowAbortedError());
			return;
		}
		onAbort = () => reject(new WorkflowAbortedError());
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		value = await Promise.race([promise as Promise<unknown>, aborted]);
	} catch (error) {
		if (signal.aborted) throw new WorkflowAbortedError();
		throw error;
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
	if (signal.aborted) throw new WorkflowAbortedError();
	return {
		value,
		meta: parsed.meta,
		agentsRun,
		agentsCached,
		agentsFailed,
		logs,
		phases,
		truncated,
	};
}
