#!/usr/bin/env bun
/**
 * Build the Windows installer with Inno Setup 6.
 *
 * Usage: bun run installer:build
 *
 * ISCC.exe is located from the ISCC environment variable, PATH, the Inno
 * Setup uninstall registry key, or the default install directories, in that
 * order. Nothing here assumes a particular drive or user profile.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const SCRIPT = join(REPO, "installer", "labunbun.iss");
const BINARY = join(REPO, "dist", "labunbun-x64.exe");

const REGISTRY_KEYS = [
	"HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Inno Setup 6_is1",
	"HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Inno Setup 6_is1",
	"HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Inno Setup 6_is1",
];

/**
 * Windows `where` and `reg` write in the console's active code page, so a
 * non-ASCII profile or Program Files path decoded as UTF-8 came out garbled.
 * PowerShell runs with its output encoding pinned to UTF-8 instead.
 */
function runPowerShellUtf8(script: string): { status: number | null; stdout: string } {
	const prelude = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; ";
	const result = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", prelude + script], {
		encoding: "utf8",
		windowsHide: true,
	});
	return { status: result.status, stdout: result.stdout ?? "" };
}

function fromPath(): string | undefined {
	const found = runPowerShellUtf8(
		"Get-Command ISCC.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source",
	);
	if (found.status !== 0) return undefined;
	const row = found.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	return row !== undefined && existsSync(row) ? row : undefined;
}

function fromRegistry(): string | undefined {
	const keys = REGISTRY_KEYS.map((key) => key.replace(/^([A-Z]+)\\/, "$1:\\"));
	const script =
		`foreach ($k in @(${keys.map((key) => `'${key}'`).join(",")})) { ` +
		"try { $v = (Get-ItemProperty -Path $k -ErrorAction Stop).InstallLocation; " +
		"if ($v) { Write-Output $v; break } } catch {} }";
	const found = runPowerShellUtf8(script);
	const location = found.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (location === undefined) return undefined;
	const candidate = join(location, "ISCC.exe");
	return existsSync(candidate) ? candidate : undefined;
}

function fromDefaultDirectories(): string | undefined {
	const roots = [
		process.env["ProgramFiles(x86)"],
		process.env.ProgramFiles,
		"C:\\Program Files (x86)",
		"C:\\Program Files",
	];
	for (const root of roots) {
		if (!root) continue;
		const candidate = join(root, "Inno Setup 6", "ISCC.exe");
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

function findIscc(): string | undefined {
	const explicit = process.env.ISCC;
	if (explicit && existsSync(explicit)) return explicit;
	return fromPath() ?? fromRegistry() ?? fromDefaultDirectories();
}

if (process.platform !== "win32") {
	console.error("The Windows installer can only be built on Windows.");
	process.exit(1);
}

const iscc = findIscc();
if (!iscc) {
	console.error("ISCC.exe was not found. Install Inno Setup 6, add it to PATH, or set ISCC to its full path.");
	process.exit(1);
}

if (!existsSync(BINARY)) {
	console.error(`The release binary is missing: ${BINARY}\nRun \`bun run bin:build\` first.`);
	process.exit(1);
}

// The same label package-release.ts reads, so the installer it copies carries
// the alpha the rest of the artifacts carry and the setup for a later alpha
// does not overwrite the earlier one's.
const alpha = process.env.LABUNBUN_ALPHA ?? "alpha1";
if (!/^alpha[0-9]*$/.test(alpha)) {
	console.error(`LABUNBUN_ALPHA is not an alpha label: ${alpha}`);
	process.exit(1);
}

console.log(`Using ${iscc}`);
const compiled = spawnSync(iscc, [`/DAlpha=${alpha}`, SCRIPT], { cwd: REPO, stdio: "inherit", windowsHide: true });
if (compiled.error) {
	console.error(compiled.error.message);
	process.exit(1);
}
process.exit(compiled.status ?? 1);
