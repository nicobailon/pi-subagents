import { createHash } from "node:crypto";
import type { HerdrLocalMachineReference, HerdrMachineReference, PlacementMachineReference } from "../../shared/types.ts";
import { connectHerdrMachine, herdrLocalEnv, parseHerdrEndpoint, runBoundedCommand, SocketRpcClient, sshMachineAccess, type HerdrForwardedConnection, type HerdrRpcClient } from "./herdr-connection.ts";
import type { HerdrRunIdentity } from "./herdr-placed-run.ts";
import { HERDR_PI_MODE_ENV, HERDR_PI_RUN_ENV, HERDR_PI_RUNTIME_DIR_ENV } from "./herdr-pi-protocol.ts";
import { localMachineAccess } from "./local-machine-access.ts";
import { createPlacedRuntimeDir, hashedRuntimeDirName, PlacedRunOwner, removePlacedRuntimeDir } from "./placed-run-owner.ts";
import { herdrPaneAllocationKey, withHerdrPaneAllocationLock, type PlacementAgentKind, type PlacementBridgeIdentity, type PlacementEvidenceProof, type PlacementMachineAccess, type PlacementOwnedPane, type PlacementOwnedRun, type PlacementPaneHost, type PlacementPromptOptions, type PlacementReconnectCheck, type PlacementRunState, type PlacementStartOptions } from "./placement-host.ts";

type HerdrPlacementMachine = HerdrMachineReference | HerdrLocalMachineReference;

export interface HerdrPaneCandidate { endpoint: { session: string | null; protocol: number; version: string }; agents: Array<{ terminal_id?: string; pane_id?: string; agent_status?: string }> }
export interface HerdrReconnectCandidate extends HerdrPaneCandidate { bridge: PlacementBridgeIdentity }

function herdrRunState(status: unknown, fallback: PlacementRunState = "unknown"): PlacementRunState {
	return status === "working" ? "working" : status === "blocked" ? "blocked" : status === "idle" || status === "done" ? "settled" : status === "unknown" ? "unknown" : fallback;
}

export function herdrStatusSubscriptions(paneId: string): unknown[] {
	return [{ type: "pane.agent_status_changed", pane_id: paneId }, { type: "pane.closed" }, { type: "pane.moved" }];
}

export function reconcileHerdrPlacedRun(identity: HerdrRunIdentity, candidate: HerdrPaneCandidate, proveEvidence: () => PlacementEvidenceProof): PlacementReconnectCheck {
	if (candidate.endpoint.session !== identity.session) return { ok: false, reason: "Herdr session changed during reconnect." }; const matches = candidate.agents.filter((agent) => agent.terminal_id === identity.terminalId); if (matches.length !== 1 || typeof matches[0]!.pane_id !== "string") return { ok: false, reason: matches.length ? "Terminal identity is ambiguous." : "Owned terminal is missing." }; const proof = proveEvidence(); if (!proof.ok) return proof; return { ok: true, state: herdrRunState(matches[0]!.agent_status), paneId: matches[0]!.pane_id!, cursor: proof.cursor };
}

