import { describe, expect, test } from "bun:test";
import { hasSecrets, redactContext, redactSecrets, redactWithSummary } from "../src/redact.ts";
import { assistantMessage, textContent, toolResultMessage, userMessage } from "../src/types.ts";

describe("redactSecrets", () => {
	test("redacts complete and truncated PEM private key blocks", () => {
		const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----";
		const redacted = redactSecrets(`before\n${pem}\nafter`);
		expect(redacted).toContain("-----BEGIN OPENSSH PRIVATE KEY-----");
		expect(redacted).toContain("[REDACTED: private key]");
		expect(redacted).not.toContain("b3BlbnNzaC1rZXktdjEAAAAA");
		expect(redacted).toContain("after");

		const truncated = redactSecrets("-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA");
		expect(truncated).toContain("[REDACTED: private key]");
		expect(truncated).not.toContain("MIIEowIBAAKCAQEA");
	});

	test("redacts dotenv assignments and leaves non-secret keys", () => {
		const envPlaceholder = "API_KEY=" + "$" + "{FROM_ENV}";
		const input = [
			"OPENAI_API_KEY=sk-1234567890abcdefghijklmnop",
			"DB_PASSWORD=hunter2",
			"DATABASE_URL=postgres://user:secret@db.example:5432/app",
			"EMPTY_SECRET=",
			envPlaceholder,
			"PORT=3000",
		].join("\n");
		const redacted = redactSecrets(input);
		expect(redacted).toContain("OPENAI_API_KEY=[REDACTED");
		expect(redacted).toContain("DB_PASSWORD=[REDACTED]");
		expect(redacted).toContain("DATABASE_URL=[REDACTED]");
		expect(redacted).toContain("PORT=3000");
		expect(redacted).not.toContain("hunter2");
		expect(redacted).not.toContain("sk-1234567890");
		expect(redacted).not.toContain("user:secret@");
		// Placeholders and empty values are not secrets.
		expect(redacted).toContain(envPlaceholder);
		expect(redacted).toContain("EMPTY_SECRET=");
	});

	test("redacts JSON and quoted assignments by key name", () => {
		const redacted = redactSecrets(
			'{"password":"hunter2","api_key": "sk_live_abcdefghijklmnop","host":"db.local","empty":"","token":"[REDACTED]"}',
		);
		expect(redacted).not.toContain("hunter2");
		expect(redacted).not.toContain("sk_live_abcdefghijklmnop");
		expect(redacted).toContain('"host":"db.local"');
		expect(redacted).toContain('"empty":""');
		expect(redacted).toContain('"token":"[REDACTED]"');
	});

	test("redacts known provider token formats", () => {
		// Built from separate chunks so the committed fixture is not itself a
		// provider-shaped token that secret scanners flag.
		const chunks: Array<[string, string, string?]> = [
			["sk-ant-api03-", "fghijklmnop012345"],
			["ghp_", "0123456789abcdefghijklmnopqrstuv"],
			["github_pat_", "abcdefghijklmnopqrstuv012345"],
			["AKIA", "ZYXWVUTSRQPONMLK"],
			["AIza", "SyTestKey1234567890abcdefghijklmn"],
			["xoxb-", "1234567890-abcdefghij"],
			["eyJhbGciOiJIUzI1NiJ9.", "eyJzdWIiOiIxMjM0NTY3ODkwIn0.", "abcdefghijklmnop"],
		];
		for (const parts of chunks) {
			const token = parts.join("");
			const redacted = redactSecrets(`token is ${token} here`);
			expect(redacted, token).not.toContain(token);
			expect(redacted, token).toContain("REDACTED");
		}
	});

	test("redacts URL credentials, query secrets, auth headers and CLI flags", () => {
		expect(redactSecrets("postgres://bob:p%40ss@db.local:5432/app")).toBe(
			"postgres://bob:[REDACTED]@db.local:5432/app",
		);
		expect(redactSecrets("https://api.test/v1?x=1&access_token=abc123&y=2")).toBe(
			"https://api.test/v1?x=1&access_token=[REDACTED]&y=2",
		);
		expect(redactSecrets("Authorization: Bearer abcdefghijklmnopqrstuvwxyz")).toBe("Authorization: Bearer [REDACTED]");
		expect(redactSecrets("Cookie: session=abc; other=def")).toBe("Cookie: [REDACTED]");
		expect(redactSecrets("run --password hunter2 --verbose")).toBe("run --password [REDACTED] --verbose");
	});

	test("leaves ordinary prose and code alone, and is idempotent", () => {
		const plain = "The token budget is 12000; return the access token from getUser().";
		expect(redactSecrets(plain)).toBe(plain);
		expect(hasSecrets(plain)).toBe(false);
		const once = redactSecrets("API_KEY=abcdef\nAuthorization: Bearer abcdefghijklmnopqrstuvwx");
		expect(redactSecrets(once)).toBe(once);
		expect(redactWithSummary("API_KEY=abcdef").redactions.length).toBeGreaterThan(0);
	});
});

