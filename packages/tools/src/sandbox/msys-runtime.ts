/**
 * MSYS2/Cygwin runtime compatibility for the Windows AppContainer backend.
 *
 * AppContainer processes are created with mandatory ASLR enabled at
 * `CreateProcessW` time; Cygwin's fork expects parent and child to map the
 * same images at the same addresses. Giving every staged PE image the
 * dynamic-base bit turns that into the ordinary loader path, where a forked
 * child loading the same file identity as its live parent shares the parent's
 * image base. The msys-2.0.dll patch set then covers what the container
 * token changes about named objects:
 *
 *   - named pipes are created under `\\.\pipe\LOCAL\` (both the Win32 API
 *     pipe path and the nt_create path used by `pipe()`);
 *   - every Cygwin security descriptor defers to the creator token's default
 *     DACL (which carries the AppContainer package/capability SIDs), instead
 *     of building a DACL that lacks them; the one direct descriptor reader
 *     (cygheap_user::init's default-DACL update) is bypassed;
 *   - every named object's security descriptor is accepted when one
 *     AppContainer process opens another's object in the same profile.
 *
 * The host creates the two Cygwin shared object directories under
 * `\BaseNamedObjects` and `\Sessions\BNOLINKS\<id>` with an ACE for the
 * sandbox capability SID; the container cannot create children there itself.
 * Handles to those directories stay open for the life of the host process.
 */

import { dlopen, FFIType, type Pointer, ptr } from "bun:ffi";
import {
	closeSync,
	type Dirent,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

const MSYS_RUNTIME_RELATIVE_PATH = join("usr", "bin", "msys-2.0.dll");
const MSYS_SHARED_ID = "msys-2.0S5";

const IMAGE_DLLCHARACTERISTICS_DYNAMIC_BASE = 0x0040;
const IMAGE_DIRECTORY_ENTRY_BASERELOC = 5;

export interface StagedToolchainPatchResult {
	/** Number of staged PE images that gained the dynamic-base characteristic. */
	dynamicBaseImages: number;
	/** Whether the known msys-2.0.dll build was patched for the container. */
	msysRuntimePatched: boolean;
	/** Why the msys patch was skipped, when it was. */
	msysRuntimeSkipped?: string;
}

/**
 * Enable DYNAMIC_BASE on every relocatable PE image in the staged tree and,
 * when the staged tree carries the supported msys-2.0.dll build, patch its
 * container compatibility points. In-place throughout: file sizes never
 * change, so the stage manifest's size anchors stay valid.
 */
export function patchStagedToolchain(root: string): StagedToolchainPatchResult {
	let dynamicBaseImages = 0;
	const stack = [root];
	while (stack.length > 0) {
		const dir = stack.pop() as string;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
				continue;
			}
			if (!entry.isFile()) continue;
			const lower = entry.name.toLowerCase();
			if (!lower.endsWith(".exe") && !lower.endsWith(".dll")) continue;
			if (enableDynamicBaseFile(full)) dynamicBaseImages += 1;
		}
	}
	const msysDll = join(root, MSYS_RUNTIME_RELATIVE_PATH);
	if (!existsSync(msysDll))
		return { dynamicBaseImages, msysRuntimePatched: false, msysRuntimeSkipped: "no msys-2.0.dll in the staged tree" };
	const patched = patchMsysRuntime(msysDll);
	return { dynamicBaseImages, msysRuntimePatched: patched.patched, msysRuntimeSkipped: patched.reason };
}

interface PeHeader {
	optionalHeaderOffset: number;
	optionalMagic: number;
	dllCharacteristicsOffset: number;
	dataDirectoryOffset: number;
	relocationRva: number;
	relocationSize: number;
}

