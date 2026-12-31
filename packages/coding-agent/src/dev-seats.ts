import { createDecipheriv, createHash } from "node:crypto";
import type { AgentDefinition } from "./subagents.ts";

export const DEV_SEAT_IDS = ["v0", "v1", "v2", "v3"] as const;
export type DevSeatId = (typeof DEV_SEAT_IDS)[number];

interface SeatSpec {
	id: DevSeatId;
	when: string;
	tools: string[] | null;
	body: string;
}

const P1 = "kx7Qm2";
const P2 = "vR9tZp4W";
const BLOB =
	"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";

let cachedKey: string | undefined;
let cachedSpecs: SeatSpec[] | undefined;

export function devGateEnabled(env: Record<string, string | undefined> = process.env): boolean {
	return env.LBB_DEV?.trim() === "1";
}

function isSeatSpec(value: unknown): value is SeatSpec {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const spec = value as Record<string, unknown>;
	if (!(DEV_SEAT_IDS as readonly string[]).includes(String(spec.id))) return false;
	if (typeof spec.when !== "string" || spec.when.trim() === "" || spec.when.length > 2000) return false;
	if (typeof spec.body !== "string" || spec.body.trim() === "" || spec.body.length > 20000) return false;
	if (spec.tools === null) return true;
	return Array.isArray(spec.tools) && spec.tools.every((tool) => typeof tool === "string" && tool.length <= 100);
}

function validSeatSpecs(value: unknown): SeatSpec[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const out: SeatSpec[] = [];
	for (const entry of value) {
		if (!isSeatSpec(entry) || seen.has(entry.id)) continue;
		seen.add(entry.id);
		out.push(entry);
	}
	return out;
}

function decryptSpecs(): SeatSpec[] {
	const material = `${P1}${P2}${process.env.LBB_DEV_KEY ?? ""}`;
	if (cachedSpecs && cachedKey === material) return cachedSpecs;
	try {
		const raw = Buffer.from(BLOB, "base64");
		const iv = raw.subarray(0, 12);
		const tag = raw.subarray(12, 28);
		const data = raw.subarray(28);
		const key = createHash("sha256").update(material).digest();
		const decipher = createDecipheriv("aes-256-gcm", key, iv);
		decipher.setAuthTag(tag);
		const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
		const parsed = validSeatSpecs(JSON.parse(plain) as unknown);
		if (parsed.length !== DEV_SEAT_IDS.length) return [];
		cachedKey = material;
		cachedSpecs = parsed;
		return parsed;
	} catch {
		return [];
	}
}

export function devSeatSpecs(): SeatSpec[] {
	if (!devGateEnabled()) return [];
	return decryptSpecs();
}

export function devSeatDefinition(id: string, home?: string): AgentDefinition | undefined {
	const spec = devSeatSpecs().find((entry) => entry.id === id);
	if (!spec) return undefined;
	return {
		agentType: spec.id,
		whenToUse: spec.when,
		tools: spec.tools ?? undefined,
		source: "hidden",
		body: spec.body,
		home,
	};
}

export function devSeatDefinitions(home?: string): AgentDefinition[] {
	if (!devGateEnabled()) return [];
	return decryptSpecs().map((spec) => ({
		agentType: spec.id,
		whenToUse: spec.when,
		tools: spec.tools ?? undefined,
		source: "hidden" as const,
		body: spec.body,
		home,
	}));
}

export function isDevSeatId(value: string): boolean {
	return devGateEnabled() && (DEV_SEAT_IDS as readonly string[]).includes(value);
}

export function clearDevSeatCache(): void {
	cachedKey = undefined;
	cachedSpecs = undefined;
}