function idOf(value: unknown, key: string): string { const found = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined; if (typeof found !== "string" || !found) throw new Error(`Herdr did not return ${key}.`); return found; }
function list(value: unknown, key: string): unknown[] { if (Array.isArray(value)) return value; const found = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined; return Array.isArray(found) ? found : []; }
function tagged(value: unknown, type: string, key: string): Record<string, unknown> { if (!value || typeof value !== "object" || (value as Record<string, unknown>).type !== type || !(key in (value as Record<string, unknown>)) || typeof (value as Record<string, unknown>)[key] !== "object") throw new Error(`Herdr returned an invalid ${type} envelope.`); return (value as Record<string, Record<string, unknown>>)[key]!; }
export function parseHerdrCreated(value: unknown, type: "workspace_created" | "tab_created"): { workspaceId?: string; tabId: string; paneId: string } { const envelope = value as Record<string, unknown>; if (envelope?.type !== type) throw new Error(`Herdr returned an invalid ${type} envelope.`); const tab = envelope.tab as Record<string, unknown>; const pane = envelope.root_pane as Record<string, unknown>; return { ...(type === "workspace_created" ? { workspaceId: idOf(envelope.workspace, "workspace_id") } : {}), tabId: idOf(tab, "tab_id"), paneId: idOf(pane, "pane_id") }; }
export function parseHerdrAgent(value: unknown, type: "agent_started" | "agent_info" | "agent_prompted") { return tagged(value, type, "agent"); }
export function parseHerdrSessionSnapshot(value: unknown): Record<string, unknown> { return tagged(value, "session_snapshot", "snapshot"); }
export function ownsHerdrPane(agent: Record<string, unknown>, terminalId: string, paneId: string): boolean { return agent.terminal_id === terminalId && agent.pane_id === paneId; }
function snapshotAgents(snapshot: Record<string, unknown>): Array<{ terminal_id?: string; pane_id?: string; agent_status?: string }> { return list(snapshot, "agents").filter((agent): agent is Record<string, unknown> => Boolean(agent && typeof agent === "object")).map((agent) => ({ terminal_id: typeof agent.terminal_id === "string" ? agent.terminal_id : undefined, pane_id: typeof agent.pane_id === "string" ? agent.pane_id : undefined, agent_status: typeof agent.agent_status === "string" ? agent.agent_status : undefined })); }

export const HERDR_MAX_OWNED_PANES = 20;
const HERDR_TAB_LABEL_PREFIX = "subagent-";

/** Opens the run's no-focus tab: in `parentWorkspaceId` when given (`machine: "local"`), else in the workspace `cwd` selects. */
export async function provisionHerdrPane(client: HerdrRpcClient, cwd: string, runId: string, runtimeDir: string, environment?: Record<string, string>, allocationKey = cwd, parentWorkspaceId?: string): Promise<{ workspaceId: string; tabId: string; paneId: string }> {
	return withHerdrPaneAllocationLock(allocationKey, async () => {
		const snapshot = parseHerdrSessionSnapshot(await client.call("session.snapshot")); const panes = list(snapshot, "panes").filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")), workspaces = list(snapshot, "workspaces").filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
		const ownedLabel = `pi-subagents-${createHash("sha256").update(cwd).digest("hex").slice(0, 10)}`;
		let selectedId: string | undefined, actual = 0;
		if (parentWorkspaceId !== undefined) {
			if (!workspaces.some((item) => item.workspace_id === parentWorkspaceId)) throw new Error(`Machine 'local' opens the child in this Pi's Herdr workspace ${parentWorkspaceId}, but the Herdr server no longer lists that workspace.`);
			// The user's own panes there do not count: only the tabs pi-subagents opened, each holding one owned pane.
			selectedId = parentWorkspaceId; actual = list(snapshot, "tabs").filter((tab) => Boolean(tab && typeof tab === "object") && (tab as Record<string, unknown>).workspace_id === parentWorkspaceId && String((tab as Record<string, unknown>).label).startsWith(HERDR_TAB_LABEL_PREFIX)).length;
		} else {
			const owned = workspaces.filter((item) => item.label === ownedLabel); if (owned.length > 1) throw new Error("Herdr deterministic owned workspace identity is ambiguous.");
			const cwdWorkspaceIds = new Set(panes.filter((item) => item.cwd === cwd || item.foreground_cwd === cwd).map((item) => item.workspace_id).filter((id): id is string => typeof id === "string")), cwdWorkspaces = workspaces.filter((item) => typeof item.workspace_id === "string" && cwdWorkspaceIds.has(item.workspace_id));
			const selected = owned[0] ?? (cwdWorkspaces.length === 1 ? cwdWorkspaces[0] : undefined); selectedId = selected ? idOf(selected, "workspace_id") : undefined; actual = selectedId ? panes.filter((pane) => pane.workspace_id === selectedId).length : 0;
		}
		if (actual >= HERDR_MAX_OWNED_PANES) throw new Error(parentWorkspaceId === undefined
			? `Herdr workspace pane limit of ${HERDR_MAX_OWNED_PANES} is reached; close an existing pane before launching another placed run.`
			: `${HERDR_MAX_OWNED_PANES} ${HERDR_TAB_LABEL_PREFIX}… tabs are already open in this Herdr workspace; close finished ones with subagent_dismiss before launching another.`);
		const env = environment ?? { [HERDR_PI_MODE_ENV]: "1", [HERDR_PI_RUN_ENV]: runId, [HERDR_PI_RUNTIME_DIR_ENV]: runtimeDir };
		if (selectedId) { const tab = parseHerdrCreated(await client.call("tab.create", { workspace_id: selectedId, cwd, label: `${HERDR_TAB_LABEL_PREFIX}${runId.slice(-8)}`, env, focus: false }), "tab_created"); return { workspaceId: selectedId, tabId: tab.tabId, paneId: tab.paneId }; }
		const workspace = parseHerdrCreated(await client.call("workspace.create", { cwd, label: ownedLabel, env, focus: false }), "workspace_created"); return { workspaceId: workspace.workspaceId!, tabId: workspace.tabId, paneId: workspace.paneId };
	});
}

