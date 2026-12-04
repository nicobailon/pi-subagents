import * as path from "node:path";
import type { HerdrCoreMachineReference, HerdrCoreRemoteMachineReference, PlacementMachineReference } from "../../shared/types.ts";
import { HERDR_REMOTE_PATH, shellQuoteRemote, SocketRpcClient, sshMachineAccess, type HerdrRpcClient } from "./herdr-connection.ts";
import type { HerdrRunIdentity } from "./herdr-placed-run.ts";
import { localMachineAccess } from "./local-machine-access.ts";
import { getPiSpawnCommand } from "./pi-spawn.ts";
import { createPlacedRuntimeDir, hashedRuntimeDirName, PlacedRunOwner, removePlacedRuntimeDir } from "./placed-run-owner.ts";
import type { PlacementEvidenceProof, PlacementMachineAccess, PlacementOwnedPane, PlacementOwnedRun, PlacementPaneHost, PlacementPromptOptions, PlacementReconnectCheck, PlacementRunState, PlacementSockets } from "./placement-host.ts";

interface HcTerminal {
	address?: string;
	parent?: string | null;
	state?: string;
	status?: { state?: string } | null;
	labels?: Record<string, string>;
}

export interface HerdrCoreConnection extends PlacementSockets {
	client: HerdrRpcClient;
	parentTerminal: string;
	close(): Promise<void>;
}

interface HerdrCoreCandidate {
	terminals: HcTerminal[];
}

function asCoreMachine(machine: PlacementMachineReference): HerdrCoreMachineReference {
	if (machine.provider !== "herdr-core") throw new Error("The Herdr Core host only places runs in Herdr Core terminals.");
	return machine;
}

function isRemoteCore(machine: HerdrCoreMachineReference): machine is HerdrCoreRemoteMachineReference { return "target" in machine; }

function coreRunState(terminal: HcTerminal): PlacementRunState {
	if (terminal.state === "finished") return "settled";
	const status = terminal.status?.state;
	return status === "working" ? "working" : status === "blocked" ? "blocked" : status === "idle" || status === "done" ? "settled" : "unknown";
}

function ownedBy(terminal: HcTerminal, parent: string, runId: string, agentName: string): boolean {
	return terminal.parent === parent && terminal.labels?.["pi-subagents.run"] === runId && terminal.labels?.["pi-subagents.agent"] === agentName;
}

export function reconcileHerdrCoreRun(identity: HerdrRunIdentity, candidate: HerdrCoreCandidate, proveEvidence: () => PlacementEvidenceProof): PlacementReconnectCheck {
	const matches = candidate.terminals.filter((terminal) => terminal.address === identity.terminalId);
	if (matches.length !== 1) return { ok: false, reason: matches.length ? "Terminal identity is ambiguous." : "Owned terminal is missing." };
	const terminal = matches[0]!;
	if (!ownedBy(terminal, identity.target, identity.runId, identity.agentName)) return { ok: false, reason: "Herdr Core terminal ownership changed." };
	const proof = proveEvidence();
	if (!proof.ok) return proof;
	return { ok: true, state: coreRunState(terminal), paneId: identity.terminalId, cursor: proof.cursor };
}

/** RPC always goes to this Pi's own core, which routes `on` to the remote one; a remote child's bridge socket is reached over SSH. */
function connectHerdrCore(machine: HerdrCoreMachineReference, access: PlacementMachineAccess = coreAccess(machine)): HerdrCoreConnection {
	const sockets = access.openSockets();
	return { client: new SocketRpcClient(machine.socket), parentTerminal: machine.parentTerminal, ...sockets };
}

/** Runtime directories go under /tmp on either side: a macOS TMPDIR makes the bridge socket path too long. */
function coreAccess(machine: HerdrCoreMachineReference, ssh?: PlacementMachineAccess): PlacementMachineAccess {
	if (!isRemoteCore(machine)) return localMachineAccess({ env: { ...process.env, TMPDIR: "/tmp" } });
	const access = ssh ?? sshMachineAccess(machine);
	return { ...access, shellCommand: (script, args) => access.shellCommand(`TMPDIR=/tmp; export TMPDIR; ${script}`, args) };
}

