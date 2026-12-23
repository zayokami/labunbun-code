/**
 * The default read-deny list: secret stores in the user's home, the Docker
 * socket, and the user's `permissions.denyRead` additions. Pure, so every row
 * runs on every platform.
 */
import { describe, expect, test } from "bun:test";
import {
	DEFAULT_DENIED_HOME_DIRS,
	DEFAULT_DENIED_SYSTEM_PATHS,
	describeDeniedReadPaths,
	resolveDeniedReadPaths,
} from "../src/sandbox/default-read-denied.ts";

describe("the default read-deny list", () => {
	test("names the secret stores under the supplied home and the Docker socket", () => {
		const paths = resolveDeniedReadPaths({ home: "/home/u" });
		expect(paths).toEqual([...DEFAULT_DENIED_HOME_DIRS.map((dir) => `/home/u/${dir}`), ...DEFAULT_DENIED_SYSTEM_PATHS]);
		expect(paths).toContain("/home/u/.ssh");
		expect(paths).toContain("/home/u/.aws");
		expect(paths).toContain("/home/u/.gnupg");
		expect(paths).toContain("/home/u/.kube");
		expect(paths).toContain("/var/run/docker.sock");
	});

	test("does not invent home-relative defaults when no home was supplied", () => {
		expect(resolveDeniedReadPaths()).toEqual([...DEFAULT_DENIED_SYSTEM_PATHS]);
		expect(resolveDeniedReadPaths({ home: "" })).toEqual([...DEFAULT_DENIED_SYSTEM_PATHS]);
	});

	test("configured paths are additive, tilde-expanded, canonicalised, and deduplicated", () => {
		const paths = resolveDeniedReadPaths({
			home: "C:\\Users\\u\\",
			configured: ["~/.ssh", "~/work/secrets", "C:/Users/u/.ssh", "  /etc/keys  ", "", "relative/path", "/"],
		});
		expect(paths).toEqual([
			"C:/Users/u/.ssh",
			"C:/Users/u/.aws",
			"C:/Users/u/.gnupg",
			"C:/Users/u/.kube",
			"/var/run/docker.sock",
			"C:/Users/u/work/secrets",
			"/etc/keys",
		]);
	});

	test("a tilde entry without a home is dropped rather than left relative", () => {
		expect(resolveDeniedReadPaths({ configured: ["~/secret"] })).toEqual([...DEFAULT_DENIED_SYSTEM_PATHS]);
	});

	test("the filesystem root and a bare drive root are never denied", () => {
		expect(resolveDeniedReadPaths({ configured: ["/", "C:\\", "D:/"] })).toEqual([...DEFAULT_DENIED_SYSTEM_PATHS]);
	});

	test("configured paths with dot segments are normalized before storing", () => {
		const paths = resolveDeniedReadPaths({
			home: "/home/u",
			configured: ["/home/u/.aws/../.ssh", "/etc/keys/./sub/..", "C:/x/a/../b"],
		});
		expect(paths).toContain("/home/u/.ssh");
		expect(paths).toContain("/etc/keys");
		expect(paths).toContain("C:/x/b");
		expect(paths).not.toContain("/home/u/.aws/../.ssh");
	});

	test("the /permissions description abbreviates the home prefix", () => {
		expect(describeDeniedReadPaths({ home: "/home/u" })).toBe(
			"Read denied: ~/.ssh, ~/.aws, ~/.gnupg, ~/.kube, /var/run/docker.sock",
		);
		expect(describeDeniedReadPaths({ home: "/home/u", configured: ["/etc/keys"] })).toContain("/etc/keys");
	});
});
