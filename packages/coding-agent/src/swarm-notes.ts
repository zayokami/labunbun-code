/**
 * Swarm notes: lightweight reminders that ride beside the task board.
 *
 * A note is not a message: it does not start a conversation and, by default,
 * does not wake anyone. Notes wait in a bounded store and are handed to the
 * target as a compact ephemeral block on its next model request — the shape of
 * a `/btw` aside rather than a transcript turn. A note can still request an
 * explicit wake when it is urgent; the content stays out of the transcript.
 */

export type SwarmNoteKind = "idea" | "reminder" | "suggestion";

export interface SwarmNote {
	id: string;
	author: string;
	/** A seat tag, or `"all"`. */
	target: string;
	kind: SwarmNoteKind;
	text: string;
	createdAt: number;
	expiresAt?: number;
	/** Seats that have already received this note. */
	readBy: string[];
}

export interface SwarmNoteStoreOptions {
	/** Maximum notes kept; the oldest is dropped when a new one exceeds it. */
	maxNotes?: number;
	/** Maximum characters in one note. */
	maxNoteChars?: number;
}

export interface AddSwarmNoteInput {
	author: string;
	target: string;
	kind?: SwarmNoteKind;
	text: string;
	now?: number;
	ttlMs?: number;
}

export type AddSwarmNoteResult = { ok: true; note: SwarmNote } | { ok: false; reason: string };

export class SwarmNoteStore {
	readonly #notes: SwarmNote[] = [];
	readonly #maxNotes: number;
	readonly #maxNoteChars: number;
	#seq = 0;

	constructor(options: SwarmNoteStoreOptions = {}) {
		this.#maxNotes = Math.max(1, options.maxNotes ?? 30);
		this.#maxNoteChars = Math.max(1, options.maxNoteChars ?? 500);
	}

	get maxNoteChars(): number {
		return this.#maxNoteChars;
	}

	get maxNotes(): number {
		return this.#maxNotes;
	}

	get size(): number {
		return this.#notes.length;
	}

	#prune(now: number): void {
		for (let i = this.#notes.length - 1; i >= 0; i--) {
			const expiresAt = this.#notes[i]?.expiresAt;
			if (expiresAt !== undefined && expiresAt <= now) this.#notes.splice(i, 1);
		}
	}

	add(input: AddSwarmNoteInput): AddSwarmNoteResult {
		const now = input.now ?? Date.now();
		this.#prune(now);
		// Notes are one-line reminders: collapse whitespace so a multiline note
		// cannot forge extra lines in the compact notes block the target reads.
		const text = input.text.replace(/\s+/g, " ").trim();
		if (!text) return { ok: false, reason: "an empty note carries nothing to remember" };
		if (text.length > this.#maxNoteChars) {
			return {
				ok: false,
				reason: `note is ${text.length} characters — the limit is ${this.#maxNoteChars}; shorten it or use SwarmMessage`,
			};
		}
		const note: SwarmNote = {
			id: `n${++this.#seq}`,
			author: input.author,
			target: input.target,
			kind: input.kind ?? "reminder",
			text,
			createdAt: now,
			...(input.ttlMs !== undefined && input.ttlMs > 0 ? { expiresAt: now + input.ttlMs } : {}),
			readBy: [],
		};
		this.#notes.push(note);
		while (this.#notes.length > this.#maxNotes) this.#notes.shift();
		return { ok: true, note };
	}

	/** Unread, unexpired notes for a seat; marks them read for that seat. */
	drainFor(seat: string, now = Date.now()): SwarmNote[] {
		this.#prune(now);
		const out: SwarmNote[] = [];
		for (const note of this.#notes) {
			if (note.target !== seat && note.target !== "all") continue;
			if (note.author === seat) continue;
			if (note.readBy.includes(seat)) continue;
			note.readBy.push(seat);
			out.push(note);
		}
		return out;
	}

	/** Snapshot for `/swarm notes`; expired notes are pruned first. */
	list(now = Date.now()): SwarmNote[] {
		this.#prune(now);
		return this.#notes.map((note) => ({ ...note, readBy: [...note.readBy] }));
	}

	unreadFor(seat: string, now = Date.now()): number {
		this.#prune(now);
		return this.#notes.filter(
			(note) => (note.target === seat || note.target === "all") && note.author !== seat && !note.readBy.includes(seat),
		).length;
	}

	clear(): number {
		const count = this.#notes.length;
		this.#notes.length = 0;
		return count;
	}
}

/** The ephemeral context block a seat receives for its unread notes. */
export function formatSwarmNotesBlock(notes: readonly SwarmNote[]): string {
	const lines = [
		"[swarm notes — lightweight reminders left by teammates; not from the user and not tasks]",
		...notes.map((note) => `- from [${note.author}] (${note.kind}): ${note.text}`),
	];
	return lines.join("\n");
}
