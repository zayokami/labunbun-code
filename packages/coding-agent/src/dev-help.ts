export interface DevHelpGroup {
	title: string;
	commands: Array<[string, string]>;
}

export const DEV_HELP_GROUPS: readonly DevHelpGroup[] = [
	{
		title: "Learning",
		commands: [
			["status", "Learning dashboard and health summary"],
			["profile", "Learned style, params and preferences"],
			["pitfalls", "Most frequent recorded pitfalls"],
			["playbook", "Preview the internal playbook for a query"],
			["classify <text>", "Classify text with Naive Bayes and FTRL"],
			["tree [save]", "Show or ingest rules mined from outcome episodes"],
			["learn", "Propose local rules from current learning data"],
			["distill", "Ask the model to distill evidence-backed rules"],
			["proposals", "List proposed rules"],
			["adopt <id>", "Pin an open proposal into the playbook"],
			["reject <id>", "Reject an open proposal"],
			["mine", "Mine behavior principles from session transcripts"],
		],
	},
	{
		title: "Rules",
		commands: [
			["rules [id|status]", "List rules, filter by status, or inspect one rule"],
			["explain <text>", "Explain rule matching and playbook ranking"],
			["activate <id>", "Promote a shadow rule after its gate passes"],
			["shadow <id>", "Demote or stage a rule as shadow"],
			["retire <id>", "Retire a rule from matching"],
			["feedback <id> <success|failure>", "Record an outcome for a learned rule"],
			["replay", "Replay rule suite and episode outcomes"],
			["compile", "Promote pitfalls and compile deterministic artifacts"],
		],
	},
	{
		title: "Storage",
		commands: [
			["doctor", "Structured self-check with pass/warn/fail details"],
			["db [repair]", "Show SQLite mirror stats or rebuild it from JSON"],
			["episodes [query]", "Search recorded episodes in the SQLite mirror"],
			["forget", "Clear learning data and derived artifacts"],
		],
	},
	{
		title: "Durable runs",
		commands: [
			["run <seat> <task>", "Run a task on an opaque seat"],
			["runs", "List recent durable runs"],
			["resume <run-id>", "Resume a pending durable run"],
		],
	},
];

export function devHelpText(): string {
	const rows: Array<[string, string, string]> = [];
	for (const group of DEV_HELP_GROUPS) {
		for (const [command, description] of group.commands) rows.push([group.title, command, description]);
	}
	const width = Math.max(...rows.map((row) => row[1].length));
	const lines = ["Developer learning console (requires LBB_DEV=1)", "Usage: /dev <command> [args]"];
	for (const group of DEV_HELP_GROUPS) {
		lines.push("", `${group.title}:`);
		for (const [command, description] of group.commands) {
			lines.push(`  /dev ${command.padEnd(width)}  ${description}`);
		}
	}
	return lines.join("\n");
}