/** A saved machine's tab goes where its cwd selects; a `local` one goes in the parent's workspace, so allocation there is serialized per workspace, not per cwd. */
function provisionHerdrOwnedPane(connection: HerdrForwardedConnection, machine: HerdrPlacementMachine, runId: string, runtimeDir: string, environment?: Record<string, string>): Promise<PlacementOwnedPane> { return "target" in machine ? provisionHerdrPane(connection.client, machine.cwd, runId, runtimeDir, environment, herdrPaneAllocationKey(machine.target, connection.endpoint.session, machine.cwd)) : provisionHerdrPane(connection.client, machine.cwd, runId, runtimeDir, environment, JSON.stringify(["local", machine.socket, connection.endpoint.session, machine.workspaceId]), machine.workspaceId); }
function asHerdrMachine(machine: PlacementMachineReference): HerdrPlacementMachine { if (machine.provider !== "herdr") throw new Error("The Herdr pane host only places runs on Herdr machines."); return machine; }

/** `machine: "local"` in Herdr: the recorded server on this machine, confirmed by socket and session, reached without SSH. */
async function connectLocalHerdrMachine(machine: HerdrLocalMachineReference): Promise<HerdrForwardedConnection> {
	const result = await runBoundedCommand(process.env.HERDR_BIN ?? "herdr", ["status", "server", "--json"], { env: herdrLocalEnv(machine.socket, machine.session, process.env), timeout: 15_000 });
	if (result.error) throw new Error(`Local Herdr discovery failed: ${result.error.message}`, { cause: result.error });
	if (result.status !== 0) throw new Error(`Local Herdr discovery failed with code ${result.status}: ${(result.stderr || result.stdout).trim().slice(0, 512)}`);
	const endpoint = parseHerdrEndpoint(result.stdout, machine.session);
	if (endpoint.socket !== machine.socket) throw new Error(`Local Herdr server identity mismatch: expected socket ${machine.socket}, received ${endpoint.socket}.`);
	return { endpoint, socketPath: machine.socket, client: new SocketRpcClient(machine.socket), ...localMachineAccess().openSockets() };
}

/** Local runtime directories go under /tmp: the bridge socket path inside a macOS TMPDIR exceeds the unix socket path limit. */
function herdrAccess(machine: HerdrPlacementMachine): PlacementMachineAccess { return "target" in machine ? sshMachineAccess(machine) : localMachineAccess({ env: { ...process.env, TMPDIR: "/tmp" } }); }

