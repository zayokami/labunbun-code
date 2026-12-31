export const TUI_PACKAGE_VERSION = "0.1.0.6";

export {
	mountRepl,
	type PromptSubmitResult,
	type PromptSubmitVerdict,
	type ReplAppHandle,
	type ReplAppOptions,
	// Exported for the poll that feeds the shell row: what "unchanged" means is
	// worth pinning down in a test, and no test mounts the whole app.
	sameLines,
	sameShells,
} from "./app.tsx";
export { type WheelEntry, wheelEntries, wheelMove, wheelStart } from "./command-wheel.ts";
export { CommandWheel } from "./components/CommandWheel.tsx";
export {
	ListPickerDialog,
	type ListPickerState,
	type PickerItem,
	type PickerPreview,
} from "./components/ListPickerDialog.tsx";
export { MessageList, StreamingPreview } from "./components/MessageList.tsx";
export { OnScreenKeyboard } from "./components/OnScreenKeyboard.tsx";
export { PermissionDialog } from "./components/PermissionDialog.tsx";
export { PhraseConfirmDialog } from "./components/PhraseConfirmDialog.tsx";
export { PromptInput } from "./components/PromptInput.tsx";
export { QueuedMessages, queuedHint, queuedPreview } from "./components/QueuedMessages.tsx";
export { connectSessionToStore, helpText, REPL, type ReplProps } from "./components/REPL.tsx";
export {
	BATTERY_CABLE,
	BATTERY_CELLS,
	BATTERY_EMPTY,
	BATTERY_FULL,
	backgroundShellRow,
	batteryBar,
	StatusLine,
} from "./components/StatusLine.tsx";
export { TextPromptDialog } from "./components/TextPromptDialog.tsx";
export {
	chunkForConPTY,
	chunkWritesForConPTY,
	isConPTYHost,
	MAX_CONPTY_WRITE,
	stripScrollbackErase,
} from "./conpty.ts";
export {
	type Appearance,
	appearanceFromColorFgBg,
	appearanceFromEnvironment,
	type DetectAppearanceOptions,
	detectAppearance,
	parseBackgroundLuminance,
} from "./detect-appearance.ts";
export {
	describeEditor,
	type EditingMode,
	type EditingModeInput,
	type EditorKind,
	editorShadowNotice,
	opposingEditorKey,
	resolveEditingMode,
} from "./editing-mode.ts";
export { formatElapsed } from "./elapsed.ts";
export {
	contextPercentUsed,
	formatTokens,
	formatTokenTotal,
	getTokenUnit,
	setTokenUnit,
	TOKEN_UNITS,
	type TokenUnit,
} from "./format.ts";
export { type TextInputActions, type TextInputState, useTextInput } from "./hooks/useTextInput.ts";
export {
	catalogKeys,
	catalogParityIssues,
	getLocale,
	LOCALE_LABELS,
	type Locale,
	languagePromptName,
	localeLabel,
	normalizeLocale,
	resetTranslationDiagnostics,
	resolveLocale,
	SUPPORTED_LOCALES,
	setLocale,
	subscribeLocale,
	supportedLocaleList,
	t,
	tn,
	tr,
	translateCommandDescription,
	translationDiagnostics,
	useT,
} from "./i18n.ts";
export { inputTrace, installStdinTrace } from "./input-trace.ts";
export { LIVE_OUTPUT_LINES, liveOutputLines, livePreviewTargets } from "./live-output.ts";
export { type Block, type InlineSpan, parseBlocks, parseInline } from "./markdown.ts";
export {
	OSK_PAGES,
	type OskCursor,
	type OskKey,
	type OskPage,
	oskClamp,
	oskKeyAt,
	oskLabel,
	oskMove,
	oskPage,
	oskTurn,
	oskType,
} from "./osk.ts";
export {
	isAimedAt,
	type PadActionHandler,
	type PadPromptHandle,
	type PadPromptRef,
	usePadAction,
	usePadStatus,
} from "./pad.ts";
export { expandPasteTokens, makePasteToken, normalizePaste, shouldPlaceholderize } from "./paste.ts";
export {
	alwaysAllowLabel,
	MAX_DENIAL_MESSAGE_CHARS,
	type PermissionOption,
	type PermissionReply,
	permissionOptions,
	replyAllowed,
	replyDenyMessage,
	replyMessage,
	ruleSpecifierFor,
} from "./permission-options.ts";
export { applyFileCompletion, currentAtWord, filterFiles } from "./prompt-files.ts";
export {
	CellBuffer,
	CellGrid,
	type CellStyle,
	type Color,
	type CursorPosition,
	codePointWidth,
	diffBuffers,
	displayWidth,
	encodeFrame,
	type FrameOp,
	type FrameOptions,
	graphemeWidth,
	type ScreenStream,
	StyleTable,
	TerminalScreen,
	type TerminalScreenOptions,
} from "./render/index.ts";
export { createStore, type Store, useStore } from "./store.ts";
export { TerminalCapabilitiesContext, useTerminalCapabilities } from "./terminal-context.ts";
export {
	batteryGlyphs,
	boxBorderStyle,
	dotGlyph,
	resultIndent,
	resultLead,
	spinnerFrames,
} from "./terminal-glyphs.ts";
export {
	filterTerminalOutput,
	installTerminalOutputAdapter,
	TerminalOutputFilter,
	type TerminalOutputFilterOptions,
	type WritableLike,
} from "./terminal-output.ts";
export {
	DEFAULT_TERMINAL_CAPABILITIES,
	describeTerminalProfile,
	isLegacyTerminal,
	parseTerminalProfileId,
	resolveTerminalCapabilities,
	TERMINAL_PROFILE_HELP,
	TERMINAL_PROFILE_IDS,
	type TerminalAlternateScreen,
	type TerminalCapabilities,
	type TerminalColorDepth,
	type TerminalKeypadMode,
	type TerminalNotificationMode,
	type TerminalProfileId,
} from "./terminal-profile.ts";
export {
	ANSI16_NAMES,
	ASCII_MARKS,
	parseThemeColor,
	projectThemeColor,
	projectThemeForTerminal,
} from "./terminal-theme.ts";
export {
	isStateTone,
	resolveFocusStyle,
	resolveTextStyle,
	TEXT_LEVELS,
	TEXT_TONES,
	type TextLevel,
	type TextStyle,
	type TextTone,
} from "./text-hierarchy.ts";
export {
	AUTO_THEME_NAME,
	BUILT_IN_THEME_NAMES,
	BUILT_IN_THEMES,
	CHRISTMAS,
	DARK_THEME,
	DEFAULT_THEME,
	DEUTERANOPIA_DARK,
	deriveTheme,
	HALLOWEEN,
	HIGH_CONTRAST_DARK,
	HIGH_CONTRAST_LIGHT,
	LIGHT_THEME,
	NEW_YEAR_2027,
	resolveBuiltInTheme,
	SPIDERMAN,
	SPLATOON,
	THEME_TOKEN_KEYS,
	type Theme,
	type ThemeBold,
	ThemeContext,
	type ThemeMarks,
	type ThemeOverrides,
	TRITANOPIA_DARK,
	themeForAppearance,
	useTheme,
} from "./theme.ts";
export {
	type ActivityView,
	INPUT_FULL_MAX,
	initialUiState,
	type PendingTool,
	type PermissionDialogState,
	type PhraseConfirmRequest,
	type PhraseConfirmState,
	type QueuedMessage,
	RESULT_TEXT_CAP,
	reduceEvent,
	type StatusCardData,
	type StatusPhase,
	type TextPromptRequest,
	type TextPromptState,
	toolFullView,
	toolPreview,
	type UiBackgroundShell,
	type UiEntry,
	type UiStartupNote,
	type UiState,
} from "./ui-state.ts";
