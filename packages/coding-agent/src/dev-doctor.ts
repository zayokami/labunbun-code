import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { listProposals } from "./dev-distill.ts";
import { emptyFtrlClassifier, ftrlModelStats } from "./dev-ftrl.ts";
import { BUILTIN_REGRESSION_CASES, BUILTIN_RULES, loadHeuristicStore, runRegressionCases } from "./dev-heuristics.ts";
import {
	buildDevPlaybookPlan,
	devLearningRoot,
	loadDevLearning,
	replayDevEpisodes,
	styleRules,
} from "./dev-learning.ts";
import { DurableRunStore } from "./dev-runtime.ts";
import { DEV_SEAT_IDS, devGateEnabled, devSeatSpecs } from "./dev-seats.ts";
import { checkSqliteIntegrity, sqliteRuleOutcomeStats, sqliteStoreStats } from "./dev-store.ts";

export interface DevDoctorCheck {
	name: string;
	status: "ok" | "warn" | "fail";
	detail: string;
}

export interface DevDoctorReport {
	ok: boolean;
	checks: DevDoctorCheck[];
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function runDevDoctor(home = homedir(), options: { now?: number } = {}): DevDoctorReport {
	const root = devLearningRoot(home);
	const now = options.now ?? Date.now();
	const checks: DevDoctorCheck[] = [];
	const add = (name: string, status: DevDoctorCheck["status"], detail: string) => {
		checks.push({ name, status, detail });
	};
	const guard = (name: string, fn: () => void) => {
		try {
			fn();
		} catch (error) {
			add(name, "fail", errorText(error));
		}
	};
	guard("gate", () => {
		add("gate", devGateEnabled() ? "ok" : "fail", devGateEnabled() ? "LBB_DEV=1" : "LBB_DEV is not enabled");
	});
	guard("seats", () => {
		const specs = devSeatSpecs();
		const ok = specs.length === DEV_SEAT_IDS.length;
		add(
			"seats",
			ok ? "ok" : "fail",
			ok
				? `${specs.length}/${DEV_SEAT_IDS.length} seats decrypted`
				: `decrypted ${specs.length}/${DEV_SEAT_IDS.length} seats; check LBB_DEV_KEY`,
		);
	});
	let data: ReturnType<typeof loadDevLearning> | undefined;
	guard("store", () => {
		let corrupt = 0;
		if (existsSync(root)) {
			for (const name of readdirSync(root)) if (name.includes(".corrupt-")) corrupt++;
		}
		data = loadDevLearning(home);
		const lock = existsSync(join(root, "store.lock"));
		if (corrupt > 0 || lock) {
			add(
				"store",
				"warn",
				`${corrupt} quarantined file(s)${lock ? "; store.lock is present" : ""}; episodes=${data.episodes.length}`,
			);
		} else {
			add(
				"store",
				"ok",
				`episodes=${data.episodes.length} pitfalls=${Object.keys(data.pitfalls).length} prefs=${Object.keys(data.prefs).length}`,
			);
		}
	});
	guard("ftrl", () => {
		const current = data ?? loadDevLearning(home);
		const stats = ftrlModelStats(current.ftrl ?? emptyFtrlClassifier());
		const armUpdates = Object.values(current.armFtrl ?? {}).reduce((total, model) => total + (model.updates ?? 0), 0);
		if (stats.docs === 0) {
			add("ftrl", "ok", `online linear model not trained yet; arm_updates=${armUpdates}`);
		} else if (stats.categories === 0) {
			add("ftrl", "warn", `docs=${stats.docs} but no category models; arm_updates=${armUpdates}`);
		} else {
			add(
				"ftrl",
				"ok",
				`docs=${stats.docs} categories=${stats.categories} weights=${stats.weights} arm_updates=${armUpdates}`,
			);
		}
	});
	guard("sqlite", () => {
		const integrity = checkSqliteIntegrity(root);
		if (!integrity.ok) {
			add("sqlite", "fail", `integrity check failed: ${integrity.detail}; run /dev db repair`);
			return;
		}
		const stats = sqliteStoreStats(root);
		if (!stats.exists) {
			add("sqlite", "ok", "mirror not initialized yet");
			return;
		}
		const outcomes = Object.values(sqliteRuleOutcomeStats(root)).reduce(
			(total, entry) => total + entry.successes + entry.failures,
			0,
		);
		add(
			"sqlite",
			"ok",
			`schema=${stats.schemaVersion} episodes=${stats.episodes} prefs=${stats.prefs} rule_outcomes=${outcomes} synced=${stats.syncedAt}`,
		);
	});
	guard("rules", () => {
		const store = loadHeuristicStore(root);
		const rules = [...BUILTIN_RULES, ...store.rules];
		const suite = runRegressionCases(rules, [...BUILTIN_REGRESSION_CASES, ...store.regressionCases]);
		const active = store.rules.filter((rule) => (rule.status ?? "active") === "active").length;
		const shadow = store.rules.filter((rule) => rule.status === "shadow").length;
		const retired = store.rules.filter((rule) => rule.status === "retired").length;
		const detail = `learned=${store.rules.length} (active=${active}, shadow=${shadow}, retired=${retired}) passed=${suite.passed} failed=${suite.failed.length}`;
		if (suite.failed.length > 0) add("rules", "fail", `${detail} [${suite.failed.slice(0, 6).join(", ")}]`);
		else if (shadow > 0) add("rules", "warn", `${detail}; shadow rules await evidence`);
		else add("rules", "ok", detail);
	});
	guard("playbook", () => {
		if (!devGateEnabled()) {
			add("playbook", "warn", "skipped while the dev gate is off");
			return;
		}
		const plan = buildDevPlaybookPlan("v0", "doctor self check", { home, now });
		add("playbook", "ok", `items=${plan.items?.length ?? 0} chars=${plan.text.length} arm=${plan.arm ?? "none"}`);
	});
	guard("distill", () => {
		const path = join(root, "distill.json");
		if (!existsSync(path)) {
			add("distill", "ok", "no model distillation recorded");
			return;
		}
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as { day?: unknown; count?: unknown };
			const today = new Date(now).toISOString().slice(0, 10);
			const count = parsed.day === today && typeof parsed.count === "number" ? parsed.count : 0;
			add("distill", count > 3 ? "warn" : "ok", `${count} model distillation(s) recorded for ${today}`);
		} catch {
			add("distill", "warn", "distill.json is not valid JSON");
		}
	});
	guard("proposals", () => {
		const proposals = listProposals(home);
		const open = proposals.filter((item) => item.status === "open").length;
		const adopted = proposals.filter((item) => item.status === "adopted").length;
		const rejected = proposals.filter((item) => item.status === "rejected").length;
		add("proposals", open > 0 ? "warn" : "ok", `open=${open} adopted=${adopted} rejected=${rejected}`);
	});
	guard("runs", () => {
		const store = new DurableRunStore(join(root, "runs"));
		const ids = store.listRunIds();
		let open = 0;
		let stuckLocks = 0;
		for (const id of ids) {
			try {
				if (store.state(id).status === "open") open++;
			} catch {
				void 0;
			}
			if (existsSync(join(store.runDir(id), "events.lock"))) stuckLocks++;
		}
		add(
			"runs",
			stuckLocks > 0 ? "warn" : "ok",
			`runs=${ids.length} open=${open}${stuckLocks > 0 ? ` stuck_event_locks=${stuckLocks}` : ""}`,
		);
	});
	guard("replay", () => {
		const current = data ?? loadDevLearning(home);
		const replay = replayDevEpisodes(current);
		if (replay.outcomeEpisodes === 0) {
			add("replay", "ok", "no strategy outcomes recorded yet");
		} else {
			const drift = Math.abs(replay.drift) > 0.25 ? "warn" : "ok";
			add(
				"replay",
				drift,
				`outcomes=${replay.outcomeEpisodes} reward=${replay.loggedReward} regret=${replay.regret.toFixed(2)} drift=${(replay.drift * 100).toFixed(1)}pp`,
			);
		}
	});
	return { ok: checks.every((check) => check.status !== "fail"), checks };
}