async function startHerdrAgent(connection: HerdrForwardedConnection, owned: PlacementOwnedPane, kind: PlacementAgentKind, name: string, args: string[], options: PlacementStartOptions = {}): Promise<{ terminalId: string; paneId: string }> {
	const clock = options.clock ?? { now: () => Date.now(), wait: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) }, deadline = clock.now() + (options.timeoutMs ?? 5_000), pollMs = options.pollMs ?? 50;
	let response: unknown;
	for (;;) {
		try { response = await connection.client.call("agent.start", { name, kind, pane_id: owned.paneId, args, timeout_ms: 45_000 }, 60_000); break; }
		catch (error) {
			if (!(error instanceof Error) || !error.message.includes("is not an available shell")) throw error;
			const pane = tagged(await connection.client.call("pane.get", { pane_id: owned.paneId }), "pane_info", "pane"); if (pane.pane_id !== owned.paneId || pane.workspace_id !== owned.workspaceId || pane.tab_id !== owned.tabId) throw new Error("Herdr startup pane identity changed after a transient start rejection.", { cause: error }); if (pane.agent != null || pane.agent_session != null) throw new Error("Herdr startup pane became occupied after a transient start rejection.", { cause: error }); if (clock.now() >= deadline) throw new Error("Herdr owned pane remained unavailable until the startup deadline.", { cause: error }); await clock.wait(Math.min(pollMs, deadline - clock.now()));
		}
	}
	const started = parseHerdrAgent(response, "agent_started"), terminalId = idOf(started, "terminal_id"), paneId = idOf(started, "pane_id"); if (paneId !== owned.paneId) throw new Error("Herdr started the native agent in an unexpected pane."); return { terminalId, paneId };
}

async function closeOwnedHerdrPane(connection: HerdrForwardedConnection, owned: PlacementOwnedPane, run: PlacementOwnedRun): Promise<void> {
	let closed = false; if (run.terminalId && run.agentName) { const current = parseHerdrAgent(await connection.client.call<Record<string, unknown>>("agent.get", { target: run.agentName }), "agent_info"); if (ownsHerdrPane(current, run.terminalId, owned.paneId)) { await connection.client.call("pane.close", { pane_id: owned.paneId }); closed = true; } } if (!closed) { const snapshot = parseHerdrSessionSnapshot(await connection.client.call<Record<string, unknown>>("session.snapshot")); const occupants = snapshotAgents(snapshot).filter((agent) => agent.pane_id === owned.paneId); if (occupants.length !== 0) throw new Error("Refusing cleanup because startup pane ownership is uncertain."); await connection.client.call("pane.close", { pane_id: owned.paneId }); }
}