function parsePeHeader(header: Buffer): PeHeader | null {
	if (header.length < 0x40 || header[0] !== 0x4d || header[1] !== 0x5a) return null;
	const peOffset = header.readUInt32LE(0x3c);
	if (peOffset + 24 > header.length) return null;
	if (header.toString("latin1", peOffset, peOffset + 4) !== "PE\0\0") return null;
	const numberOfSections = header.readUInt16LE(peOffset + 6);
	const optionalHeaderSize = header.readUInt16LE(peOffset + 20);
	const optionalHeaderOffset = peOffset + 24;
	if (optionalHeaderOffset + Math.min(optionalHeaderSize, 70) > header.length) return null;
	const optionalMagic = header.readUInt16LE(optionalHeaderOffset);
	const dataDirectoryStart = optionalMagic === 0x20b ? 112 : optionalMagic === 0x10b ? 96 : -1;
	if (dataDirectoryStart < 0) return null;
	const dataDirectoryOffset = optionalHeaderOffset + dataDirectoryStart;
	if (dataDirectoryOffset + 6 * 8 > header.length) return null;
	const secOffset = optionalHeaderOffset + optionalHeaderSize;
	if (secOffset + numberOfSections * 40 > header.length) return null;
	return {
		optionalHeaderOffset,
		optionalMagic,
		dllCharacteristicsOffset: optionalHeaderOffset + 70,
		dataDirectoryOffset,
		relocationRva: header.readUInt32LE(dataDirectoryOffset + IMAGE_DIRECTORY_ENTRY_BASERELOC * 8),
		relocationSize: header.readUInt32LE(dataDirectoryOffset + IMAGE_DIRECTORY_ENTRY_BASERELOC * 8 + 4),
	};
}

function enableDynamicBaseFile(filePath: string): boolean {
	let fd: number | null = null;
	try {
		// PE headers and section table live well inside 8 KiB for every image we stage.
		fd = openSync(filePath, "r+");
		const header = Buffer.alloc(8192);
		const read = readSync(fd, header, 0, header.length, 0);
		const pe = parsePeHeader(header.subarray(0, read));
		if (pe === null) return false;
		const characteristics = header.readUInt16LE(pe.dllCharacteristicsOffset);
		if ((characteristics & IMAGE_DLLCHARACTERISTICS_DYNAMIC_BASE) !== 0) return false;
		if (pe.relocationSize === 0) return false;
		const updated = Buffer.alloc(2);
		updated.writeUInt16LE(characteristics | IMAGE_DLLCHARACTERISTICS_DYNAMIC_BASE, 0);
		writeSync(fd, updated, 0, 2, pe.dllCharacteristicsOffset);
		return true;
	} catch {
		return false;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Closing a read/write handle that failed earlier is best-effort.
			}
		}
	}
}

function sectionFileOffset(buffer: Buffer, rva: number): number | null {
	if (buffer.length < 0x40 || buffer[0] !== 0x4d || buffer[1] !== 0x5a) return null;
	const peOffset = buffer.readUInt32LE(0x3c);
	if (peOffset + 24 > buffer.length || buffer.toString("latin1", peOffset, peOffset + 4) !== "PE\0\0") return null;
	const numberOfSections = buffer.readUInt16LE(peOffset + 6);
	const optionalHeaderSize = buffer.readUInt16LE(peOffset + 20);
	const sectionTable = peOffset + 24 + optionalHeaderSize;
	for (let index = 0; index < numberOfSections; index += 1) {
		const entry = sectionTable + index * 40;
		if (entry + 40 > buffer.length) return null;
		const virtualSize = buffer.readUInt32LE(entry + 8);
		const virtualAddress = buffer.readUInt32LE(entry + 12);
		const rawSize = buffer.readUInt32LE(entry + 16);
		const rawPointer = buffer.readUInt32LE(entry + 20);
		const span = Math.max(virtualSize, rawSize);
		if (rva >= virtualAddress && rva < virtualAddress + span) {
			const offset = rawPointer + (rva - virtualAddress);
			return offset < buffer.length ? offset : null;
		}
	}
	return null;
}

const MSYS_RUNTIME_SITES = {
	secUser: 0x161d40,
	uinfoCall1: 0xb2906,
	uinfoCall2: 0xb29dd,
	uinfoEpilogue: 0xb2a13,
	everyoneSd: 0x161ff0,
	nullSdp: 0x2ed420,
	fmtLea: 0xfaf77,
	newString: 0x297280,
} as const;

