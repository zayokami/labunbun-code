/**
 * Session resume: list saved sessions for a project and rebuild an
 * AgentSession's message history from the JSONL tree.
 */
import { SessionReadError, SessionStore } from "@labunbun/agent";
import { type AgentMessage, repairToolPairing } from "@labunbun/ai";
import { readSessionTitle } from "./session-title.ts";

export interface SessionSummary {
	path: string;
	sessionId: string;
	mtimeMs: number;
	/**
	 * The user's name for the session, when `/rename` gave it one. It lives in
	 * a sidecar, so reading it does not touch the transcript.
	 */
	title?: string;
	/** First user message — used as the picker label. */
	firstUserText: string;
	messageCount: number;
	/**
	 * The file was longer than a label is worth reading, so `messageCount` is a
	 * lower bound: it counts the messages in the part that was read.
	 */
	truncated: boolean;
	/**
	 * The file exists and lists, but could not be read: a permission error, a
	 * directory where a file was expected, a disk that answered with an I/O
	 * error. The row still appears — hiding it would make a broken session look
	 * like one that never existed — with the count and label unknown. Resuming
	 * it stays possible to attempt, and fails out loud.
	 */
	unreadable?: { message: string };
}

/**
 * How much of a session file a picker row may read.
 *
 * A label needs the first user message, which is at the top of the file. The
 * old price was the whole file: every entry parsed, with its tool output, for
 * every session in the project, twice over. This is enough for the label and
 * for the messages that share its head, and it is a bound — a project with one
 * enormous session no longer makes the list take as long as that session did.
 */
const LABEL_READ_LIMIT_BYTES = 256 * 1024;

export function listSessions(cwd?: string, home?: string): SessionSummary[] {
	return SessionStore.listSessions(cwd, home).map((entry) => {
		try {
			const store = SessionStore.load(entry.path, { maxBytes: LABEL_READ_LIMIT_BYTES });
			// Read once. Both the label and the count come from the same array, which
			// is the only way they can be about the same conversation.
			const messages = store.messages();
			const firstUser = messages.find((m) => m.role === "user");
			return {
				...entry,
				title: readSessionTitle(entry.path),
				firstUserText: firstUser ? textOf(firstUser).slice(0, 80) : "(empty session)",
				messageCount: messages.length,
				truncated: store.truncated,
			};
		} catch (error) {
			// One unreadable file must not take the picker down with it: the other
			// sessions are still resumable, and the row for this one is the only
			// place the failure can be seen. Anything that is not a classified read
			// failure is a bug in the reader, and it keeps travelling.
			if (!(error instanceof SessionReadError)) throw error;
			return {
				...entry,
				title: readSessionTitle(entry.path),
				firstUserText: "(unreadable session)",
				messageCount: 0,
				truncated: false,
				unreadable: { message: error.message },
			};
		}
	});
}

/**
 * The part of a session id that names it. Ids open with an ISO timestamp, so
 * the first eight characters are the year and month — identical for every
 * session started in the same month. The tail is the random suffix, and it is
 * what a person reads, types, and hands back to `--resume`.
 */
export function shortSessionId(sessionId: string): string {
	return sessionId.slice(-8);
}

/**
 * The session a `--resume` value names: an exact id first, then a substring
 * match, in that order — a full id and a prefix both work, and a token that
 * is one id's suffix still finds the id it names rather than a session that
 * merely contains it.
 *
 * An empty token finds nothing. `includes("")` is true for every session, so
 * without the guard a bare `--resume` would match whichever session came
 * first and call it the one that was asked for.
 */
