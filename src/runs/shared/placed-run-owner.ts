import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { PlacementMachineReference } from "../../shared/types.ts";
import type { HerdrRunIdentity, HerdrRunSnapshot } from "./herdr-placed-run.ts";
import type { PlacementCommandOptions, PlacementLaunchRequest, PlacementMachineAccess, PlacementOwnedPane, PlacementPaneHost, PlacementSockets, PlacementStartOptions } from "./placement-host.ts";
import { getAgentDir } from "../../shared/utils.ts";

/** Where placed runs record their panes. */
export function placedRunJournalDir(): string { return path.join(getAgentDir(), "pi-subagents", "herdr-run-journal"); }

export interface PlacedBridgeManifest { socketPath: string; nativeSessionId: string; packageVersion: string; protocol: number }
/** Prints `$1/manifest.json` when it is a regular file, never through a symlink. */
export const PLACED_MANIFEST_READ_SCRIPT = 'p="$1/manifest.json"; test -f "$p" && test ! -L "$p" && cat "$p"';

/** Windows has no sh, so the same two guarantees are made with fs: a regular file, never through a symlink. */
export function readLocalManifestText(runtimeDir: string): string {
	const file = path.join(runtimeDir, "manifest.json");
	try {
		const stat = fs.lstatSync(file);
		if (stat.isSymbolicLink()) throw new Error(`Refusing symlink at '${file}'.`);
		if (!stat.isFile()) throw new Error(`The bridge manifest at '${file}' is not a plain file.`);
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		// A missing manifest is the normal "child not up yet" state; any other read failure keeps its cause.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
}

/** The bridge endpoint belongs to this run: a socket inside its runtime directory, or the pipe named after the run. */
function ownsBridgeEndpoint(socketPath: string, runId: string, runtimeDir: string): boolean {
	const pipe = `\\\\.\\pipe\\pi-subagents-bridge-${runId}`;
	return process.platform === "win32" ? socketPath === pipe : path.posix.dirname(socketPath) === runtimeDir;
}

/** A child's manifest usually lands within 12 s, but a cold Windows start with many extensions needs ~70 s, so Windows waits longer before its pane counts as stuck. */
const PLACED_MANIFEST_DEADLINE_MS = process.platform === "win32" ? 150_000 : 30_000;
export async function discoverPlacedBridgeManifest(access: PlacementMachineAccess, runId: string, runtimeDir: string, missing = "The placed Pi's pi-subagents bridge manifest is not in its runtime directory; the Pi may have exited.", deadlineMs = PLACED_MANIFEST_DEADLINE_MS): Promise<PlacedBridgeManifest> {
	const deadline = Date.now() + deadlineMs;
	for (;;) {
		const result = process.platform === "win32" ? { status: 0 as number | null, stdout: readLocalManifestText(runtimeDir), stderr: "", error: undefined as Error | undefined } : await access.runAsync(access.shellCommand(PLACED_MANIFEST_READ_SCRIPT, [runtimeDir]), { timeout: 5_000, maxBuffer: 64 * 1024 });
		if (result.error) throw new Error(`Remote bridge manifest discovery failed: ${result.error.message}`, { cause: result.error });
		if (result.status === 0 && result.stdout.trim()) {
			let value: unknown; try { value = JSON.parse(result.stdout) as unknown; } catch { throw new Error("Remote bridge manifest is malformed."); }
			const p = value as Record<string, unknown>;
			if (p.runId !== runId || typeof p.socketPath !== "string" || !ownsBridgeEndpoint(p.socketPath, runId, runtimeDir) || typeof p.nativeSessionId !== "string" || typeof p.packageVersion !== "string" || typeof p.protocol !== "number") throw new Error("Remote bridge manifest identity is incomplete or outside its owned runtime directory.");
			return { socketPath: p.socketPath, nativeSessionId: p.nativeSessionId, packageVersion: p.packageVersion, protocol: p.protocol };
		}
		if (Date.now() >= deadline) throw new Error(missing);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

/** A short hash names a runtime directory under /tmp, so /tmp/pi-subagents-herdr-<hash>-XXXXXXXX/bridge.sock (57 bytes) fits the 103-byte macOS socket path limit for any run id. */
export function hashedRuntimeDirName(runId: string): string { return createHash("sha256").update(runId).digest("hex").slice(0, 12); }

/** Broad principals that would expose the manifest identity and the pipe name to other users of the machine. */
const WIDE_ACL_PRINCIPALS = new Set(["everyone", "users", "authenticated users", "interactive", "s-1-1-0", "s-1-5-11", "s-1-5-32-545", "s-1-5-4"]);

/** A runtime directory under %TEMP% is private only if no broad principal can read it; Windows ignores the POSIX 0700/0600 modes. */
export function assertWindowsPrivateDir(dir: string, readAcl: (dir: string) => string = readWindowsAcl): void {
	if (process.platform !== "win32") return;
	const wide = readAcl(dir).split(/\r?\n/u)
		// A deny entry restricts access instead of exposing the directory.
		.filter((line) => !/\(DENY\)/iu.test(line))
		.map((line) => { const index = line.indexOf(":("); return index < 0 ? "" : line.slice(0, index).trim(); })
		.map((name) => (name.includes("\\") ? name.slice(name.lastIndexOf("\\") + 1) : name).toLowerCase())
		.filter((name) => WIDE_ACL_PRINCIPALS.has(name));
	if (wide.length) throw new Error(`Refusing a runtime directory whose ACL grants access to ${wide.join(", ")}: '${dir}'.`);
}

/** icacls prints one principal per line, and falls back to a SID when an account cannot be resolved. */
function readWindowsAcl(dir: string): string {
	const result = spawnSync("icacls", [dir], { encoding: "utf8", timeout: 15_000 });
	if (result.error) throw new Error(`Could not read the ACL of '${dir}': ${result.error.message}`, { cause: result.error });
	if (result.status !== 0) throw new Error(`Could not read the ACL of '${dir}': ${(result.stderr ?? "").trim()}`);
	return result.stdout;
}

export async function createPlacedRuntimeDir(access: PlacementMachineAccess, runId: string): Promise<string> {
	// No sh on Windows: mkdtemp makes the same run-private directory, and os.tmpdir() is the documented equivalent of ${TMPDIR:-/tmp}.
	if (process.platform === "win32") { const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-subagents-herdr-${runId}-`)); try { assertWindowsPrivateDir(dir); } catch (error) { fs.rmSync(dir, { recursive: true, force: true }); throw error; } return dir; }
	const result = await access.runAsync(access.shellCommand("umask 077; mktemp -d \"${TMPDIR:-/tmp}/pi-subagents-herdr-$1-XXXXXXXX\"", [runId]), { timeout: 10_000, maxBuffer: 4096 }); if (result.error) throw new Error(`Could not provision a run-private remote bridge runtime directory: ${result.error.message}`, { cause: result.error }); const value = result.stdout.trim(); if (result.status !== 0 || !path.posix.isAbsolute(value) || value.includes("\n")) throw new Error("Could not provision a run-private remote bridge runtime directory."); return value;
}
// Already-gone counts as removed: the placed child deletes its own runtime directory on session
// shutdown (herdr-pi-bridge), so the parent's cleanup races it and must tolerate losing.
export function removePlacedRuntimeDir(access: PlacementMachineAccess, runtimeDir: string): void {
	// Same two guards the sh script makes: only an owned name, only a plain directory, and a gone one is already removed.
	if (process.platform === "win32") {
		if (!path.basename(runtimeDir).startsWith("pi-subagents-herdr-")) throw new Error("Refusing to remove a runtime directory that is not run-private.");
		if (path.dirname(path.resolve(runtimeDir)) !== path.resolve(os.tmpdir())) throw new Error("Refusing to remove a runtime directory outside the temp directory.");
		try { const stat = fs.lstatSync(runtimeDir); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Refusing to remove a runtime directory that is not a plain directory."); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
		fs.rmSync(runtimeDir, { recursive: true, force: true });
		return;
	}
	const result = access.run(access.shellCommand("p=$1; case \"${p##*/}\" in pi-subagents-herdr-*) if test -d \"$p\" && test ! -L \"$p\"; then rm -rf -- \"$p\"; fi; test ! -e \"$p\" && test ! -L \"$p\";; *) exit 64;; esac", [runtimeDir]), { timeout: 10_000, maxBuffer: 4096 }); if (result.status !== 0 || result.stdout) throw new Error(`Could not remove the exact owned remote runtime directory: ${String(result.stderr).slice(0, 512)}`);
}

/** The single private owner for allocation shared by every pane-native backend projection. */
export class PlacedRunOwner<C extends PlacementSockets, M extends PlacementMachineReference = PlacementMachineReference> {
	readonly machine: M; readonly runId: string; readonly runtimeDir: string; connection: C; readonly host: PlacementPaneHost<C>; readonly access: PlacementMachineAccess;
	owned?: PlacementOwnedPane; terminalId?: string; agentName?: string; startedArgv?: string[]; identity?: HerdrRunIdentity; #unsubscribe = () => {}; #snapshot: HerdrRunSnapshot = { connection: "connected", state: "ready", revision: 0 }; #cleanupPromise?: Promise<void>;
	protected constructor(machine: M, runId: string, runtimeDir: string, connection: C, host: PlacementPaneHost<C>, access: PlacementMachineAccess) { this.machine = machine; this.runId = runId; this.runtimeDir = runtimeDir; this.connection = connection; this.host = host; this.access = access; }
	observeEvent(event: unknown): void { const data = this.host.paneEvent(event, this.#snapshot.state); if (data && (!this.terminalId || data.terminalId === this.terminalId || data.paneId === this.owned?.paneId)) this.#snapshot = { ...this.#snapshot, revision: this.#snapshot.revision + 1, state: data.state }; }
	markConnectionUnknown(observed: C): boolean { if (this.connection !== observed) return false; this.#snapshot = { ...this.#snapshot, connection: "unknown", state: "unknown", revision: this.#snapshot.revision + 1 }; return true; }
	async subscribe(listener: (event: unknown) => void, disconnected: (error: Error) => void): Promise<void> { const observed = this.connection, paneId = this.owned?.paneId; let adopted = false, candidateLost: Error | undefined; if (!paneId) throw new Error("Herdr status subscription requires a provisioned pane."); const unsubscribe = await this.host.subscribe(observed, paneId, (event) => { this.observeEvent(event); listener(event); }, (error) => { if (!adopted) { candidateLost ??= error; return; } if (!this.markConnectionUnknown(observed)) return; disconnected(error); }); if (candidateLost) { unsubscribe(); throw candidateLost; } this.#unsubscribe = unsubscribe; adopted = true; }
	/** Create the owned pane and start the agent in one host step; onPane runs once the pane exists and before the agent starts. */
	async launch(request: PlacementLaunchRequest, onPane: (owned: PlacementOwnedPane) => Promise<void>, options: PlacementStartOptions = {}): Promise<{ owned: PlacementOwnedPane; terminalId: string; argv: string[] }> {
		const argv = [request.kind, ...request.args]; this.agentName = request.name; this.startedArgv = argv;
		const { owned, terminalId } = await this.host.launch(this.connection, this.machine, this.runId, this.runtimeDir, request, async (pane) => { this.owned = pane; await onPane(pane); }, options); this.terminalId = terminalId; return { owned, terminalId, argv };
	}
	/** Records the pane, the machine and the subagent run it belongs to, so a finished run's pane can be found and closed later (placed-run-panes.ts). */
	journal(identity: HerdrRunIdentity, sourceRunId?: string, sessionFile?: string): void { this.identity = identity; this.#snapshot = { ...this.#snapshot, identity }; const journalDir = placedRunJournalDir(); fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(journalDir, `${this.runId}.json`), JSON.stringify({ version: 1, identity, machine: this.machine, ...(sourceRunId ? { sourceRunId } : {}), ...(sessionFile ? { sessionFile } : {}), state: "ready", updatedAt: Date.now() }), { mode: 0o600, flag: "wx" }); }
	get snapshot(): HerdrRunSnapshot { return this.#snapshot; }
	runRemote(command: string, options: PlacementCommandOptions = {}) { return this.access.run(command, options); }
	async replaceConnection(input: { connection: C; unsubscribe: () => void; paneId: string; state: HerdrRunSnapshot["state"] }): Promise<void> { const oldConnection = this.connection, oldUnsubscribe = this.#unsubscribe; this.connection = input.connection; this.#unsubscribe = input.unsubscribe; if (this.identity) this.identity = { ...this.identity, paneId: input.paneId }; this.#snapshot = { connection: "connected", state: input.state, identity: this.identity, revision: this.#snapshot.revision + 1 }; oldUnsubscribe(); await oldConnection.close(); }
	cleanup(closeStartedPane = true): Promise<void> { return this.#cleanupPromise ??= this.#performCleanup(closeStartedPane); }
	async #performCleanup(closeStartedPane: boolean): Promise<void> { let failure: unknown; try { if (closeStartedPane && this.owned) await this.host.closeOwnedPane(this.connection, this.owned, { runId: this.runId, terminalId: this.terminalId, agentName: this.agentName }); } catch (error) { failure = error; } try { this.#unsubscribe(); await this.connection.close(); removePlacedRuntimeDir(this.access, this.runtimeDir); } catch (error) { failure ??= error; } this.#snapshot = { ...this.#snapshot, connection: "closed", revision: this.#snapshot.revision + 1 }; if (failure) throw failure; }
}
