import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { inheritedSessionIds } from "../../shared/session-succession.ts";
import type { HerdrCoreLocalMachineReference, HerdrLocalMachineReference, PlacementMachineReference, RexLocalMachineReference } from "../../shared/types.ts";

/** `machine: "local"` is reserved: this machine, in the Herdr, Herdr Core, or Rex session this Pi runs in. It never consults the Herdr catalog. */
export const REX_LOCAL_MACHINE = "local";
/** Rex CLI exit codes: 3 means the target is gone, 4 means the server is unreachable (state unknown, never "gone"). */
export const REX_EXIT_GONE = 3, REX_EXIT_UNREACHABLE = 4;

export interface InheritedRexFork { parentFile: string; parentId: string; childId: string }

export function readRexForkHeader(file: string): { id: string; parentSession?: string; timestamp?: string } {
	if (!path.isAbsolute(file) || !fs.lstatSync(file).isFile()) throw new Error("Expected a regular Rex fork session file.");
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected a separate regular Rex fork session file.");
		const buffer = Buffer.alloc(64 * 1024);
		const line = buffer.toString("utf8", 0, fs.readSync(fd, buffer)).split("\n", 1)[0] ?? "";
		const header = JSON.parse(line);
		if (header?.type !== "session" || typeof header.id !== "string" || !header.id) throw new Error("Invalid Rex fork session header.");
		return header;
	} finally { fs.closeSync(fd); }
}

/** Only the supervising Pi knows which sessions the operator brought along. Never open a path on the branch's word alone. */
export function inheritedRexFork(supervisor: string, file: string): InheritedRexFork | undefined {
	const inherited = inheritedSessionIds(supervisor);
	if (!inherited.length) return undefined;
	const branch = readRexForkHeader(file);
	const parentFile = branch.parentSession;
	if (parentFile === supervisor) return undefined;
	if (!parentFile || !inherited.includes(parentFile)) throw new Error("Rex fork source is not owned by this session.");
	return { parentFile, parentId: readRexForkHeader(parentFile).id, childId: branch.id };
}

/** A Rex pane in the parent's own Rex session; the other Rex reference is an SSH machine. */
export function isRexLocalMachine(machine: PlacementMachineReference | undefined): machine is RexLocalMachineReference { return machine?.provider === "rex" && !("target" in machine); }
/** A placed child without an SSH `target` (Rex, Herdr or Herdr Core `local`) edits this machine's disk; every other placed child edits the remote one. */
export function editsLocalDisk(machine: PlacementMachineReference | undefined): machine is RexLocalMachineReference | HerdrLocalMachineReference | HerdrCoreLocalMachineReference { return machine !== undefined && !("target" in machine); }
/** The Rex server bundle's CLI, relative to the home directory. */
export const REX_BUNDLE_BIN = "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex";
export const REX_CALL_TIMEOUT_MS = 15_000, REX_MAX_OUTPUT = 1024 * 1024;

/** Global rex flags: never start a server, and use the recorded one when there is one. */
export function rexGlobalArgs(server: string | undefined): string[] { return server ? ["--autostart=false", "-S", server] : ["--autostart=false"]; }

function executable(file: string): boolean { try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; } }

/** `$REX_BIN_DIR/rex`, then `rex` on PATH, then the Rex server bundle. */
export function resolveRexBinary(env: NodeJS.ProcessEnv = process.env): string {
	const fromDir = env.REX_BIN_DIR ? [path.join(env.REX_BIN_DIR, "rex")] : [];
	const fromPath = (env.PATH ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, "rex"));
	const found = [...fromDir, ...fromPath, path.join(os.homedir(), REX_BUNDLE_BIN)].find(executable);
	if (!found) throw new Error("The Rex CLI was not found: set REX_BIN_DIR, put rex on PATH, or install Rex.");
	return found;
}

/** Every Rex selector comes from the recorded machine reference, never from the calling process's own Rex pane variables. */
export function rexCommandEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const { REX_SESSION: _session, REX_BLOCK: _block, REX_SERVER: _server, ...env } = source;
	return env;
}

function sessionConfirmed(stdout: string, session: string): boolean {
	try { const parsed: { session_id?: string } | null = JSON.parse(stdout); return parsed?.session_id === session; } catch { return false; }
}

/**
 * Newer Rex builds export only REX_BLOCK and REX_SERVER to a pane, not REX_SESSION (a block can move between sessions).
 * Ask the server which session the parent's block is in now.
 */
