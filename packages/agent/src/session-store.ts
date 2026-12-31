// Append-only JSONL session tree. Entries link by id, and a bad line costs only itself.
// Long-form design notes: docs/dev/session-store.md
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AgentMessage, Usage } from "@labunbun/ai";

export interface SessionUsageRecord {
	provider: string;
	modelId: string;
	usage: Usage;
}

export type SessionEntry =
	| {
			id: string;
			parentId: string | null;
			type: "header";
			version: 1;
			sessionId: string;
			cwd: string;
			createdAt: number;
	  }
	| { id: string; parentId: string; type: "message"; timestamp: number; message: AgentMessage }
	| {
			id: string;
			parentId: string;
			type: "compaction";
			timestamp: number;
			/**
			 * The user message that stands in for everything above it. It lives on
			 * this entry rather than as a `message` entry of its own so the boundary
			 * and the record of it are written together — a torn pair would resume
			 * from a summary whose context was already gone.
			 */
			message: AgentMessage;
			summary: string;
			preservedFiles: PreservedFile[];
			/**
			 * The suffix entries this boundary was written in front of, in order.
			 *
			 * The suffix lands one message at a time after the boundary, so a kill
			 * between those writes leaves a summary with no context under it. These
			 * ids are the commit record: a load that finds only a prefix of them on
			 * the chain rolls the leaf back to the transcript the boundary replaced.
			 * Absent on records written before the field existed.
			 */
			suffixIds?: string[];
			preTokens: number;
			postTokens: number;
			/** Which model wrote the summary. */
			model: string;
			trigger: CompactionTrigger;
			spend?: SessionUsageRecord[];
	  }
	| { id: string; parentId: string; type: "custom"; timestamp: number; kind: string; data: unknown };

// Long-form design notes: docs/dev/session-store.md
/**
 * What set a compaction off: the threshold, `/compact`, a size refusal from the
 * provider, or a session that went quiet with its prompt cache still readable.
 */
export type CompactionTrigger = "auto" | "manual" | "overflow" | "idle";

/** What a compaction leaves behind. */
export interface CompactionRecord {
	/** The boundary message that replaces everything above the suffix. */
	boundary: AgentMessage;
	/** Messages kept verbatim below it, in order. */
	suffix: AgentMessage[];
	summary: string;
	preservedFiles: PreservedFile[];
	preTokens: number;
	postTokens: number;
	model: string;
	trigger: CompactionTrigger;
	spend?: SessionUsageRecord[];
}

/**
 * A file a compaction kept a reference to, and what it held at that moment.
 *
 * The hash is a fingerprint of the file's content when the boundary landed, so
 * a later reader can tell a file the summary still describes from one that has
 * moved on since — the difference between a re-injected section that is still
 * true and one that is now a lie. It is absent when the file could not be read
 * at compaction time, which is a different state from "unchanged", and a
 * session file written before fingerprints existed holds the bare path.
 */
export type PreservedFile = string | { path: string; hash?: string };

function isMessageEntry(entry: SessionEntry): entry is Extract<SessionEntry, { type: "message" }> {
	return entry.type === "message";
}

function billedUsage(usage: Usage): boolean {
	return usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0;
}

// Long-form design notes: docs/dev/session-store.md
/** Whether the live message is the one the file holds, as far as can be told. */
function sameMessage(stored: AgentMessage | undefined, live: AgentMessage | undefined): boolean {
	if (stored === live) return true;
	return (
		stored?.role === "toolResult" &&
		live?.role === "toolResult" &&
		stored.toolCallId === live.toolCallId &&
		stored.toolName === live.toolName &&
		stored.isError === live.isError
	);
}

/**
 * The name of a project's directory under `~/.labunbun/projects`.
 *
 * It is a key for five stores — sessions, project trust, MCP approvals, costs
 * and spilled tool output — so it has to name exactly one project. The old
 * form replaced `:`, `/` and `\` with `-`, which made `/srv/a-b` and
 * `/srv/a/b` one directory: a trust decision or MCP approval given in the
 * first applied in the second.
 *
 * Only the four characters a path can carry and a directory name should not
 * are escaped, and `%` is escaped too, which is what makes the result
 * reversible — and therefore injective. A literal `%` never appears in the
 * output, so every `%XX` is unambiguously one of the four.
 */
