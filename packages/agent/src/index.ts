export const AGENT_PACKAGE_VERSION = "0.1.0.7";

// Activity heatmap and streaks, aggregated from the session files on disk
export {
	type ActivityDay,
	type ActivityRange,
	type ActivityReport,
	type ActivityTotals,
	activityLevel,
	activityScore,
	busiestDay,
	civilDayNumber,
	collectActivity,
	type IntensityThresholds,
	intensityThresholds,
	localDayKey,
	type Streaks,
	startOfLocalDay,
	windowStartFor,
} from "./activity.ts";
// Decision autonomy: what the agent asks about, as opposed to what it may do
export {
	AUTONOMY_CHOICES,
	AUTONOMY_LEVELS,
	type AutonomyChoice,
	type AutonomyLevel,
	DEFAULT_AUTONOMY_LEVEL,
	describeAutonomyLevel,
	findAutonomyChoice,
	isAutonomyLevel,
} from "./autonomy.ts";
// Compaction
export {
	COMPACTION_BOUNDARY_LEAD,
	COMPACTION_DISABLED_NOTICE,
	COMPACTION_REFILLING_NOTICE,
	type CompactionBudgets,
	type CompactionConfig,
	CompactionManager,
	type CompactionManagerDeps,
	type CompactionPhase,
	type CompactionVerification,
	type ContextBreakdown,
	compactionBoundary,
	compactionBudgets,
	compactionThreshold,
	contextBreakdown,
	dropOldestRound,
	dropOldestRoundKeepingBoundary,
	estimateContextTokens,
	estimateContextUsage,
	extractRecentFiles,
	hardContextLimit,
	IDLE_SUMMARY_MIN_TOKENS,
	IDLE_TRIM_GAP_MS,
	idleSummaryFloor,
	isCompactionBoundary,
	keepSuffix,
	LENGTH_RECOVERY_MESSAGE,
	microcompact,
	missingSummarySections,
	SUMMARY_PROMPT,
	SUMMARY_SECTIONS,
	stripAnalysis,
} from "./compaction.ts";
export { partitionToolCalls, type ToolBatch } from "./concurrency.ts";
// Dangerous-command classification
export {
	classifyDangerousCommand,
	type DangerousCommandMatch,
	type DangerousCommandPlatform,
	MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH,
} from "./dangerous-command.ts";
// Which hosts a confined command may reach. Also data only — the proxy that
// enforces it is in @labunbun/tools, which depends on this package.
export {
	decideNetworkRequest,
	describeNetworkPolicy,
	domainMatches,
	isBlockedAddress,
	isBlockedNetworkHost,
	matchDomainRule,
	NETWORK_DOMAIN_PERMISSIONS,
	type NetworkConfinement,
	type NetworkDecision,
	type NetworkDenialReason,
	type NetworkDomainPermission,
	type NetworkDomainRule,
	needsNetworkProxy,
	networkConfinementReason,
	normalizeHost,
} from "./network-policy.ts";
// Bounding what tool output may enter the conversation
export {
	capRoundResults,
	cutText,
	formatCutMarker,
	formatSpillHeader,
	MAX_ROUND_RESULT_CHARS,
	MIN_ROUND_RESULT_CHARS,
	type SpillRequest,
	type SpillWriter,
} from "./output-limits.ts";
// Permission rule engine
export {
	collectReadOnlyToolNames,
	evaluatePermissions,
	formatRule,
	inputMatchesSpecifier,
	normalizePathSpec,
	type PermissionEngineConfig,
	type PermissionRule,
	PLAN_MODE_READ_ONLY_TOOLS,
	parseRuleList,
	parseRuleText,
	RULE_SOURCE_ORDER,
	type RuleSource,
	specifierToRegExp,
} from "./permissions.ts";
// Pipeline / concurrency
export { MalformedToolArguments, type PipelineRunOptions, runToolPipeline } from "./pipeline.ts";
// The sandbox policy: data only. The backends that turn it into something
// executable live in @labunbun/tools, which depends on this package.
export {
	type BuildSandboxPolicyOptions,
	buildSandboxPolicy,
	canRead,
	canWrite,
	type FileSystemAccessMode,
	type FileSystemSandboxEntry,
	type FileSystemSandboxKind,
	type FileSystemSandboxPolicy,
	isWritePermitted,
	NETWORK_SANDBOX_POLICIES,
	type NetworkSandboxPolicy,
	permitsNoWrites,
	type SandboxPolicy,
	type WritableRoot,
	type WritableRootKind,
} from "./sandbox-policy.ts";
// Session loop
export { AgentSession, type AgentSessionOptions } from "./session.ts";
// Session persistence
export {
	type CompactionRecord,
	type CompactionTrigger,
	legacyCwdSlug,
	newEntryId,
	type PreservedFile,
	parseSessionLine,
	type SessionEntry,
	SessionReadError,
	SessionStore,
	type SessionUsageRecord,
	sanitizeCwd,
	sessionFilePath,
	sessionsRoot,
} from "./session-store.ts";
// Shell tokenizing, shared with the classifier
export { COMMAND_SEPARATOR_RE, splitShellCommands, tokenizeShell } from "./shell-tokens.ts";
// How much process a request has earned, and the contract that follows from it
export {
	classifyTask,
	composeTaskScale,
	createTaskCalibration,
	stripTaskScale,
	TASK_SCALE_VALUES,
	type TaskCalibration,
	type TaskKind,
	type TaskScale,
	type TaskShape,
	taskScaleContract,
	taskScaleThinkingLevel,
} from "./task-scale.ts";
// Core types
export type {
	AgentDeps,
	AgentEndReason,
	AgentEvent,
	AgentEventHandler,
	AnyTool,
	BeforeToolCallDecision,
	CompactionCheck,
	LoopHooks,
	ModeChoice,
	NetworkAxis,
	PermissionContext,
	PermissionMode,
	PermissionResult,
	ResolvedToolCall,
	SandboxMode,
	Tool,
	ToolCallContext,
	ToolResult,
	TrimmedToolResults,
	UserMessageOrigin,
} from "./types.ts";
export {
	allow,
	ask,
	buildTool,
	cycleModeChoice,
	DEFAULT_MODE_CHOICE,
	DEFAULT_SANDBOX_FOR_MODE,
	deny,
	describeModeChoice,
	findModeChoice,
	formatRetryNotice,
	MODE_CHOICES,
	PERMISSION_MODES,
	SANDBOX_MODES,
	toWireTools,
} from "./types.ts";
