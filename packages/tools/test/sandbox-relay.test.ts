/**
 * The Windows container relay's pure parts: the configuration token that
 * crosses from `confineSpawn` to the relay process, the argv shape the relay
 * uses to start the real command, and the runtime entry the spec names.
 */
import { describe, expect, test } from "bun:test";
import { windowsArgvCommandLine } from "../src/sandbox/appcontainer.ts";
import { decodeRelayConfig, encodeRelayConfig, type RelayConfig, relayRuntime } from "../src/sandbox/relay.ts";

const sample: RelayConfig = {
	workspace: "G:\\work\\repo",
	network: true,
	readOnly: false,
	command: "C:\\Users\\x\\toolchains\\abc\\node.exe",
	args: ["-e", 'console.log("hi")'],
	cwd: "G:\\work\\repo",
	rewrites: [{ from: "D:\\Program Files\\nodejs", to: "C:\\Users\\x\\toolchains\\abc" }],
};

describe("the relay configuration token", () => {
	test("round-trips every field through one argv-safe base64url token", () => {
		const encoded = encodeRelayConfig(sample);
		expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(decodeRelayConfig(encoded)).toEqual(sample);
	});

	test("round-trips environment overrides and refuses a malformed map", () => {
		const withEnv: RelayConfig = {
			...sample,
			env: { TEMP: "C:\\profile-temp", BUN_INSTALL_CACHE_DIR: "C:\\profile-temp\\bun-cache" },
		};
		expect(decodeRelayConfig(encodeRelayConfig(withEnv))).toEqual(withEnv);
		const badValue = Buffer.from(JSON.stringify({ ...sample, env: { TEMP: 7 } }), "utf8").toString("base64url");
		expect(() => decodeRelayConfig(badValue)).toThrow(/malformed environment overrides/);
		const badShape = Buffer.from(JSON.stringify({ ...sample, env: ["TEMP"] }), "utf8").toString("base64url");
		expect(() => decodeRelayConfig(badShape)).toThrow(/malformed environment overrides/);
	});

	test("refuses a malformed or incomplete token instead of guessing", () => {
		expect(() => decodeRelayConfig("not-json")).toThrow();
		const missing = encodeRelayConfig({ ...sample, command: "" });
		expect(() => decodeRelayConfig(missing)).toThrow(/missing a required field/);
		const badRewrite = Buffer.from(JSON.stringify({ ...sample, rewrites: [{ from: 1, to: "x" }] }), "utf8").toString(
			"base64url",
		);
		expect(() => decodeRelayConfig(badRewrite)).toThrow(/malformed staged-toolchain rewrite/);
	});
});

describe("the relay runtime argv", () => {
	test("a source checkout runs the script beside the module; a compiled build re-enters __relay", () => {
		const source = relayRuntime(() => true);
		expect(source[0]).toBe(process.execPath);
		expect(source[1]).toMatch(/relay-main\.ts$/);
		expect(relayRuntime(() => false)).toEqual([process.execPath, "__relay"]);
	});
});

describe("standard Windows argv quoting", () => {
	test("leaves plain arguments alone and wraps ones carrying spaces or quotes", () => {
		expect(windowsArgvCommandLine(["node", "-e", "1"])).toBe("node -e 1");
		expect(windowsArgvCommandLine(["C:\\Program Files\\x.exe", "a b"])).toBe('"C:\\Program Files\\x.exe" "a b"');
		expect(windowsArgvCommandLine([""])).toBe('""');
	});

	test("escapes embedded quotes and the backslashes in front of them", () => {
		expect(windowsArgvCommandLine(["node", "-e", 'console.log("hi")'])).toBe('node -e "console.log(\\"hi\\")"');
		expect(windowsArgvCommandLine(['a\\"b'])).toBe('"a\\\\\\"b"');
		expect(windowsArgvCommandLine(["C:\\dir with space\\"])).toBe('"C:\\dir with space\\\\"');
	});
});
