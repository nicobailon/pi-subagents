import * as path from "node:path";
import type { HerdrCoreMachineReference, HerdrCoreRemoteMachineReference, PlacementMachineReference } from "../../shared/types.ts";
import { SocketRpcClient, sshMachineAccess, type HerdrRpcClient } from "./herdr-connection.ts";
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
 * One SSH probe on the remote machine: the physical cwd (as the remote Pi reports it), its hostname, and the Pi executable
 * (the configured one, else the login shell's `pi`). Exit 3: no such directory; exit 4: no executable Pi.
 */
const REMOTE_CORE_PROBE_SCRIPT = `case "$1" in "~") d=$HOME;; "~/"*) d=$HOME/\${1#"~/"};; *) d=$1;; esac; cd -P -- "$d" 2>/dev/null || exit 3; printf 'cwd=%s\\n' "$(pwd -P)"; printf 'host=%s\\n' "$(hostname 2>/dev/null || uname -n)"; if [ -n "$2" ]; then p=$2; else p=$(exec "\${SHELL:-/bin/sh}" -lc 'command -v pi' 2>/dev/null | tail -n 1); fi; if [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ]; then printf 'pi=%s\\n' "$p"; else exit 4; fi`;

function sameHost(reported: string, probed: string): boolean {
	const label = (value: string) => value.trim().toLowerCase().split(".")[0];
	return label(reported) === label(probed);
}

/** The remote reference as launched: physical cwd and an absolute Pi executable, on the host hc reported for that machine. */
export async function prepareHerdrCoreRemoteMachine(access: PlacementMachineAccess, machine: HerdrCoreRemoteMachineReference): Promise<HerdrCoreRemoteMachineReference> {
	const result = await access.runAsync(access.shellCommand(REMOTE_CORE_PROBE_SCRIPT, [machine.cwd, machine.piBinary ?? ""]), { timeout: 15_000, maxBuffer: 64 * 1024 });
	if (result.error) throw new Error(`Could not reach Herdr Core machine '${machine.on}' over ssh ${machine.target}: ${result.error.message}`, { cause: result.error });
	if (result.status === 3) throw new Error(`Nothing at ${machine.cwd} on ${machine.on}. Clone the repo there first; pi-subagents never clones, pulls, or checks out on a machine.`);
	if (result.status === 4) throw new Error(machine.piBinary ? `subagents.machines.${machine.on}.piBinary (${machine.piBinary}) is not an executable file on ${machine.on}.` : `Pi was not found on ${machine.on}: its login shell has no pi on PATH. Install Pi there or set subagents.machines.${machine.on}.piBinary in your user settings.`);
	if (result.status !== 0) throw new Error(`The ssh probe of Herdr Core machine '${machine.on}' (ssh ${machine.target}) exited with code ${result.status}: ${result.stderr.trim().slice(0, 512)}`);
	const fields = new Map(result.stdout.split("\n").flatMap((line) => { const at = line.indexOf("="); return at > 0 ? [[line.slice(0, at), line.slice(at + 1).trim()] as const] : []; }));
	const cwd = fields.get("cwd"), pi = fields.get("pi"), host = fields.get("host");
	if (!cwd || !path.posix.isAbsolute(cwd) || !pi || !path.posix.isAbsolute(pi)) throw new Error(`The ssh probe of Herdr Core machine '${machine.on}' returned no absolute cwd and Pi path.`);
	if (machine.host && (!host || !sameHost(machine.host, host))) throw new Error(`ssh ${machine.target} reached host ${host || "(unknown)"}, but Herdr Core reports machine '${machine.on}' as ${machine.host}. Make the hc machine's ssh target reach that host.`);
	return { ...machine, cwd, piBinary: pi };
}

const EVENT_STATES = new Map<unknown, PlacementRunState>([["finished", "settled"], ["lost", "unknown"], ["removed", "unknown"], ["restarted", "ready"], ["created", "ready"]]);

function eventTerminal(event: unknown): { terminalId: unknown; paneId: unknown; state: PlacementRunState } | undefined {
	const { method, params: value } = (event ?? {}) as { method?: unknown; params?: { type?: unknown; terminal?: unknown; data?: { status?: HcTerminal["status"] } | null } | null };
	if (method !== "event" || !value || typeof value !== "object") return undefined;
	const state = value.type === "status" ? coreRunState({ state: "live", status: value.data?.status }) : EVENT_STATES.get(value.type);
	return state ? { terminalId: value.terminal, paneId: value.terminal, state } : undefined;
}

async function closeOwnedCoreTerminal(connection: HerdrCoreConnection, owned: PlacementOwnedPane, run: PlacementOwnedRun): Promise<void> {
	const terminal = owned.paneId;
	if (!run.agentName || (run.terminalId !== undefined && run.terminalId !== terminal)) throw new Error("Refusing Herdr Core cleanup because terminal ownership is incomplete.");
	const current = await connection.client.call<HcTerminal>("terminal.get", { terminal });
	if (current.address !== terminal || !ownedBy(current, connection.parentTerminal, run.runId, run.agentName)) throw new Error("Refusing Herdr Core cleanup because terminal ownership changed.");
	if (current.state === "live") await connection.client.call("terminal.kill", { terminal });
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
		if (typeof terminal.address !== "string" || terminal.parent !== core.parentTerminal || terminal.state !== "live") throw new Error("Herdr Core returned an invalid child terminal identity.");
		if (remote && !terminal.address.startsWith(`${core.on}/`)) throw new Error(`Herdr Core started the child at ${terminal.address}, not on machine '${core.on}'.`);
		const owned = { workspaceId: terminal.address, tabId: terminal.address, paneId: terminal.address };
		await onTerminal(owned);
		return { owned, terminalId: terminal.address };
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
	closeOwnedPane: closeOwnedCoreTerminal,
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