export function sanitizeCwd(cwd: string): string {
	return cwd.replace(/[%:\\/]/g, (char) => {
		switch (char) {
			case "%":
				return "%25";
			case ":":
				return "%3A";
			case "/":
				return "%2F";
			default:
				return "%5C"; // `\`
		}
	});
}

/**
 * The name the old encoder produced. Read-only legacy.
 *
 * It is not injective, so a directory under this name can hold facts about
 * more than one project. Nothing new is written there: it is read only to
 * carry a project's own session history across the change
 * ({@link SessionStore.listSessions}). A trust or approval decision is never
 * carried over — an ambiguous name cannot say which project made it, and
 * asking again is the only honest answer.
 */
export function legacyCwdSlug(cwd: string): string {
	return cwd.replace(/[:\\/]/g, "-");
}

/** Whether two spellings name one project, folding the case the filesystem folds. */
function sameProjectPath(a: string, b: string): boolean {
	const trim = (value: string) => value.replace(/[\\/]+$/, "");
	const left = trim(a);
	const right = trim(b);
	// Windows and default APFS are case-insensitive, so the same directory can be
	// spelled two ways; `sanitizeCwd` keeps that spelling, and a migration has to
	// see through it.
	return process.platform === "win32" || process.platform === "darwin"
		? left.toLowerCase() === right.toLowerCase()
		: left === right;
}

/** The cwd a session file's header names, or undefined when it has no readable header. */
function sessionHeaderCwd(path: string): string | undefined {
	for (const line of readHead(path, 16 * 1024).split("\n")) {
		const entry = parseSessionLine(line);
		if (entry?.type === "header") return entry.cwd;
	}
	return undefined;
}

/**
 * Move a project's pre-fix sessions out of the directory the old key shared
 * with any colliding path, and into the one that names the project itself.
 *
 * A session file records its cwd in the header, so this is the only legacy
 * store whose entries can be attributed. A file without a readable header, or
 * one whose header names another project, stays where it is: guessing is the
 * failure this migration exists to undo. The move is a rename inside one root,
 * so it leaves no copy behind for the other project to read.
 *
 * Returns the files whose move failed; the caller still lists them where they
 * are, because a session a person can resume must not disappear from the
 * picker over a filesystem error.
 */
function adoptLegacySessions(
	current: string,
	legacy: string,
	cwd: string,
	onWarning?: (path: string, error: unknown) => void,
): string[] {
	const kept: string[] = [];
	if (legacy === current || !existsSync(legacy)) return kept;
	let names: string[];
	try {
		names = readdirSync(legacy);
	} catch (error) {
		onWarning?.(legacy, error);
		return kept;
	}
	for (const name of names) {
		if (!name.endsWith(".jsonl")) continue;
		const from = join(legacy, name);
		let owner: string | undefined;
		try {
			owner = sessionHeaderCwd(from);
		} catch (error) {
			onWarning?.(from, error);
			continue;
		}
		if (owner === undefined || !sameProjectPath(owner, cwd)) continue;
		const to = join(current, name);
		try {
			// The id already names the file: under the new key it is either this same
			// session (moved by an earlier listing) or one that started after the fix.
			if (existsSync(to)) continue;
			mkdirSync(current, { recursive: true });
			renameSync(from, to);
		} catch (error) {
			// Another process may have moved it between the check and the rename. The
			// file is where it belongs then, and keeping the old path would list the
			// same session twice once the destination is read.
			if (!existsSync(from)) continue;
			onWarning?.(from, error);
			kept.push(from);
		}
	}
	return kept;
}

export function sessionsRoot(home = homedir()): string {
	return join(home, ".labunbun", "projects");
}