/**
 * One SSH probe on the remote machine: its hostname, the Pi executable, and then the physical cwd (`$PWD` after `cd -P`, as
 * the remote Pi reports it). An explicit `piBinary` is used as given. Otherwise the login shell (bash, zsh, fish, ...) runs
 * only `command -v pi`, from the SSH user's home with stdin from /dev/null, so the project directory never shapes PATH and
 * the login shell never parses POSIX syntax. This POSIX sh keeps its exit status and its raw output, line ending included,
 * which must be exactly one line holding an absolute executable path; any profile output beside it fails the lookup. The
 * three fields print NUL-terminated, a byte no shell value can hold, so paths keep every byte.
 * Exit 3: no such directory; exit 4: no executable Pi; exit 5: no hostname; exit 6: the login shell printed more than the path.
 */
const REMOTE_CORE_PROBE_SCRIPT = `case "$1" in "~") d=$HOME;; "~/"*) d=$HOME/\${1#"~/"};; *) d=$1;; esac; h=$(hostname 2>/dev/null || uname -n) || exit 5; [ -n "$h" ] || exit 5; nl=$(printf '\\n_'); nl=\${nl%_}; if [ -n "$2" ]; then p=$2; else o=$(cd "$HOME" 2>/dev/null || exit 1; "\${SHELL:-/bin/sh}" -l -c 'command -v pi' </dev/null 2>/dev/null; printf '.%s' "$?"); s=\${o##*.}; o=\${o%.*}; [ "$s" = 0 ] || exit 4; case "$o" in *"$nl") p=\${o%"$nl"};; *) exit 6;; esac; case "$p" in *"$nl"*) exit 6;; esac; fi; case "$p" in /*) ;; *) exit 4;; esac; [ -f "$p" ] && [ -x "$p" ] || exit 4; cd -P -- "$d" 2>/dev/null || exit 3; printf '%s\\0%s\\0%s\\0' "$PWD" "$h" "$p"`;

/**
 * An ssh command that every login shell (sh, bash, zsh, fish) parses the same way. ssh hands its command to the account's
 * login shell, and shells disagree about backslashes in quotes, so user paths never appear in it: the script and its
 * arguments travel base64-encoded (plain characters only) and POSIX `sh` decodes and runs them.
 */
export function encodedShCommand(script: string, args: string[]): string {
	const payload = `set -- ${args.map(shellQuoteRemote).join(" ")}; PATH="${HERDR_REMOTE_PATH}"; export PATH; ${script}`;
	return `sh -c 'eval "$(printf %s ${Buffer.from(payload, "utf8").toString("base64")} | base64 -d)"'`;
}

/** The same host: equal names, or a short name equal to the first label of the other's fully qualified name. Two different FQDNs never match. */
export function sameHerdrCoreHost(reported: string, probed: string): boolean {
	const a = reported.trim().toLowerCase(), b = probed.trim().toLowerCase();
	if (!a || !b) return false;
	if (a === b) return true;
	if (!a.includes(".")) return b.split(".")[0] === a;
	if (!b.includes(".")) return a.split(".")[0] === b;
	return false;
}

/** The remote reference as launched: physical cwd and an absolute Pi executable, on the host hc reported for that machine. */
export async function prepareHerdrCoreRemoteMachine(access: PlacementMachineAccess, machine: HerdrCoreRemoteMachineReference): Promise<HerdrCoreRemoteMachineReference> {
	if (!machine.host) throw new Error(`Herdr Core reports no host for machine '${machine.on}', so pi-subagents cannot check that ssh ${machine.target} reaches it.`);
	const result = await access.runAsync(encodedShCommand(REMOTE_CORE_PROBE_SCRIPT, [machine.cwd, machine.piBinary ?? ""]), { timeout: 15_000, maxBuffer: 64 * 1024 });
	if (result.error) throw new Error(`Could not reach Herdr Core machine '${machine.on}' over ssh ${machine.target}: ${result.error.message}`, { cause: result.error });
	if (result.status === 3) throw new Error(`Nothing at ${machine.cwd} on ${machine.on}. Clone the repo there first; pi-subagents never clones, pulls, or checks out on a machine.`);
	if (result.status === 6) throw new Error(`The login shell on ${machine.on} printed other output along with the path from 'command -v pi'. Make its login startup quiet or set subagents.machines.${machine.on}.piBinary in your user settings.`);
	if (result.status === 4) throw new Error(machine.piBinary ? `subagents.machines.${machine.on}.piBinary (${machine.piBinary}) is not an executable file on ${machine.on}.` : `Pi was not found on ${machine.on}: its login shell has no pi on PATH. Install Pi there or set subagents.machines.${machine.on}.piBinary in your user settings.`);
	if (result.status !== 0) throw new Error(`The ssh probe of Herdr Core machine '${machine.on}' (ssh ${machine.target}) exited with code ${result.status}: ${result.stderr.trim().slice(0, 512)}`);
	const fields = result.stdout.split("\0");
	const [cwd, host, pi] = fields;
	// runBoundedCommand decodes as UTF-8; a replacement character means bytes that cannot be passed on unchanged.
	if (fields.length !== 4 || fields[3] !== "" || result.stdout.includes("\uFFFD") || !cwd || !path.posix.isAbsolute(cwd) || !pi || !path.posix.isAbsolute(pi) || !host?.trim()) throw new Error(`The ssh probe of Herdr Core machine '${machine.on}' returned a malformed record.`);
	if (!sameHerdrCoreHost(machine.host, host)) throw new Error(`ssh ${machine.target} reached host ${host.trim()}, but Herdr Core reports machine '${machine.on}' as ${machine.host}. Make the hc machine's ssh target reach that host.`);
	return { ...machine, cwd, piBinary: pi };
}