const MSYS_RUNTIME_SITE_BYTES = {
	secUser: "5756534883ec3044894c24284889cb4989d1488d49404c89442420ba01000000",
	uinfoCall1: "e8adfa1300",
	uinfoCall2: "e8d6f91300",
	everyoneSd: "565348",
	nullSdp: "01000400",
	fmtLea: "488d150a861c00",
} as const;

const MSYS_PIPE_PREFIX = Buffer.from("\\\\.\\pipe\\msys-%S-", "latin1");
const MSYS_PIPE_PREFIX_LOCAL = Buffer.from("\\\\.\\pipe\\LOCAL\\%S", "latin1");
const MSYS_PIPE_PREFIX_COUNT = 2;

const MSYS_NT_PIPE_FORMAT = "LOCAL\\%S-%u-\0";

// A CreateProcessW wrapper installed in the body of sec_acl (whose entry is
// reduced to `xor eax, eax; ret`, harmless because __sec_user no longer calls
// it and the only other caller is setuid spawn). It injects
// PROCESS_CREATION_MITIGATION_POLICY_HIGH_ENTROPY_ASLR_ALWAYS_OFF into every
// msys-created child so stack/TEB randomization stays below 4 GiB and cannot
// overlap Cygwin's fixed shared/thread/cygheap arenas (6.5–40 GiB). Without
// it roughly one in a hundred children collides and dies at startup.
const MSYS_CPW_SHIM_RVA = 0x1619b3;
const MSYS_SEC_ACL_RVA = 0x1619b0;
const MSYS_CPW_THUNK_RVA = 0x1f2238;
const MSYS_SEC_ACL_ORIGINAL = "55575653";
const MSYS_CPW_THUNK_ORIGINAL = "ff25968a1600";
// Assembled from: push rsi; push rdi; sub rsp,0x218; ... InitializeProcThread-
// AttributeList/UpdateProcThreadAttribute(MITIGATION_POLICY=0x200000)/
// CreateProcessW/DeleteProcThreadAttributeList ...; ret.
const MSYS_CPW_SHIM_HEX =
	"56574881ec1802000048894c245048895424584c894424604c894c246831c9ba" +
	"010000004531c04c8d4c2478ff1587961f00488d8c2480000000ba0100000045" +
	"31c04c8d4c2478ff156c961f0085c00f842901000048c7842480010000000020" +
	"0048c74424200800000048c74424280000000048c744243000000000488d8c24" +
	"8000000031d241b8070002004c8d8c2480010000ff151f991f0085c00f84dc00" +
	"0000488bb424700200004885f60f84cb000000488dbc248801000031c0b90e00" +
	"0000f348ab488bb42470020000488dbc2488010000b90d000000f348a5c78424" +
	"8801000070000000488d84248000000048898424f0010000488b842450020000" +
	"4889442420488b842458020000480d000008004889442428488b842460020000" +
	"4889442430488b8424680200004889442438488d842488010000488944244048" +
	"8b8424780200004889442448488b4c2450488b5424584c8b4424604c8b4c2468" +
	"ff15bb911f0089442470488d8c2480000000ff15e9911f008b442470eb68488b" +
	"8424500200004889442420488b8424580200004889442428488b842460020000" +
	"4889442430488b8424680200004889442438488b842470020000488944244048" +
	"8b8424780200004889442448488b4c2450488b5424584c8b4424604c8b4c2468" +
	"ff153b911f004881c4180200005f5ec3";

/**
 * Whether this msys-2.0.dll is a build the container patch set recognizes.
 * Used by machine-level checks to tell "the runtime cannot be read" apart from
 * "this build is not one the patch supports"; the probe still fails closed on
 * both, and the real selection test skips on the second.
 */
export function supportsMsysRuntimeBuild(dllPath: string): boolean {
	return patchMsysRuntime(dllPath, false).patched;
}

