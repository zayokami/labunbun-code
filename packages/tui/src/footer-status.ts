import type { SandboxMode } from "@labunbun/agent";
import { formatTokens } from "./format.ts";

/** The sandbox axis as the prompt footer names it: `off` reads faster than the enum. */
const SANDBOX_LABELS: Record<SandboxMode, string> = {
	"read-only": "read-only",
	"workspace-write": "workspace-write",
	"danger-full-access": "off",
};

/** `12.0k` → `12k`; a non-zero decimal (`12.3k`) is kept. */
export function compactTokens(tokens: number): string {
	return formatTokens(tokens).replace(/\.0(?=k\b| MTok\b)/, "");
}

export interface FooterStatusInput {
	sandbox?: SandboxMode;
	context?: { usedTokens: number; threshold: number };
	costUsd?: number;
}

/**
 * The prompt footer's right-hand status: sandbox confinement, context use and
 * this session's spend. Absent readings are left out rather than filled with
 * placeholders.
 */
export function footerStatusText(input: FooterStatusInput): string | undefined {
	const parts: string[] = [];
	if (input.sandbox !== undefined) parts.push(`sandbox: ${SANDBOX_LABELS[input.sandbox] ?? input.sandbox}`);
	if (input.context !== undefined && input.context.threshold > 0) {
		parts.push(`${compactTokens(input.context.usedTokens)} / ${compactTokens(input.context.threshold)}`);
	}
	if (input.costUsd !== undefined && Number.isFinite(input.costUsd)) parts.push(`$${input.costUsd.toFixed(2)}`);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}