const EVENT_STATES = new Map<unknown, PlacementRunState>([["finished", "settled"], ["lost", "unknown"], ["removed", "unknown"], ["restarted", "ready"], ["created", "ready"]]);

function eventTerminal(event: unknown): { terminalId: unknown; paneId: unknown; state: PlacementRunState } | undefined {
	const { method, params: value } = (event ?? {}) as { method?: unknown; params?: { type?: unknown; terminal?: unknown; data?: { status?: HcTerminal["status"] } | null } | null };
	if (method !== "event" || !value || typeof value !== "object") return undefined;
	const state = value.type === "status" ? coreRunState({ state: "live", status: value.data?.status }) : EVENT_STATES.get(value.type);
	return state ? { terminalId: value.terminal, paneId: value.terminal, state } : undefined;
}

async function closeOwnedCoreTerminal(connection: HerdrCoreConnection, owned: PlacementOwnedPane, run: PlacementOwnedRun): Promise<string | undefined> {
	const terminal = owned.paneId;
	if (!run.agentName || (run.terminalId !== undefined && run.terminalId !== terminal)) throw new Error("Refusing Herdr Core cleanup because terminal ownership is incomplete.");
	const current = await connection.client.call<HcTerminal>("terminal.get", { terminal });
	if (current.address !== terminal || !ownedBy(current, connection.parentTerminal, run.runId, run.agentName)) throw new Error("Refusing Herdr Core cleanup because terminal ownership changed.");
	if (current.state === "live") { await connection.client.call("terminal.kill", { terminal }); return "killed"; }
	return current.state;
}

/**
 * A terminal.run whose result was refused may still have started a child the owner never recorded. It is closed only
 * when a fresh terminal.get proves this run owns it (parent and both labels); otherwise it is named and left alone.
 */