export function sessionFilePath(cwd: string, sessionId: string, home = homedir()): string {
	return join(sessionsRoot(home), sanitizeCwd(cwd), `${sessionId}.jsonl`);
}

let idCounter = 0;

/** Generate an entry id: monotonic counter + random suffix. */
export function newEntryId(): string {
	idCounter = (idCounter + 1) % 0xffff;
	return `${Date.now().toString(36)}${idCounter.toString(36).padStart(4, "0")}${Math.random()
		.toString(36)
		.slice(2, 6)}`;
}

/**
 * A session file exists but the filesystem would not give it to this process.
 *
 * A missing file is not this: a resume target that was deleted behaves as an
 * empty session, as it always has. This error is for the cases where the caller
 * asked for something the operating system refused — a directory where a file
 * was expected, a permission the process does not have — and reporting "no such
 * session" would hide the thing the user can see in the listing.
 */
export class SessionReadError extends Error {
	readonly path: string;

	constructor(path: string, cause: unknown) {
		const reason = cause instanceof Error ? cause.message : String(cause);
		super(`Could not read session ${path}: ${reason}`, { cause });
		this.name = "SessionReadError";
		this.path = path;
	}
}

export class SessionStore {
	readonly path: string;
	/**
	 * Every entry, in the order the file holds them. Only this class appends: the
	 * cached walk below is invalidated by those appends, not by watching the array.
	 */
	readonly entries: SessionEntry[] = [];
	#leafId: string | null = null;
	#skippedLines = 0;
	#truncated = false;
	/** Compactions whose retained suffix was torn on disk when this store loaded. */
	#recoveredCompactions = 0;
	/**
	 * The file ends in a line with no terminator: a writer that died mid-line left
	 * it. The next append has to start a line of its own, or its entry is glued onto
	 * the fragment and read back as one damaged line.
	 */
	#unterminatedTail = false;
	/** The walk `linearEntries` last returned, until the tree it described changed. */
	#linear: SessionEntry[] | null = null;

	constructor(path: string) {
		this.path = path;
	}

	get sessionId(): string | null {
		const header = this.entries.find((e): e is Extract<SessionEntry, { type: "header" }> => e.type === "header");
		return header?.sessionId ?? null;
	}

	// Long-form design notes: docs/dev/session-store.md
	/** Lines this store could not read: not an entry, or not JSON. */
	get skippedLines(): number {
		return this.#skippedLines;
	}

	/** True when the file was longer than the caller let this store read. */
	get truncated(): boolean {
		return this.#truncated;
	}

	/**
	 * Compactions this load found with only part of their retained suffix on
	 * disk, and rolled back to the transcript the summary replaced. The caller's
	 * warning channel reports it the way it reports skipped lines: a session that
	 * lost a summary is readable, but not unchanged.
	 */
	get recoveredCompactions(): number {
		return this.#recoveredCompactions;
	}

	static startNew(cwd: string, home?: string): SessionStore {
		const sessionId = `${new Date().toISOString().replace(/[:.]/g, "-")}_${crypto.randomUUID().slice(0, 8)}`;
		const path = sessionFilePath(cwd, sessionId, home);
		mkdirSync(dirname(path), { recursive: true });
		const store = new SessionStore(path);
		store.append({
			id: newEntryId(),
			parentId: null,
			type: "header",
			version: 1,
			sessionId,
			cwd,
			createdAt: Date.now(),
		});
		return store;
	}