/** Herdr pane host: Herdr RPC over the Herdr socket, SSH-forwarded for a saved machine and direct for `local`. Ownership is the Herdr terminal_id/pane_id pair; run state comes from agent_status. */
export const herdrPaneHost = {
	connect(machine) { const herdr = asHerdrMachine(machine); return "target" in herdr ? connectHerdrMachine(herdr) : connectLocalHerdrMachine(herdr); },
	sessionOf(connection) { return connection.endpoint.session; },
	async launch(connection, machine, runId, runtimeDir, request, onPane, options) { const owned = await provisionHerdrOwnedPane(connection, asHerdrMachine(machine), runId, runtimeDir, request.environment); await onPane(owned); const { terminalId } = await startHerdrAgent(connection, owned, request.kind, request.name, request.args, options); return { owned, terminalId }; },
	async prompt(connection, identity, text, options: PlacementPromptOptions = {}) {
		// Herdr registers a started agent's name asynchronously, so a prompt right after start can be refused; a refused prompt was not delivered.
		const clock = options.clock ?? { now: () => Date.now(), wait: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) }, deadline = clock.now() + (options.timeoutMs ?? 20_000), pollMs = options.pollMs ?? 100;
		for (;;) {
			try { await connection.client.call("agent.prompt", { target: identity.agentName, text }); return; }
			catch (error) {
				if (!(error instanceof Error) || !error.message.includes("is not an active named agent") || clock.now() >= deadline) throw error;
				const remainingMs = deadline - clock.now();
				// Over RPC, agent.start returns with launch_pending and Herdr refuses prompts until the agent is observed ready; agent.wait blocks until then.
				// A failed wait (older Herdr, name not registered yet, wait timeout) falls back to polling; the refusal stays the error reported at the deadline.
				try { await connection.client.call("agent.wait", { target: identity.agentName, until: ["idle", "done"], timeout_ms: remainingMs }, remainingMs + 5_000); } catch {}
				// agent.wait returns at once for an idle agent that Herdr still holds as launch-pending, so always pause before the next prompt.
				await clock.wait(Math.min(pollMs, Math.max(0, deadline - clock.now())));
				if (options.stopped?.()) throw new Error("Remote Pi prompt was not sent because the run was stopped.", { cause: error });
			}
		}
	},
	subscribe(connection, paneId, listener, onDisconnect) { return connection.client.subscribe(herdrStatusSubscriptions(paneId), listener, onDisconnect); },
	paneEvent(event, fallback) { const data = event && typeof event === "object" ? (event as { data?: Record<string, unknown> }).data : undefined; return data ? { terminalId: data.terminal_id, paneId: data.pane_id, state: herdrRunState(data.agent_status, fallback) } : undefined; },
	async panes(connection) { return { endpoint: connection.endpoint, agents: snapshotAgents(parseHerdrSessionSnapshot(await connection.client.call<Record<string, unknown>>("session.snapshot"))) }; },
	reconcile: reconcileHerdrPlacedRun,
	closeOwnedPane: closeOwnedHerdrPane,
} satisfies PlacementPaneHost<HerdrForwardedConnection, HerdrPaneCandidate>;

/** The placed-run owner bound to Herdr and its machine access (SSH, or this machine for `local`), plus the separate provision and start steps the external CLI adapters use. */
export class HerdrPlacedRunOwner<M extends HerdrPlacementMachine = HerdrMachineReference> extends PlacedRunOwner<HerdrForwardedConnection, M> {
	private constructor(machine: M, runId: string, runtimeDir: string, connection: HerdrForwardedConnection, access: PlacementMachineAccess) { super(machine, runId, runtimeDir, connection, herdrPaneHost, access); }
	static async create<M extends HerdrPlacementMachine>(machine: M, runId: string, beforePane?: (owner: HerdrPlacedRunOwner<M>) => void | Promise<void>): Promise<HerdrPlacedRunOwner<M>> {
		const access = herdrAccess(machine), runtimeDir = await createPlacedRuntimeDir(access, "target" in machine ? runId : hashedRuntimeDirName(runId)); let connection: HerdrForwardedConnection | undefined;
		try { connection = await herdrPaneHost.connect(machine); const owner = new HerdrPlacedRunOwner(machine, runId, runtimeDir, connection, access); await beforePane?.(owner); return owner; } catch (error) { const cleanupErrors: unknown[] = []; try { await connection?.close(); } catch (cleanupError) { cleanupErrors.push(cleanupError); } try { await removePlacedRuntimeDir(access, runtimeDir); } catch (cleanupError) { cleanupErrors.push(cleanupError); } if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors], "Herdr owner creation failed and cleanup also failed.", { cause: error }); throw error; }
	}
	async provision(environment?: Record<string, string>): Promise<PlacementOwnedPane> { this.owned = await provisionHerdrOwnedPane(this.connection, this.machine, this.runId, this.runtimeDir, environment); return this.owned; }
	async start(kind: PlacementAgentKind, name: string, args: string[], options: PlacementStartOptions = {}): Promise<{ terminalId: string; paneId: string; argv: string[] }> {
		if (!this.owned) throw new Error("Herdr placement owner has not provisioned its pane.");
		const { terminalId, paneId } = await startHerdrAgent(this.connection, this.owned, kind, name, args, options), argv = [kind, ...args]; this.agentName = name; this.terminalId = terminalId; this.startedArgv = argv; return { terminalId, paneId, argv };
	}
}
