import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export interface SqliteEpisode {
	id: string;
	at: string;
	agent: string;
	prompt: string;
	report: string;
	reason: string;
	signals: string[];
	arm?: string;
	ok?: boolean;
}

export interface SqliteLearningSnapshot {
	episodes: readonly SqliteEpisode[];
	prefs?: Record<string, { text: string; count: number; lastSeen: number }>;
	pitfalls?: Record<string, { signature: string; sample: string; count: number; successes: number; lastSeen: number }>;
	params?: Record<string, Record<string, { count: number; lastSeen: number }>>;
	bandit?: Record<string, Record<string, { alpha: number; beta: number }>>;
	pinnedRules?: ReadonlyArray<{ id: string; kind: string; text: string; createdAt: number }>;
	classifierDocs?: number;
	ftrlDocs?: number;
}

export interface SqliteRuleOutcomeRecord {
	ruleId: string;
	outcome: "success" | "failure";
	at: number;
	context?: Record<string, unknown>;
}

export interface SqliteStoreStats {
	exists: boolean;
	episodes: number;
	prefs: number;
	pitfalls: number;
	params: number;
	bandit: number;
	pinnedRules: number;
	ruleOutcomes: number;
	syncedAt: number;
	schemaVersion: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS episodes(
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  agent TEXT NOT NULL,
  prompt TEXT NOT NULL,
  report TEXT NOT NULL,
  reason TEXT NOT NULL,
  signals_json TEXT NOT NULL,
  arm TEXT,
  ok INTEGER,
  synced_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episodes_agent ON episodes(agent);
CREATE INDEX IF NOT EXISTS idx_episodes_ok ON episodes(ok);
CREATE INDEX IF NOT EXISTS idx_episodes_arm ON episodes(arm);
CREATE TABLE IF NOT EXISTS prefs(
  key TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  count REAL NOT NULL,
  last_seen REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS pitfalls(
  key TEXT PRIMARY KEY,
  signature TEXT NOT NULL,
  sample TEXT NOT NULL,
  count REAL NOT NULL,
  successes REAL NOT NULL,
  last_seen REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS params(
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  count REAL NOT NULL,
  last_seen REAL NOT NULL,
  PRIMARY KEY(key, value)
);
CREATE TABLE IF NOT EXISTS bandit(
  ctx TEXT NOT NULL,
  arm TEXT NOT NULL,
  alpha REAL NOT NULL,
  beta REAL NOT NULL,
  PRIMARY KEY(ctx, arm)
);
CREATE TABLE IF NOT EXISTS pinned_rules(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS rule_outcomes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('success', 'failure')),
  at REAL NOT NULL,
  context_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rule_outcomes_rule ON rule_outcomes(rule_id);
`;

export function sqliteStorePath(root: string): string {
	return join(root, "learning.sqlite");
}

export function sqliteStoreExists(root: string): boolean {
	return existsSync(sqliteStorePath(root));
}

function openWritable(root: string): Database {
	mkdirSync(root, { recursive: true });
	const db = new Database(sqliteStorePath(root));
	try {
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("PRAGMA synchronous = NORMAL;");
		db.exec("PRAGMA busy_timeout = 2000;");
		db.exec(SCHEMA);
		return db;
	} catch (error) {
		closeQuietly(db);
		throw error;
	}
}

function openReadonly(root: string): Database | undefined {
	const path = sqliteStorePath(root);
	if (!existsSync(path)) return undefined;
	try {
		const db = new Database(path, { readonly: true });
		db.exec("PRAGMA busy_timeout = 2000;");
		return db;
	} catch {
		return undefined;
	}
}

function closeQuietly(db: Database | undefined): void {
	try {
		db?.close();
	} catch {
		void 0;
	}
}

function finiteCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export type SqliteSyncSection =
	| "episodes"
	| "prefs"
	| "pitfalls"
	| "params"
	| "bandit"
	| "pinnedRules"
	| "classifier"
	| "ftrl";

export interface SqliteSyncOptions {
	only?: readonly SqliteSyncSection[];
}

export function syncLearningToSqlite(
	root: string,
	snapshot: SqliteLearningSnapshot,
	options: SqliteSyncOptions = {},
): void {
	const existing = sqliteStoreExists(root);
	const only = existing && options.only ? new Set(options.only) : undefined;
	const syncSection = (section: SqliteSyncSection): boolean => !only || only.has(section);
	const db = openWritable(root);
	try {
		db.exec("BEGIN IMMEDIATE;");
		try {
			const now = Date.now();
			if (syncSection("episodes")) {
				db.exec("DELETE FROM episodes;");
				const insertEpisode = db.query(
					"INSERT INTO episodes(id, at, agent, prompt, report, reason, signals_json, arm, ok, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				);
				for (const episode of snapshot.episodes ?? []) {
					if (!episode || typeof episode.id !== "string") continue;
					insertEpisode.run(
						episode.id,
						typeof episode.at === "string" ? episode.at : "",
						typeof episode.agent === "string" ? episode.agent : "",
						typeof episode.prompt === "string" ? episode.prompt : "",
						typeof episode.report === "string" ? episode.report : "",
						typeof episode.reason === "string" ? episode.reason : "",
						JSON.stringify(Array.isArray(episode.signals) ? episode.signals : []),
						typeof episode.arm === "string" ? episode.arm : null,
						typeof episode.ok === "boolean" ? (episode.ok ? 1 : 0) : null,
						now,
					);
				}
			}
			if (syncSection("prefs")) {
				db.exec("DELETE FROM prefs;");
				const insertPref = db.query("INSERT INTO prefs(key, text, count, last_seen) VALUES (?, ?, ?, ?)");
				for (const [key, pref] of Object.entries(snapshot.prefs ?? {})) {
					if (!pref || typeof pref.text !== "string") continue;
					insertPref.run(key, pref.text, finiteCount(pref.count), finiteCount(pref.lastSeen));
				}
			}
			if (syncSection("pitfalls")) {
				db.exec("DELETE FROM pitfalls;");
				const insertPitfall = db.query(
					"INSERT INTO pitfalls(key, signature, sample, count, successes, last_seen) VALUES (?, ?, ?, ?, ?, ?)",
				);
				for (const [key, entry] of Object.entries(snapshot.pitfalls ?? {})) {
					if (!entry || typeof entry.signature !== "string") continue;
					insertPitfall.run(
						key,
						entry.signature,
						typeof entry.sample === "string" ? entry.sample : "",
						finiteCount(entry.count),
						finiteCount(entry.successes),
						finiteCount(entry.lastSeen),
					);
				}
			}
			if (syncSection("params")) {
				db.exec("DELETE FROM params;");
				const insertParam = db.query("INSERT INTO params(key, value, count, last_seen) VALUES (?, ?, ?, ?)");
				for (const [key, table] of Object.entries(snapshot.params ?? {})) {
					if (!table || typeof table !== "object") continue;
					for (const [value, entry] of Object.entries(table)) {
						if (!entry) continue;
						insertParam.run(key, value, finiteCount(entry.count), finiteCount(entry.lastSeen));
					}
				}
			}
			if (syncSection("bandit")) {
				db.exec("DELETE FROM bandit;");
				const insertBandit = db.query("INSERT INTO bandit(ctx, arm, alpha, beta) VALUES (?, ?, ?, ?)");
				for (const [ctx, table] of Object.entries(snapshot.bandit ?? {})) {
					if (!table || typeof table !== "object") continue;
					for (const [arm, cell] of Object.entries(table)) {
						if (!cell) continue;
						insertBandit.run(ctx, arm, finiteCount(cell.alpha), finiteCount(cell.beta));
					}
				}
			}
			if (syncSection("pinnedRules")) {
				db.exec("DELETE FROM pinned_rules;");
				const insertRule = db.query("INSERT INTO pinned_rules(id, kind, text, created_at) VALUES (?, ?, ?, ?)");
				for (const rule of snapshot.pinnedRules ?? []) {
					if (!rule || typeof rule.id !== "string") continue;
					insertRule.run(
						rule.id,
						typeof rule.kind === "string" ? rule.kind : "",
						typeof rule.text === "string" ? rule.text : "",
						finiteCount(rule.createdAt),
					);
				}
			}
			const setMeta = db.query(
				"INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			);
			setMeta.run("schema_version", "1");
			setMeta.run("synced_at", String(now));
			if (syncSection("classifier")) {
				setMeta.run("classifier_docs", String(finiteCount(snapshot.classifierDocs)));
			}
			if (syncSection("ftrl")) {
				setMeta.run("ftrl_docs", String(finiteCount(snapshot.ftrlDocs)));
			}
			db.exec("COMMIT;");
		} catch (error) {
			try {
				db.exec("ROLLBACK;");
			} catch {
				void 0;
			}
			throw error;
		}
	} finally {
		closeQuietly(db);
	}
}

export function appendRuleOutcomeToSqlite(root: string, record: SqliteRuleOutcomeRecord): void {
	const db = openWritable(root);
	try {
		db.query("INSERT INTO rule_outcomes(rule_id, outcome, at, context_json) VALUES (?, ?, ?, ?)").run(
			record.ruleId,
			record.outcome,
			finiteCount(record.at),
			JSON.stringify(record.context ?? {}),
		);
	} finally {
		closeQuietly(db);
	}
}

export interface SqliteEpisodeQuery {
	agent?: string;
	arm?: string;
	ok?: boolean;
	search?: string;
	limit?: number;
}

export function querySqliteEpisodes(root: string, query: SqliteEpisodeQuery = {}): SqliteEpisode[] {
	const db = openReadonly(root);
	if (!db) return [];
	try {
		const clauses: string[] = [];
		const params: Array<string | number> = [];
		if (typeof query.agent === "string" && query.agent.length > 0) {
			clauses.push("agent = ?");
			params.push(query.agent);
		}
		if (typeof query.arm === "string" && query.arm.length > 0) {
			clauses.push("arm = ?");
			params.push(query.arm);
		}
		if (typeof query.ok === "boolean") {
			clauses.push("ok = ?");
			params.push(query.ok ? 1 : 0);
		}
		if (typeof query.search === "string" && query.search.trim().length > 0) {
			const escaped = query.search.trim().replace(/[\\%_]/g, (char) => `\\${char}`);
			clauses.push("(prompt LIKE ? ESCAPE '\\' OR report LIKE ? ESCAPE '\\')");
			params.push(`%${escaped}%`, `%${escaped}%`);
		}
		const limit = Math.max(1, Math.min(500, Math.floor(query.limit ?? 50)));
		const sql = `SELECT id, at, agent, prompt, report, reason, signals_json, arm, ok FROM episodes${
			clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : ""
		} ORDER BY at DESC, id DESC LIMIT ?`;
		params.push(limit);
		const rows = db.query(sql).all(...params) as Array<{
			id: string;
			at: string;
			agent: string;
			prompt: string;
			report: string;
			reason: string;
			signals_json: string;
			arm: string | null;
			ok: number | null;
		}>;
		return rows.map((row) => {
			let signals: string[] = [];
			try {
				const parsed: unknown = JSON.parse(row.signals_json);
				if (Array.isArray(parsed)) signals = parsed.filter((item): item is string => typeof item === "string");
			} catch {
				signals = [];
			}
			return {
				id: row.id,
				at: row.at,
				agent: row.agent,
				prompt: row.prompt,
				report: row.report,
				reason: row.reason,
				signals,
				...(typeof row.arm === "string" ? { arm: row.arm } : {}),
				...(typeof row.ok === "number" ? { ok: row.ok !== 0 } : {}),
			};
		});
	} catch {
		return [];
	} finally {
		closeQuietly(db);
	}
}

export function sqliteRuleOutcomeStats(root: string): Record<string, { successes: number; failures: number }> {
	const db = openReadonly(root);
	if (!db) return {};
	try {
		const rows = db
			.query("SELECT rule_id, outcome, COUNT(*) AS n FROM rule_outcomes GROUP BY rule_id, outcome")
			.all() as Array<{ rule_id: string; outcome: string; n: number }>;
		const out: Record<string, { successes: number; failures: number }> = {};
		for (const row of rows) {
			const entry = out[row.rule_id] ?? { successes: 0, failures: 0 };
			if (row.outcome === "success") entry.successes += Number(row.n) || 0;
			else if (row.outcome === "failure") entry.failures += Number(row.n) || 0;
			out[row.rule_id] = entry;
		}
		return out;
	} catch {
		return {};
	} finally {
		closeQuietly(db);
	}
}

export function sqliteStoreStats(root: string): SqliteStoreStats {
	const exists = sqliteStoreExists(root);
	const empty: SqliteStoreStats = {
		exists,
		episodes: 0,
		prefs: 0,
		pitfalls: 0,
		params: 0,
		bandit: 0,
		pinnedRules: 0,
		ruleOutcomes: 0,
		syncedAt: 0,
		schemaVersion: 0,
	};
	const db = openReadonly(root);
	if (!db) return empty;
	try {
		const count = (table: string): number => {
			const row = db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: number } | null;
			return Number(row?.n) || 0;
		};
		const metaRows = db.query("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>;
		const meta = new Map(metaRows.map((row) => [row.key, row.value]));
		return {
			exists: true,
			episodes: count("episodes"),
			prefs: count("prefs"),
			pitfalls: count("pitfalls"),
			params: count("params"),
			bandit: count("bandit"),
			pinnedRules: count("pinned_rules"),
			ruleOutcomes: count("rule_outcomes"),
			syncedAt: Number(meta.get("synced_at")) || 0,
			schemaVersion: Number(meta.get("schema_version")) || 0,
		};
	} catch {
		return empty;
	} finally {
		closeQuietly(db);
	}
}

export function checkSqliteIntegrity(root: string): { ok: boolean; detail: string } {
	const db = openReadonly(root);
	if (!db) {
		return sqliteStoreExists(root)
			? { ok: false, detail: "sqlite store could not be opened" }
			: { ok: true, detail: "sqlite store not initialized" };
	}
	try {
		const row = db.query("PRAGMA quick_check").get() as Record<string, unknown> | null;
		const value = row ? String(Object.values(row)[0] ?? "") : "";
		return { ok: value.toLowerCase() === "ok", detail: value || "empty check result" };
	} catch (error) {
		return { ok: false, detail: error instanceof Error ? error.message : String(error) };
	} finally {
		closeQuietly(db);
	}
}

export function removeSqliteStore(root: string): void {
	for (const suffix of ["learning.sqlite", "learning.sqlite-wal", "learning.sqlite-shm"]) {
		try {
			rmSync(join(root, suffix), { force: true });
		} catch {
			void 0;
		}
	}
}