async function closeRejectedCoreTerminal(connection: HerdrCoreConnection, terminal: HcTerminal, runId: string, agentName: string, reason: string): Promise<Error> {
	const address = terminal.address;
	if (typeof address !== "string" || !address) return new Error(reason);
	try {
		const outcome = await closeOwnedCoreTerminal(connection, { workspaceId: address, tabId: address, paneId: address }, { runId, terminalId: address, agentName });
		return new Error(`${reason} ${outcome === "killed" ? `Its terminal ${address} was killed.` : outcome === "finished" ? `Its terminal ${address} had already finished.` : `Its terminal ${address} is in state ${outcome ?? "unknown"} and was not killed.`}`);
	} catch (error) {
		return new Error(`${reason} Terminal ${address} was not closed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
}

export const herdrCoreHost = {
	connect(machine) { return Promise.resolve(connectHerdrCore(asCoreMachine(machine))); },
	sessionOf() { return null; },
	async launch(connection, machine, runId, _runtimeDir, request, onTerminal) {
		const core = asCoreMachine(machine);
		if (request.kind !== "pi") throw new Error("Herdr Core placement supports native Pi children only.");
		const remote = isRemoteCore(core);
		if (remote && !core.piBinary) throw new Error(`Herdr Core machine '${core.on}' has no resolved Pi executable.`);
		// The local node binary cannot run on another machine, so a remote child starts the remote Pi directly.
		const pi = remote ? { command: core.piBinary!, args: request.args } : getPiSpawnCommand(request.args);
		// A remote core cannot resolve a local terminal as `parent`; `caller` alone parents the child to this Pi's terminal.
		const terminal = await connection.client.call<HcTerminal>("terminal.run", {
			argv: [pi.command, ...pi.args],
			cwd: core.cwd,
			env: request.environment ?? {},
			name: request.name,
			...(remote ? { on: core.on } : { parent: core.parentTerminal }),
			caller: core.parentTerminal,
			no_notify: true,
			labels: { "pi-subagents.run": runId, "pi-subagents.agent": request.name },
		});
		const invalid = typeof terminal.address !== "string" || terminal.parent !== core.parentTerminal || terminal.state !== "live" ? "Herdr Core returned an invalid child terminal identity." : remote && !terminal.address.startsWith(`${core.on}/`) ? `Herdr Core started the child at ${terminal.address}, not on machine '${core.on}'.` : undefined;
		if (invalid) throw await closeRejectedCoreTerminal(connection, terminal, runId, request.name, invalid);
		const address = terminal.address!;
		const owned = { workspaceId: address, tabId: address, paneId: address };
		await onTerminal(owned);
		return { owned, terminalId: address };
	},
	async prompt(connection, identity, text, options: PlacementPromptOptions = {}) {
		if (options.stopped?.()) throw new Error("Herdr Core prompt was not sent because the run was stopped.");
		await connection.client.call("terminal.send", { terminal: identity.terminalId, text, force: true }, options.timeoutMs ?? 20_000);
	},
	subscribe(connection, terminalId, listener, onDisconnect) {
		if (!connection.client.subscribeParams) throw new Error("Herdr Core event subscriptions are unavailable.");
		return connection.client.subscribeParams({ terminal: terminalId }, listener, onDisconnect, (result) => Boolean(result && typeof result === "object" && Array.isArray((result as { terminals?: unknown }).terminals)));
	},
	paneEvent: eventTerminal,
	async panes(connection, identity) { return { terminals: [await connection.client.call<HcTerminal>("terminal.get", { terminal: identity.terminalId })] }; },
	reconcile: reconcileHerdrCoreRun,
	async closeOwnedPane(connection, owned, run) { await closeOwnedCoreTerminal(connection, owned, run); },
} satisfies PlacementPaneHost<HerdrCoreConnection, HerdrCoreCandidate>;

export class HerdrCorePlacedRunOwner extends PlacedRunOwner<HerdrCoreConnection, HerdrCoreMachineReference> {
	private constructor(machine: HerdrCoreMachineReference, runId: string, runtimeDir: string, connection: HerdrCoreConnection, access: PlacementMachineAccess) {
		super(machine, runId, runtimeDir, connection, herdrCoreHost, access);
	}
	override cleanup(): Promise<void> { return super.cleanup(true); }
	/** A remote owner's machine carries the probed physical cwd and Pi executable; `sshAccess` is a test seam. */
	static async create(machine: HerdrCoreMachineReference, runId: string, options: { sshAccess?: PlacementMachineAccess } = {}): Promise<HerdrCorePlacedRunOwner> {
		if (!isRemoteCore(machine)) {
			const access = coreAccess(machine);
			const runtimeDir = await createPlacedRuntimeDir(access, hashedRuntimeDirName(runId));
			return new HerdrCorePlacedRunOwner(machine, runId, runtimeDir, connectHerdrCore(machine, access), access);
		}
		const access = coreAccess(machine, options.sshAccess);
		const placed = await prepareHerdrCoreRemoteMachine(access, machine);
		const runtimeDir = await createPlacedRuntimeDir(access, hashedRuntimeDirName(runId));
		try { return new HerdrCorePlacedRunOwner(placed, runId, runtimeDir, connectHerdrCore(placed, access), access); }
		catch (error) { try { removePlacedRuntimeDir(access, runtimeDir); } catch (cleanupError) { throw new AggregateError([error, cleanupError], "Herdr Core owner creation failed and runtime cleanup also failed.", { cause: error }); } throw error; }
	}
}