describe("redactContext", () => {
	test("redacts messages, system prompt and tool schemas, and reuses unchanged objects", () => {
		const secret = "sk-1234567890abcdefghijklmnop";
		const clean = { systemPrompt: "be helpful", messages: [userMessage("hi")] };
		expect(redactContext(clean)).toBe(clean);

		const context = {
			systemPrompt: `use ${secret}`,
			messages: [
				userMessage(`key is ${secret}`),
				assistantMessage({
					provider: "faux",
					model: "m",
					content: [{ type: "toolCall", id: "c1", name: "Bash", arguments: `{"command":"echo ${secret}"}` }],
					stopReason: "toolUse",
				}),
				toolResultMessage("c1", "Bash", [textContent(`output ${secret}`)], false),
			],
			tools: [
				{
					name: "Bash",
					description: "run",
					parameters: { type: "object" as const, properties: { password: { type: "string", default: "hunter2" } } },
				},
			],
		};
		const redacted = redactContext(context);
		expect(redacted).not.toBe(context);
		const serialized = JSON.stringify(redacted);
		expect(serialized).not.toContain(secret);
		expect(serialized).not.toContain("hunter2");
		expect(serialized).toContain("REDACTED");
		// The original context is untouched.
		expect(JSON.stringify(context)).toContain(secret);
		expect(redacted.messages[0]).toMatchObject({ content: "key is [REDACTED: api key]" });
	});

	test("caches redacted messages and tools by identity across calls", () => {
		const secret = "sk-1234567890abcdefghijklmnop";
		const user = userMessage(`key is ${secret}`);
		const tool = {
			name: "Bash",
			description: `run with ${secret}`,
			parameters: { type: "object" as const, properties: {} },
		};
		const context = { systemPrompt: "sys", messages: [user], tools: [tool] };
		const first = redactContext(context);
		const second = redactContext(context);
		expect(second.messages[0]).toBe(first.messages[0]);
		expect(second.tools?.[0]).toBe(first.tools?.[0]);
		expect(second.messages[0]).not.toBe(user);
		expect(second.tools?.[0]).not.toBe(tool);
		const clean = userMessage("plain");
		const cleanTool = { name: "Read", description: "read", parameters: { type: "object" as const, properties: {} } };
		const cleanContext = { systemPrompt: "sys", messages: [clean], tools: [cleanTool] };
		expect(redactContext(cleanContext)).toBe(cleanContext);
	});

	test("redacts unquoted YAML/JS-object credentials", () => {
		const input = [
			"password: hunter2",
			"aws_secret_access_key: wJalrXUtnFEMI/K7MDENG",
			"api_key: abc123",
			"name: ok",
			"Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
		].join("\n");
		const redacted = redactSecrets(input);
		expect(redacted).toContain("password: [REDACTED]");
		expect(redacted).toContain("aws_secret_access_key: [REDACTED]");
		expect(redacted).toContain("api_key: [REDACTED]");
		expect(redacted).toContain("name: ok");
		expect(redacted).toContain("Authorization: Bearer [REDACTED]");
		expect(redacted).not.toContain("hunter2");
		expect(redacted).not.toContain("wJalrXUtnFEMI");
	});

	test("long repeated identifier-like output is scanned in linear time", () => {
		const long = "k".repeat(200_000);
		const started = performance.now();
		expect(redactSecrets(long)).toBe(long);
		expect(performance.now() - started).toBeLessThan(2000);
	});
});