export function formatDevStatus(home = homedir(), options: { now?: number } = {}): string {
	const root = devLearningRoot(home);
	const data = loadDevLearning(home);
	const store = loadHeuristicStore(root);
	const active = store.rules.filter((rule) => (rule.status ?? "active") === "active").length;
	const shadow = store.rules.filter((rule) => rule.status === "shadow").length;
	const retired = store.rules.filter((rule) => rule.status === "retired").length;
	const ftrl = ftrlModelStats(data.ftrl ?? emptyFtrlClassifier());
	const armUpdates = Object.values(data.armFtrl ?? {}).reduce((total, model) => total + (model.updates ?? 0), 0);
	const sqlite = sqliteStoreStats(root);
	const integrity = checkSqliteIntegrity(root);
	const gate = devGateEnabled();
	const seats = gate ? devSeatSpecs().length : 0;
	const plan = gate ? buildDevPlaybookPlan("v0", "status", { home, now: options.now }) : undefined;
	const sqliteLine = !sqlite.exists
		? "not initialized"
		: integrity.ok
			? `ok · episodes=${sqlite.episodes} prefs=${sqlite.prefs} outcomes=${sqlite.ruleOutcomes}`
			: `integrity failed (${integrity.detail}) · run /dev db repair`;
	const gateLine = gate
		? `on (${seats}/${DEV_SEAT_IDS.length} seats${seats === DEV_SEAT_IDS.length ? "" : " · check LBB_DEV_KEY"})`
		: "off (set LBB_DEV=1)";
	return [
		"dev learning status",
		`  gate      : ${gateLine}`,
		`  learning  : episodes=${data.episodes.length} · style=${styleRules(data).length} · pitfalls=${Object.keys(data.pitfalls).length} · prefs=${Object.keys(data.prefs).length} · params=${Object.keys(data.params).length}`,
		`  classifier: naive-bayes docs=${data.classifier.docs} · FTRL docs=${ftrl.docs} weights=${ftrl.weights} · arms=${Object.keys(data.armFtrl ?? {}).length} updates=${armUpdates}`,
		`  rules     : total=${store.rules.length} active=${active} shadow=${shadow} retired=${retired} · version=${store.version}`,
		`  playbook  : ${plan ? `items=${plan.items?.length ?? 0} chars=${plan.text.length} arm=${plan.arm ?? "none"}` : "skipped (gate off)"}`,
		`  sqlite    : ${sqliteLine}`,
	].join("\n");
}

export function formatDevDoctor(report: DevDoctorReport): string {
	const mark: Record<DevDoctorCheck["status"], string> = { ok: "ok", warn: "warn", fail: "FAIL" };
	const ok = report.checks.filter((check) => check.status === "ok").length;
	const warn = report.checks.filter((check) => check.status === "warn").length;
	const fail = report.checks.filter((check) => check.status === "fail").length;
	const lines = [`dev doctor: ${report.ok ? "healthy" : "needs attention"} (${ok} ok · ${warn} warn · ${fail} fail)`];
	for (const check of report.checks) lines.push(`  [${mark[check.status]}] ${check.name}: ${check.detail}`);
	if (fail > 0) lines.push("  next: fix failing checks above; /dev db repair rebuilds the SQLite mirror.");
	return lines.join("\n");
}