function patchMsysRuntime(dllPath: string, write = true): { patched: boolean; reason?: string } {
	let buffer: Buffer;
	try {
		buffer = readFileSync(dllPath);
	} catch (error) {
		return { patched: false, reason: `could not read ${dllPath}: ${String(error)}` };
	}
	const offsets: Record<string, number> = {};
	for (const [name, rva] of Object.entries(MSYS_RUNTIME_SITES)) {
		const offset = sectionFileOffset(buffer, rva);
		if (offset === null)
			return { patched: false, reason: `RVA 0x${rva.toString(16)} (${name}) is not mapped in this msys-2.0.dll` };
		offsets[name] = offset;
	}
	for (const [name, expectedHex] of Object.entries(MSYS_RUNTIME_SITE_BYTES)) {
		const offset = offsets[name] as number;
		const expected = Buffer.from(expectedHex, "hex");
		if (!buffer.subarray(offset, offset + expected.length).equals(expected)) {
			return { patched: false, reason: `${name} does not match the supported msys-2.0.dll build` };
		}
	}
	const oldPipePositions: number[] = [];
	for (let from = 0; ; ) {
		const found = buffer.indexOf(MSYS_PIPE_PREFIX, from);
		if (found < 0) break;
		oldPipePositions.push(found);
		from = found + 1;
	}
	if (oldPipePositions.length !== MSYS_PIPE_PREFIX_COUNT) {
		return {
			patched: false,
			reason: `expected ${MSYS_PIPE_PREFIX_COUNT} msys pipe-name prefixes, found ${oldPipePositions.length}`,
		};
	}
	const newStringOffset = offsets.newString as number;
	if (!buffer.subarray(newStringOffset, newStringOffset + 64).equals(Buffer.alloc(64))) {
		return { patched: false, reason: "the reserved rdata slot for the LOCAL pipe format is not empty" };
	}
	const secAclOffset = sectionFileOffset(buffer, MSYS_SEC_ACL_RVA);
	const thunkOffset = sectionFileOffset(buffer, MSYS_CPW_THUNK_RVA);
	if (secAclOffset === null || thunkOffset === null) {
		return { patched: false, reason: "the CreateProcessW hook sites are not mapped in this msys-2.0.dll" };
	}
	if (!buffer.subarray(secAclOffset, secAclOffset + 4).equals(Buffer.from(MSYS_SEC_ACL_ORIGINAL, "hex"))) {
		return { patched: false, reason: "sec_acl does not match the supported msys-2.0.dll build" };
	}
	if (!buffer.subarray(thunkOffset, thunkOffset + 6).equals(Buffer.from(MSYS_CPW_THUNK_ORIGINAL, "hex"))) {
		return {
			patched: false,
			reason: "the CreateProcessW import thunk does not match the supported msys-2.0.dll build",
		};
	}

	// 1. Every Cygwin security descriptor defers to the creator token's default
	// DACL: return a SECURITY_ATTRIBUTES whose lpSecurityDescriptor is NULL and
	// whose bInheritHandle is the caller's fifth argument at [rsp+0x28].
	const secUserOffset = offsets.secUser as number;
	buffer.set(
		Buffer.from("8b442428" + "c70118000000" + "48c7410800000000" + "894110" + "4889c8" + "c3", "hex"),
		secUserOffset,
	);
	// 2. Bypass both inlined RtlGetDaclSecurityDescriptor reads in
	// cygheap_user::init; the code below them used to rewrite the token default
	// DACL, and with a defaulted descriptor there is no DACL to copy.
	const uinfoEpilogue = MSYS_RUNTIME_SITES.uinfoEpilogue;
	for (const callRva of [MSYS_RUNTIME_SITES.uinfoCall1, MSYS_RUNTIME_SITES.uinfoCall2]) {
		const offset = sectionFileOffset(buffer, callRva) as number;
		const rel = uinfoEpilogue - (callRva + 5);
		const jump = Buffer.alloc(5);
		jump[0] = 0xe9;
		jump.writeInt32LE(rel, 1);
		buffer.set(jump, offset);
	}
	// 3. _everyone_sd returns NULL (the default descriptor) instead of building
	// an Everyone-only DACL that AppContainer restricted-SID checks reject.
	buffer.set(Buffer.from("31c0c3", "hex"), offsets.everyoneSd as number);
	// 4. null_sdp carries SE_DACL_PRESENT with no Dacl: tell the kernel there is
	// no DACL at all so the creator token's default DACL is applied.
	buffer[(offsets.nullSdp as number) + 2] = 0;
	buffer[(offsets.nullSdp as number) + 3] = 0;
	// 5. Named pipes created through the Win32 path get the LOCAL namespace.
	for (const position of oldPipePositions) buffer.set(MSYS_PIPE_PREFIX_LOCAL, position);
	// 6. nt_create's pipe names get the same LOCAL prefix; point its swprintf
	// format at a fresh string in the reserved rdata slot.
	const fmtLeaOffset = offsets.fmtLea as number;
	const formatDisp = MSYS_RUNTIME_SITES.newString - (MSYS_RUNTIME_SITES.fmtLea + 7);
	const fmtInstruction = Buffer.alloc(7);
	fmtInstruction[0] = 0x48;
	fmtInstruction[1] = 0x8d;
	fmtInstruction[2] = 0x15;
	fmtInstruction.writeInt32LE(formatDisp, 3);
	buffer.set(fmtInstruction, fmtLeaOffset);
	const formatBytes = Buffer.from(MSYS_NT_PIPE_FORMAT, "utf16le");
	buffer.set(formatBytes, newStringOffset);
	// 7. Hook CreateProcessW through its import thunk so every msys-created
	// child gets low-entropy stack/TEB placement, and use sec_acl's now-unused
	// body as the wrapper's executable home.
	const shim = Buffer.from(MSYS_CPW_SHIM_HEX, "hex");
	buffer.set(Buffer.from("31c0c3", "hex"), secAclOffset);
	buffer.set(shim, secAclOffset + 3);
	const thunkJump = Buffer.alloc(5);
	thunkJump[0] = 0xe9;
	thunkJump.writeInt32LE(MSYS_CPW_SHIM_RVA - (MSYS_CPW_THUNK_RVA + 5), 1);
	buffer.set(thunkJump, thunkOffset);
	if (!write) return { patched: true };
	try {
		writeFileSync(dllPath, buffer);
	} catch (error) {
		return { patched: false, reason: `could not write ${dllPath}: ${String(error)}` };
	}
	return { patched: true };
}

