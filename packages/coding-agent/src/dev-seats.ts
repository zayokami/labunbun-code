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