	// Long-form design notes: docs/dev/session-store.md
	/** Load an existing session file, one line at a time. */
	static load(path: string, options: { maxBytes?: number } = {}): SessionStore {
		const store = new SessionStore(path);
		if (!existsSync(path)) return store;
		try {
			if (options.maxBytes === undefined) {
				// Stream lines from the file instead of loading it as one string and
				// splitting it into a second array of every line: a long session with
				// large tool results is the file this store is asked to open most.
				const descriptor = openSync(path, "r");
				try {
					const decoder = new StringDecoder("utf8");
					const buffer = Buffer.allocUnsafe(256 * 1024);
					let carry = "";
					let size = 0;
					let lastWasNewline = false;
					const acceptLine = (line: string): void => {
						if (!line.trim()) return;
						const entry = parseSessionLine(line);
						if (!entry) {
							store.#skippedLines++;
							return;
						}
						store.entries.push(entry);
					};
					for (;;) {
						const read = readSync(descriptor, buffer, 0, buffer.length, null);
						if (read <= 0) break;
						size += read;
						lastWasNewline = buffer[read - 1] === 0x0a;
						const previousLength = carry.length;
						carry += decoder.write(buffer.subarray(0, read));
						let start = 0;
						// New newlines can only be in the appended part; starting there keeps
						// a long single-line entry linear instead of rescanning the carry.
						let newline = carry.indexOf("\n", previousLength);
						while (newline !== -1) {
							acceptLine(carry.slice(start, newline));
							start = newline + 1;
							newline = carry.indexOf("\n", start);
						}
						if (start > 0) carry = carry.slice(start);
					}
					carry += decoder.end();
					if (carry !== "") acceptLine(carry);
					store.#unterminatedTail = size > 0 && !lastWasNewline;
				} finally {
					closeSync(descriptor);
				}
			} else {
				let text = readHead(path, options.maxBytes);
				// The size, not the read: a file that is exactly the cap was read whole.
				store.#truncated = statSync(path).size > options.maxBytes;
				if (store.#truncated) {
					// A byte prefix ends mid-line, and that fragment is not damage — it is
					// where the caller's cap fell. Dropping it here keeps `skippedLines`
					// meaning damage, so a capped read cannot report a loss it did not find.
					const lastBreak = text.lastIndexOf("\n");
					text = lastBreak === -1 ? "" : text.slice(0, lastBreak);
				}
				// A capped read was cut by the caller, not by a crash; only a whole read
				// can say how the file itself ends.
				store.#unterminatedTail = !store.#truncated && text.length > 0 && !text.endsWith("\n");
				for (const line of text.split("\n")) {
					if (!line.trim()) continue;
					const entry = parseSessionLine(line);
					if (!entry) {
						store.#skippedLines++;
						continue;
					}
					store.entries.push(entry);
				}
			}
		} catch (error) {
			// A path that disappeared between the existence check and the read is
			// still a missing session, not a damaged one. Everything else — a
			// directory, a permission the process does not have — is something the
			// caller has to hear, because "no such session" would be a lie about a
			// file the user can see in the listing.
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") return store;
			throw new SessionReadError(path, error);
		}
		store.#recomputeLeaf();
		store.#recoverTornCompaction();
		return store;
	}