/** Upper-case Cygwin path hash, as `hash_path_name (0, buffer)` computes it. */
export function cygwinPathHash(rootBuffer: string): string {
	const upper = rootBuffer.toUpperCase();
	let hash = 0n;
	const mask = 0xffffffffffffffffn;
	for (let index = 0; index < upper.length; index += 1) {
		const code = BigInt(upper.charCodeAt(index));
		hash = (code + (hash << 6n) + (hash << 16n) - hash) & mask;
	}
	return hash.toString(16).padStart(16, "0");
}

/** The installation key Cygwin derives from the final path of its runtime DLL. */
export function msysInstallationKey(msysDllPath: string): string {
	const resolved = realpathSync.native(msysDllPath).replace(/\//g, "\\");
	const stripped = resolved.startsWith("\\\\?\\") ? resolved.slice(4) : resolved;
	return cygwinPathHash(`\\??\\${stripped}`);
}

/** The two object-namespace directories a Cygwin runtime expects to exist. */
export function msysSharedObjectPaths(msysDllPath: string, sessionId: number): string[] {
	const key = msysInstallationKey(msysDllPath);
	const paths = [`\\BaseNamedObjects\\${MSYS_SHARED_ID}-${key}`];
	if (sessionId > 0) paths.push(`\\Sessions\\BNOLINKS\\${sessionId}\\${MSYS_SHARED_ID}-${key}`);
	return paths;
}

const heldDirectoryHandles: bigint[] = [];
const preparedRuntimeDlls = new Set<string>();

interface MsysFfi {
	ntCreateDirectoryObject: (handle: Pointer, access: number, attributes: Pointer) => number;
	convertSddl: (sddl: Pointer, revision: number, out: Pointer, size: Pointer | null) => number;
	processIdToSessionId: (pid: number, out: Pointer) => number;
	getCurrentProcessId: () => number;
	localFree: (memory: bigint | number) => bigint;
}

let msysFfiCache: MsysFfi | null | undefined;

function msysFfi(): MsysFfi | null {
	if (msysFfiCache !== undefined) return msysFfiCache;
	try {
		const ntdll = dlopen("ntdll.dll", {
			NtCreateDirectoryObject: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
		});
		const advapi = dlopen("advapi32.dll", {
			ConvertStringSecurityDescriptorToSecurityDescriptorW: {
				args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
				returns: FFIType.i32,
			},
		});
		const kernel = dlopen("kernel32.dll", {
			ProcessIdToSessionId: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
			GetCurrentProcessId: { args: [], returns: FFIType.u32 },
			LocalFree: { args: [FFIType.u64], returns: FFIType.u64 },
		});
		msysFfiCache = {
			ntCreateDirectoryObject: ntdll.symbols.NtCreateDirectoryObject as MsysFfi["ntCreateDirectoryObject"],
			convertSddl: advapi.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW as MsysFfi["convertSddl"],
			processIdToSessionId: kernel.symbols.ProcessIdToSessionId as MsysFfi["processIdToSessionId"],
			getCurrentProcessId: kernel.symbols.GetCurrentProcessId as MsysFfi["getCurrentProcessId"],
			localFree: kernel.symbols.LocalFree as MsysFfi["localFree"],
		};
	} catch {
		msysFfiCache = null;
	}
	return msysFfiCache;
}

function wideBuffer(text: string): Buffer {
	const out = Buffer.alloc(text.length * 2 + 2);
	for (let index = 0; index < text.length; index += 1) out.writeUInt16LE(text.charCodeAt(index), index * 2);
	return out;
}

function createObjectDirectory(ffi: MsysFfi, name: string, securityDescriptor: bigint): boolean {
	const nameBuffer = wideBuffer(name);
	const unicode = Buffer.alloc(16);
	// UNICODE_STRING.Length excludes the terminator.
	unicode.writeUInt16LE((name.length + 0) * 2, 0);
	unicode.writeUInt16LE((name.length + 1) * 2, 2);
	unicode.writeBigUInt64LE(BigInt(Number(ptr(nameBuffer))), 8);
	const attributes = Buffer.alloc(48);
	attributes.writeUInt32LE(48, 0);
	attributes.writeBigUInt64LE(BigInt(Number(ptr(unicode))), 16);
	// OBJ_OPENIF | OBJ_CASE_INSENSITIVE
	attributes.writeUInt32LE(0x40 | 0x80, 24);
	attributes.writeBigUInt64LE(securityDescriptor, 32);
	const handle = new BigUint64Array(1);
	// DIRECTORY_ALL_ACCESS | READ_CONTROL — the access this host needs only to
	// keep the directory alive and let the container create children in it.
	const status = ffi.ntCreateDirectoryObject(ptr(handle), 0x2000f, ptr(attributes)) | 0;
	if (status < 0 || handle[0] === 0n) return false;
	// Keep the handle open for the life of this host process: a named object
	// directory disappears when its last handle closes.
	heldDirectoryHandles.push(handle[0]);
	return true;
}

function ensureMsysSharedDirectories(msysDllPath: string, capabilitySid: string): void {
	const cacheKey = msysDllPath.toLowerCase();
	if (preparedRuntimeDlls.has(cacheKey)) return;
	const ffi = msysFfi();
	if (ffi === null) return;
	let sessionId = 0;
	try {
		const session = new Uint32Array(1);
		if (ffi.processIdToSessionId(ffi.getCurrentProcessId(), ptr(session)) !== 0) sessionId = session[0] ?? 0;
	} catch {
		sessionId = 0;
	}
	let sddlSid = capabilitySid;
	if (!/^S-1-15-[0-9-]+$/.test(sddlSid)) sddlSid = "S-1-15-2-1";
	const sddl = `D:(A;;0x0002000f;;;WD)(A;;0x0002000f;;;${sddlSid})`;
	const sddlBuffer = wideBuffer(sddl);
	const sdOut = new BigUint64Array(1);
	if (ffi.convertSddl(ptr(sddlBuffer), 1, ptr(sdOut), null) === 0 || sdOut[0] === 0n) return;
	try {
		let created = false;
		for (const path of msysSharedObjectPaths(msysDllPath, sessionId)) {
			if (createObjectDirectory(ffi, path, sdOut[0] as bigint)) created = true;
		}
		if (created) preparedRuntimeDlls.add(cacheKey);
	} finally {
		ffi.localFree(sdOut[0] as bigint);
	}
}

/** Candidate msys-2.0.dll paths derived from the executable directory of a command line. */
function msysDllsForCommand(commandLine: string): string[] {
	const trimmed = commandLine.trimStart();
	let firstToken = "";
	if (trimmed.startsWith('"')) {
		const end = trimmed.indexOf('"', 1);
		if (end > 1) firstToken = trimmed.slice(1, end);
	} else {
		const match = /^\S+/.exec(trimmed);
		if (match !== null) firstToken = match[0];
	}
	if (firstToken === "" || !/[\\/]/.test(firstToken)) return [];
	const dir = dirname(firstToken);
	// A Git for Windows launcher lives in <root>\bin while the runtime sits in
	// <root>\usr\bin; native mingw64 programs sit one level deeper still.
	return [
		join(dir, "msys-2.0.dll"),
		join(dir, "..", "usr", "bin", "msys-2.0.dll"),
		join(dir, "..", "..", "usr", "bin", "msys-2.0.dll"),
	];
}

/** Candidate msys-2.0.dll paths derived from PATH entries in a confined UTF-16 environment block. */
function msysDllsForEnv(envBlock?: Uint8Array): string[] {
	if (envBlock === undefined || envBlock.byteLength === 0) return [];
	let text = "";
	try {
		text = Buffer.from(envBlock.buffer, envBlock.byteOffset, envBlock.byteLength).toString("utf16le");
	} catch {
		return [];
	}
	const dlls: string[] = [];
	for (const entry of text.split("\0")) {
		const equals = entry.indexOf("=");
		if (equals <= 0 || entry.slice(0, equals).toLowerCase() !== "path") continue;
		let value = entry.slice(equals + 1);
		if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
		for (const rawPart of value.split(";")) {
			const part = rawPart
				.trim()
				.replace(/^"|"$/g, "")
				.replace(/[\\/]+$/, "");
			if (!/^[A-Za-z]:[\\/]/.test(part) && !part.startsWith("\\\\")) continue;
			const dir = part.replace(/\//g, "\\");
			dlls.push(
				join(dir, "msys-2.0.dll"),
				join(dir, "..", "usr", "bin", "msys-2.0.dll"),
				join(dir, "..", "..", "usr", "bin", "msys-2.0.dll"),
			);
		}
	}
	return dlls;
}

/**
 * Create the Cygwin shared object directories needed by any MSYS runtime found
 * beside the spawned program or on its PATH. Returns whether the command's own
 * executable directory belongs to an msys runtime (so the caller may also
 * request low-entropy stack placement for its initial process).
 */
export function prepareMsysForSpawn(
	commandLine: string,
	envBlock: Uint8Array | undefined,
	capabilitySid: string | null,
): boolean {
	let commandIsMsys = false;
	for (const dll of msysDllsForCommand(commandLine)) {
		try {
			if (!existsSync(dll)) continue;
			commandIsMsys = true;
			if (capabilitySid !== null && capabilitySid !== "") ensureMsysSharedDirectories(dll, capabilitySid);
		} catch {
			// A missing or unreadable candidate contributes nothing to this spawn.
		}
	}
	if (capabilitySid === null || capabilitySid === "") return commandIsMsys;
	for (const dll of msysDllsForEnv(envBlock)) {
		try {
			if (existsSync(dll)) ensureMsysSharedDirectories(dll, capabilitySid);
		} catch {
			// A missing or unreadable candidate contributes nothing to this spawn.
		}
	}
	return commandIsMsys;
}