function parentBlock(env: NodeJS.ProcessEnv, server: string | undefined): { session: string; windowId?: string } | undefined {
	const block = env.REX_BLOCK?.trim();
	if (!block) return undefined;
	// A missing Rex CLI keeps its own error (with install guidance) rather than reading as "not inside Rex".
	const rex = resolveRexBinary(env);
	const result = spawnSync(rex, [...rexGlobalArgs(server), "block", "inspect", block, "--json"], { encoding: "utf8", env: rexCommandEnv(env), timeout: REX_CALL_TIMEOUT_MS, maxBuffer: REX_MAX_OUTPUT, windowsHide: true });
	if (result.error) throw new Error(`Could not ask Rex about this Pi's block: ${result.error.message}`, { cause: result.error });
	// Only a block the server does not know means this Pi is not inside Rex; an unreachable server is not that.
	if (result.status === REX_EXIT_GONE) return undefined;
	if (result.status === REX_EXIT_UNREACHABLE) throw new Error("Machine 'local' needs the Rex server, but it is unreachable.");
	if (result.status !== 0) throw new Error(`rex block inspect exited with code ${result.status}: ${(result.stderr || result.stdout).trim().slice(0, 512)}`);
	let parsed: { session_id?: unknown; block?: { window_id?: unknown } } | null;
	try { parsed = JSON.parse(result.stdout); } catch (error) { throw new Error(`The Rex server returned malformed data for block ${block}.`, { cause: error }); }
	if (typeof parsed?.session_id !== "string" || !parsed.session_id) return undefined;
	return { session: parsed.session_id, windowId: typeof parsed.block?.window_id === "string" ? parsed.block.window_id : undefined };
}

/**
 * Resolves `machine: "local"` in the parent: records its Rex session (confirmed by the server) and server address, and the real
 * launch directory. `stepCwd` is absolute, `~`, or relative to the parent's launch directory `cwd`.
 */
export function resolveRexLocalPlacement(input: { cwd: string; stepCwd?: string; env?: NodeJS.ProcessEnv; placement?: "window" | "floating"; retainCompleted?: number }): RexLocalMachineReference {
	if (process.platform === "win32") throw new Error("Machine 'local' runs the child in a Rex pane, which is not supported on Windows.");
	const env = input.env ?? process.env, server = env.REX_SERVER?.trim();
	const floating = input.placement === "floating";
	const parent = floating ? parentBlock(env, server) : undefined;
	if (floating && !parent?.windowId) throw new Error("Floating Rex placement requires a REX_BLOCK in a window known to the server.");
	const session = parent?.session || env.REX_SESSION?.trim() || parentBlock(env, server)?.session;
	if (!session) throw new Error("Machine 'local' opens the child in a new tab of this Rex session, but this Pi is not running inside Rex (neither REX_SESSION nor a REX_BLOCK the Rex server knows is set).");
	const result = spawnSync(resolveRexBinary(env), [...rexGlobalArgs(server), "session", "inspect", session, "--json"], { encoding: "utf8", env: rexCommandEnv(env), timeout: REX_CALL_TIMEOUT_MS, maxBuffer: REX_MAX_OUTPUT, windowsHide: true });
	if (result.error) throw new Error(`Could not ask Rex about this session: ${result.error.message}`, { cause: result.error });
	if (result.status === REX_EXIT_GONE) throw new Error(`Machine 'local' needs this Pi's Rex session, but the Rex server does not know session ${session}.`);
	if (result.status === REX_EXIT_UNREACHABLE) throw new Error("Machine 'local' needs the Rex server, but it is unreachable.");
	if (result.status !== 0) throw new Error(`rex session inspect exited with code ${result.status}: ${(result.stderr || result.stdout).trim().slice(0, 512)}`);
	if (!sessionConfirmed(result.stdout, session)) throw new Error(`The Rex server did not confirm session ${session}.`);
	return { provider: "rex", id: REX_LOCAL_MACHINE, session, cwd: resolveLocalLaunchCwd(input.cwd, input.stepCwd), ...(server ? { server } : {}), ...(parent ? { parentWindowId: parent.windowId, ...(input.retainCompleted !== undefined ? { retainCompleted: input.retainCompleted } : {}) } : {}) };
}

/** The real launch directory of a `local` child: `stepCwd` is absolute, `~`, or relative to the parent's launch directory `cwd`. */
export function resolveLocalLaunchCwd(parentCwd: string, stepCwd: string | undefined): string {
	const step = stepCwd?.trim();
	const home = step === "~" || step?.startsWith("~/") ? path.join(os.homedir(), step.slice(1)) : undefined;
	const requested = home ?? (step ? path.resolve(parentCwd, step) : parentCwd);
	let cwd: string;
	try { cwd = fs.realpathSync(requested); } catch (error) { throw new Error(`Machine 'local' cwd does not exist: ${requested}.`, { cause: error }); }
	if (!fs.statSync(cwd).isDirectory()) throw new Error(`Machine 'local' cwd is not a directory: ${requested}.`);
	return cwd;
}