export function findSession<T extends { sessionId: string }>(sessions: T[], id: string): T | undefined {
	if (!id) return undefined;
	const exact = sessions.find((s) => s.sessionId === id);
	if (exact) return exact;
	const matches = sessions.filter((s) => s.sessionId.includes(id));
	// An ambiguous substring must not silently resume whichever session sorts
	// first; the caller treats undefined as "no such session" and asks for a
	// longer id.
	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * The session `--continue` lands in — the most recently touched one with
 * something in it. Null when nothing was ever saved; callers start fresh and
 * say so.
 *
 * Skipping empty shells is the point, not a fallback: every process start
 * writes a header-only file, so the newest file in a project is usually a
 * session nobody ever said anything in, and continuing into it resumes
 * nothing while looking like it resumed something. When every session is a
 * shell the newest still answers — there is nothing better to offer, and
 * refusing to continue at all would be the larger surprise.
 */
export function resolveContinueTarget(cwd?: string, home?: string): SessionSummary | null {
	const sessions = listSessions(cwd, home);
	const readable = sessions.filter((s) => s.unreadable === undefined);
	// Unreadable rows are skipped while a readable candidate exists — continuing
	// into a file whose contents are unknown would fail the load that this
	// function exists to set up. When every file is unreadable the newest one
	// still answers, so the load fails visibly instead of a fresh session
	// appearing with no explanation of where the old one went.
	return readable.find((s) => s.messageCount > 0) ?? readable[0] ?? sessions[0] ?? null;
}

function textOf(message: AgentMessage): string {
	if (message.role === "user") return typeof message.content === "string" ? message.content : "[content blocks]";
	if (message.role === "assistant")
		return message.content
			.filter((b) => b.type === "text")
			.map((b) => b.text)
			.join("");
	return message.content
		.filter((b) => b.type === "text")
		.map((b) => b.text)
		.join("");
}

/**
 * Load a session file and return its linear messages plus a store positioned
 * at the active leaf so new appends continue (or branch from) that leaf.
 *
 * The messages are repaired before they are handed over. A session file can
 * lose a line — the append that was writing it ran out of disk, or the file was
 * edited by something that did not know the format — and the entry that is gone
 * may have been half of a tool call. The half that remains is a request the
 * provider rejects, which would turn a recoverable session into one that cannot
 * be resumed at all. An interrupted call is kept and answered with a synthetic
 * error result, so the tool call the user saw is still in the conversation; an
 * unpaired result is dropped, because there is no call for it to answer.
 *
 * `removed` is how many messages the repair took out of the transcript, so the
 * caller can say what the resumed conversation is missing rather than presenting
 * it as whole. `synthesized` is the calls that were answered instead of removed:
 * not a loss, but a repair the user should hear about, since the error result is
 * not something any tool produced.
 */
export function loadSessionForResume(
	path: string,
): { store: SessionStore; messages: AgentMessage[]; removed: number; synthesized: number } | null {
	const store = SessionStore.load(path);
	if (!store.sessionId || store.entries.length === 0) return null;
	// The model-facing view: a compacted session resumes from its boundary. The
	// entries above it stay in the file for the record, not for the next request.
	const context = store.contextMessages();
	const repaired = repairToolPairing(context);
	return {
		store,
		messages: repaired.messages,
		removed: repaired.droppedMessages,
		synthesized: repaired.synthesized,
	};
}

/**
 * One line about a session the repair changed, or undefined when it came back
 * whole.
 *
 * Silence here is the failure worth avoiding: the conversation looks like it
 * simply has less in it, and the person resuming has no way to tell a damaged
 * session from one they remember wrong.
 *
 * The losses are named separately rather than added up. A damaged line is an
 * entry the file no longer holds, and a message removed by the repair is one
 * this reader took out on purpose — possibly *because* of that same damaged
 * line, which would make one lost line read as two lost things. An interrupted
 * call is not a loss at all: it is answered with an error result, and saying so
 * is what keeps a synthetic answer from reading as something a tool said. A
 * compaction rolled back to its previous transcript did lose its summary, so it
 * is named beside the damaged lines rather than left silent. A count the user
 * cannot check is worse than three they can.
 */
export function damagedSessionNotice(store: SessionStore, removed: number, synthesized = 0): string | undefined {
	const losses: string[] = [];
	if (store.skippedLines > 0) {
		losses.push(`${store.skippedLines} damaged line${store.skippedLines === 1 ? "" : "s"}`);
	}
	if (removed > 0) {
		losses.push(`${removed} message${removed === 1 ? "" : "s"} removed by the tool-call repair`);
	}
	if (synthesized > 0) {
		losses.push(`${synthesized} interrupted tool call${synthesized === 1 ? "" : "s"} answered with an error result`);
	}
	if (store.recoveredCompactions > 0) {
		losses.push(
			`${store.recoveredCompactions} interrupted compaction${store.recoveredCompactions === 1 ? "" : "s"} rolled back to the previous transcript`,
		);
	}
	if (losses.length === 0) return undefined;
	return `Session file damaged: ${losses.join(" and ")} (${store.path}). The rest of the conversation is intact.`;
}

/**
 * The line printed after the TUI unmounts, telling the user how to come back to
 * this session. Null when there is nothing to come back to — a run that saved no
 * session, or one where no message was ever exchanged.
 */
/** A message count as a picker row shows it: `12`, or `500+` when it is a floor. */
export function formatMessageCount(summary: Pick<SessionSummary, "messageCount" | "truncated">): string {
	return `${summary.messageCount}${summary.truncated ? "+" : ""}`;
}

export function exitSummaryLine(opts: { sessionId?: string; messageCount: number; cliName: string }): string | null {
	if (!opts.sessionId || opts.messageCount === 0) return null;
	// The tail, not the head: an id opens with an ISO timestamp, so the first
	// eight characters are the same for every session this month, and a token
	// made of them names all of them. `findSession` resolves the suffix.
	return `To resume: ${opts.cliName} --resume ${shortSessionId(opts.sessionId)}`;
}