	static listSessions(
		cwd?: string,
		home = homedir(),
		onWarning?: (path: string, error: unknown) => void,
	): Array<{ path: string; sessionId: string; mtimeMs: number }> {
		const root = cwd ? join(sessionsRoot(home), sanitizeCwd(cwd)) : sessionsRoot(home);
		// Bring this project's pre-fix sessions across before listing, so the picker
		// shows one directory's worth of history rather than an old one that may also
		// hold a colliding project's transcripts.
		const kept = cwd ? adoptLegacySessions(root, join(sessionsRoot(home), legacyCwdSlug(cwd)), cwd, onWarning) : [];
		const out: Array<{ path: string; sessionId: string; mtimeMs: number }> = [];
		const add = (full: string): void => {
			// One file the process cannot stat must not erase the listing: it stays a
			// row with no time, and the caller is told why. The loader will refuse it
			// individually when it is picked.
			const name = basename(full).replace(/\.jsonl$/, "");
			try {
				out.push({ path: full, sessionId: name, mtimeMs: statSync(full).mtimeMs });
			} catch (error) {
				onWarning?.(full, error);
				out.push({ path: full, sessionId: name, mtimeMs: 0 });
			}
		};
		try {
			for (const name of readdirSync(root)) {
				if (name.endsWith(".jsonl")) add(join(root, name));
			}
		} catch (error) {
			// A missing directory is the ordinary state of a project with no history.
			// Any other failure is not: swallowed, it is indistinguishable from an
			// empty listing — /resume shows "no sessions" beside a directory full of
			// transcripts. The listing still returns what it has; it says so on the way.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				console.error(
					`Warning: could not list sessions in ${root}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		// The files the migration could not move are still this project's, and they
		// stay resumable from where they are.
		for (const full of kept) add(full);
		return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
	}

	// Long-form design notes: docs/dev/crash-consistency.md
	append(entry: SessionEntry): void {
		// A torn tail gets its line break first, so this entry survives next to the
		// fragment it follows instead of being swallowed by it.
		const line = `${this.#unterminatedTail ? "\n" : ""}${JSON.stringify(entry)}\n`;
		// Write first, adopt second: a failed write must leave the in-memory tree
		// exactly where the file is. The old order pushed the entry before the
		// write, so a full disk left the session holding a message no resume could
		// ever find and sending it to the provider on the next turn.
		//
		// The directory is created only when it is actually missing: a `mkdirSync`
		// over an existing directory is still a filesystem round trip (~0.2ms on
		// Windows) and this runs once per message. ENOENT is that case and nothing
		// else, so the retry lands the line exactly where creating the directory up
		// front would have — including after something removed it.
		try {
			appendFileSync(this.path, line, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			mkdirSync(dirname(this.path), { recursive: true });
			appendFileSync(this.path, line, "utf8");
		}
		this.#unterminatedTail = false;
		this.entries.push(entry);
		this.#leafId = entry.id;
		this.#linear = null;
	}

	/**
	 * Append a message below the active leaf.
	 *
	 * `id` is for the caller that must name the entry before it is written: a
	 * compaction boundary lists the suffix entries it is about to append, so the
	 * file can tell a complete commit from a torn one.
	 */
	appendMessage(message: AgentMessage, id?: string): SessionEntry {
		const entry: SessionEntry = {
			id: id ?? newEntryId(),
			parentId: this.#leafId ?? this.entries[this.entries.length - 1]?.id ?? "",
			type: "message",
			timestamp: Date.now(),
			message,
		};
		this.append(entry);
		return entry;
	}

	appendCustom(kind: string, data: unknown): SessionEntry {
		const entry: SessionEntry = {
			id: newEntryId(),
			parentId: this.#leafId ?? this.entries[this.entries.length - 1]?.id ?? "",
			type: "custom",
			timestamp: Date.now(),
			kind,
			data,
		};
		this.append(entry);
		return entry;
	}

	// Long-form design notes: docs/dev/session-store.md
	/** Linear view: header → active leaf, cached until the tree changes. */
	linearEntries(): readonly SessionEntry[] {
		if (this.#linear) return this.#linear;
		const chain: SessionEntry[] = [];
		if (this.entries.length > 0) {
			// A loop rather than `Map` over a mapped array: the short form builds a
			// two-element array per entry to throw it away, which was a fifth of what
			// the map cost at 20,000 entries.
			const byId = new Map<string, SessionEntry>();
			for (const entry of this.entries) byId.set(entry.id, entry);
			const leaf = (this.#leafId && byId.get(this.#leafId)) || this.entries[this.entries.length - 1];
			// Only the fallback below needs an entry's position, and it runs when a
			// link is broken — rare enough that the second map is built on the walk
			// that needs it rather than on every walk.
			let position: Map<string, number> | null = null;
			const seen = new Set<string>();
			let cursor: SessionEntry | undefined = leaf;
			while (cursor && !seen.has(cursor.id)) {
				seen.add(cursor.id);
				// Collected leaf-ward and reversed once at the end: `unshift` on every
				// step moves the whole chain each time, which is the other half of why
				// this walk was quadratic.
				chain.push(cursor);
				if (!cursor.parentId) break;
				const parent = byId.get(cursor.parentId);
				if (parent) {
					cursor = parent;
					continue;
				}
				// Annotated because the walk closes a loop over this variable: the
				// narrowed type of `cursor` on the line below is computed from the
				// assignment that uses `index`, so letting `index` be inferred from the
				// lookup would ask for both types at once.
				if (!position) {
					position = new Map<string, number>();
					for (const [i, entry] of this.entries.entries()) position.set(entry.id, i);
				}
				const index: number = position.get(cursor.id) ?? 0;
				cursor = index > 0 ? this.entries[index - 1] : undefined;
			}
			chain.reverse();
		}
		this.#linear = chain;
		return chain;
	}

	spendCheckpoint(): SessionUsageRecord[] {
		const linear = this.linearEntries();
		for (let i = linear.length - 1; i >= 0; i--) {
			const entry = linear[i];
			if (entry?.type === "compaction") return entry.spend ?? [];
		}
		return [];
	}

	/** Messages in the linear view (header/compaction/custom filtered). */
	messages(): AgentMessage[] {
		return this.linearEntries()
			.filter(isMessageEntry)
			.map((e) => e.message);
	}

	// Long-form design notes: docs/dev/session-store.md
	/** Every compaction on the active path, oldest first. At most one, since each re-roots the chain. */
	compactions(): Extract<SessionEntry, { type: "compaction" }>[] {
		return this.linearEntries().filter(
			(e): e is Extract<SessionEntry, { type: "compaction" }> => e.type === "compaction",
		);
	}

	// Long-form design notes: docs/dev/session-store.md
	/** How many summaries this session has paid for, counted in the file, not along the chain. */
	compactionCount(): number {
		let count = 0;
		for (const entry of this.entries) if (entry.type === "compaction") count++;
		return count;
	}

	// Long-form design notes: docs/dev/session-store.md
	/** What the model is sent on resume: the last compaction boundary, then everything after it. */
	contextMessages(): AgentMessage[] {
		const linear = this.linearEntries();
		let start = 0;
		for (let i = linear.length - 1; i >= 0; i--) {
			if (linear[i]?.type === "compaction") {
				start = i;
				break;
			}
		}
		const out: AgentMessage[] = [];
		for (let i = start; i < linear.length; i++) {
			const entry = linear[i];
			if (!entry) continue;
			if (entry.type === "message") out.push(entry.message);
			else if (entry.type === "compaction") out.push(entry.message);
		}
		return out;
	}

	// Long-form design notes: docs/dev/session-store.md
	/** Record a compaction: `boundary` replaces everything above `suffix`. Null when the trailing entries are not the kept messages. */
	appendCompaction(record: CompactionRecord): SessionEntry | null {
		const linear = this.linearEntries();
		const messageEntries = linear.filter(isMessageEntry);
		// `slice(-0)` is `slice(0)`, so an empty suffix needs its own path.
		const kept = record.suffix.length > 0 ? messageEntries.slice(-record.suffix.length) : [];
		if (
			kept.length !== record.suffix.length ||
			!kept.every((entry, i) => sameMessage(entry.message, record.suffix[i]))
		) {
			return null;
		}

		// Ids are claimed before the boundary is written, so the record can name the
		// suffix entries it is about to append. Without them a kill between those
		// writes is indistinguishable from a branch inside the suffix.
		const suffixIds = record.suffix.map(() => newEntryId());
		let priorSpend: SessionUsageRecord[] = [];
		for (let i = linear.length - 1; i >= 0; i--) {
			const existing = linear[i];
			if (existing?.type === "compaction") {
				priorSpend = existing.spend ?? [];
				break;
			}
		}
		const droppedSpend: SessionUsageRecord[] = [];
		const prefixEntries = messageEntries.slice(0, Math.max(0, messageEntries.length - record.suffix.length));
		for (const prefixEntry of prefixEntries) {
			const message = prefixEntry.message;
			if (message.role !== "assistant" || !billedUsage(message.usage)) continue;
			droppedSpend.push({ provider: message.provider, modelId: message.model, usage: message.usage });
		}
		const spend = [...priorSpend, ...droppedSpend, ...(record.spend ?? [])];
		const entry: SessionEntry = {
			id: newEntryId(),
			// The chain's root: the header for a session this store started, or
			// whatever the loaded file's chain begins at.
			parentId: linear[0]?.id ?? "",
			type: "compaction",
			timestamp: Date.now(),
			message: record.boundary,
			summary: record.summary,
			preservedFiles: record.preservedFiles,
			suffixIds,
			preTokens: record.preTokens,
			postTokens: record.postTokens,
			model: record.model,
			trigger: record.trigger,
			...(spend.length > 0 ? { spend } : {}),
		};
		const previousLength = this.entries.length;
		const previousLeafId = this.#leafId;
		const previousLinear = this.#linear;
		const previousUnterminatedTail = this.#unterminatedTail;
		try {
			this.append(entry);
			for (let i = 0; i < record.suffix.length; i++) {
				const message = record.suffix[i];
				const id = suffixIds[i];
				if (message === undefined || id === undefined) continue;
				this.appendMessage(message, id);
			}
		} catch (error) {
			// The write failed mid-suffix. The file now ends in a partial commit, but
			// this process is still running on the transcript the summary replaced:
			// adopting the boundary would send the model a summary whose context this
			// process never had. A later load recovers the same way from the file.
			this.entries.length = previousLength;
			this.#leafId = previousLeafId;
			this.#linear = previousLinear;
			this.#unterminatedTail = previousUnterminatedTail;
			throw error;
		}
		return entry;
	}

	/**
	 * Branch from an existing entry: the active leaf moves there, so the next
	 * append becomes a child of it. Entries on the abandoned branch stay in
	 * the file — history is never rewritten.
	 */
	branch(entryId: string): boolean {
		const target = this.entries.find((e) => e.id === entryId || e.id.startsWith(entryId));
		if (!target || target.type === "header") return false;
		this.#leafId = target.id;
		// The leaf moved, so the chain to it is a different one — and a branch that
		// wrote nothing is exactly the case the cached walk would get wrong.
		this.#linear = null;
		return true;
	}

	/** All branch points: entries with more than one child. */
	branchPoints(): SessionEntry[] {
		const childCounts = new Map<string, number>();
		for (const entry of this.entries) {
			if (!entry.parentId) continue;
			childCounts.set(entry.parentId, (childCounts.get(entry.parentId) ?? 0) + 1);
		}
		return this.entries.filter((e) => (childCounts.get(e.id) ?? 0) > 1);
	}

	/** Compact tree description for /tree: one line per entry, active path marked. */
	describeTree(): string {
		const activeIds = new Set(this.linearEntries().map((e) => e.id));
		const lines: string[] = [];
		for (const entry of this.entries) {
			if (entry.type === "header") continue;
			const marker = activeIds.has(entry.id) ? "*" : " ";
			if (entry.type === "message") {
				const m = entry.message;
				let label = m.role;
				if (m.role === "user") {
					label += `: ${textPreview(typeof m.content === "string" ? m.content : "[blocks]")}`;
				} else if (m.role === "assistant") {
					const text = m.content
						.filter((b) => b.type === "text")
						.map((b) => b.text)
						.join(" ");
					label += `: ${textPreview(text)}`;
				} else {
					label += `: ${m.toolName}`;
				}
				lines.push(`${marker} ${entry.id.slice(0, 8)} ${label}`);
			} else if (entry.type === "compaction") {
				lines.push(`${marker} ${entry.id.slice(0, 8)} [compaction]`);
			} else if (entry.type === "custom") {
				lines.push(`${marker} ${entry.id.slice(0, 8)} [${entry.kind}]`);
			}
		}
		return lines.join("\n") || "(empty session)";
	}

	/**
	 * Undo a compaction whose retained suffix was only partly written.
	 *
	 * The boundary names the suffix entries it was written in front of. When the
	 * active chain holds only a strict prefix of them, the commit was torn: the
	 * summary landed and the messages under it did not, so resuming on it would
	 * replay the summary alone and lose the request and tool results it stood in
	 * front of. The leaf goes back to the entry written immediately before the
	 * boundary — the transcript the summary replaced — where a later append
	 * continues the conversation it interrupted.
	 *
	 * A branch inside the suffix is not a prefix of those ids, so a choice the
	 * user made is never read as a crash. A capped read is the caller's cut, not
	 * the file's ending, and is left alone for the same reason `#unterminatedTail`
	 * is.
	 */
	#recoverTornCompaction(): void {
		if (this.#truncated) return;
		const chain = this.linearEntries();
		let boundaryIndex = -1;
		for (let i = chain.length - 1; i >= 0; i--) {
			if (chain[i]?.type === "compaction") {
				boundaryIndex = i;
				break;
			}
		}
		if (boundaryIndex === -1) return;
		const boundary = chain[boundaryIndex];
		if (boundary?.type !== "compaction" || !boundary.suffixIds?.length) return;
		const written = chain.slice(boundaryIndex + 1);
		if (written.length >= boundary.suffixIds.length) return;
		if (!written.every((entry, i) => entry.id === boundary.suffixIds?.[i])) return;
		const position = this.entries.indexOf(boundary);
		const previous = position > 0 ? this.entries[position - 1] : undefined;
		if (!previous) return;
		this.#leafId = previous.id;
		this.#linear = null;
		this.#recoveredCompactions++;
	}

	#recomputeLeaf(): void {
		this.#leafId = this.entries[this.entries.length - 1]?.id ?? null;
		this.#linear = null;
	}
}

/** The first `maxBytes` bytes of a file, decoded as UTF-8. */
function readHead(path: string, maxBytes: number): string {
	const descriptor = openSync(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(maxBytes);
		const read = readSync(descriptor, buffer, 0, maxBytes, 0);
		return buffer.subarray(0, read).toString("utf8");
	} finally {
		closeSync(descriptor);
	}
}

/**
 * One line of a session file as an entry, or null when the line is blank or is
 * not one. Parsed JSON is not yet an entry: `{}` parses, and an entry with no
 * id would join the chain as a node nothing can point at.
 *
 * Exported for readers that walk the file themselves — the session preview
 * reads a tail rather than the whole file, and it must accept exactly the
 * lines `load` accepts. A second parser would be a second set of rules for
 * what a session is, and the two would disagree the first time the format
 * gained a field.
 */
export function parseSessionLine(line: string): SessionEntry | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	let entry: unknown;
	try {
		entry = JSON.parse(trimmed);
	} catch {
		return null;
	}
	return isEntryShaped(entry) ? entry : null;
}

/**
 * Whether a parsed line is an entry this build can hold: an id the chain can
 * point at, and a type it knows. `{"foo": 1}` parses and is not an entry; a
 * type written by a newer version is one this build cannot interpret, and
 * keeping it would put a node in the chain whose meaning is unknown.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Minimal shape of a stored agent message — enough that consumers cannot dereference null. */
function isMessageShaped(value: unknown): boolean {
	if (!isRecord(value)) return false;
	if (value.role === "user") return typeof value.content === "string" || Array.isArray(value.content);
	if (value.role === "assistant" || value.role === "toolResult") return Array.isArray(value.content);
	return false;
}

function isEntryShaped(value: unknown): value is SessionEntry {
	if (!isRecord(value)) return false;
	if (typeof value.id !== "string" || value.id.length === 0) return false;
	if (value.type === "header") {
		return (
			typeof value.sessionId === "string" &&
			typeof value.cwd === "string" &&
			typeof value.createdAt === "number" &&
			typeof value.version === "number"
		);
	}
	if (value.type === "message") {
		return typeof value.timestamp === "number" && isMessageShaped(value.message);
	}
	if (value.type === "compaction") {
		return typeof value.timestamp === "number" && isMessageShaped(value.message) && typeof value.summary === "string";
	}
	if (value.type === "custom") {
		return typeof value.timestamp === "number" && typeof value.kind === "string";
	}
	return false;
}

function textPreview(text: string, max = 60): string {
	const single = text.replace(/\s+/g, " ").trim();
	return single.length > max ? `${single.slice(0, max - 3)}...` : single;
}
