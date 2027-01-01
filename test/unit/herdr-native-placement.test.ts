import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import fsModule from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";
import netModule from "node:net";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createLazyPlacementFactory, type ChildSession, type ChildSessionFactory, type ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";
import { boundedHerdrReconnect, BridgeChannel, createPlacementAwareChildSessionFactory, HerdrPiSession, reconnectHerdrPiSession, serializeHerdrPiLaunch, type HerdrRunIdentity } from "../../src/runs/shared/herdr-placed-run.ts";
import { HERDR_MAX_OWNED_PANES, herdrPaneHost, HerdrPlacedRunOwner, ownsHerdrPane, parseHerdrAgent, parseHerdrCreated, parseHerdrSessionSnapshot, provisionHerdrPane } from "../../src/runs/shared/herdr-pane-host.ts";
import { herdrPaneAllocationKey, withHerdrPaneAllocationLock } from "../../src/runs/shared/placement-host.ts";
import { HerdrPiFrameDecoder, encodeHerdrPiFrame, HERDR_PI_MAX_FRAME_BYTES, HERDR_PI_MODE_ENV, HERDR_PI_RUN_ENV, HERDR_PI_RUNTIME_DIR_ENV, HERDR_PI_TOKEN_ENV, herdrPiBridgePipe } from "../../src/runs/shared/herdr-pi-protocol.ts";
import { parseHerdrEndpoint } from "../../src/runs/shared/herdr-connection.ts";
import { formatHerdrMachineRunnerUnsupported, resolveHerdrMachinePlacement } from "../../src/runs/shared/herdr-machine.ts";
import { buildRunnerChildLaunch } from "../../src/runs/background/runner-child-launch.ts";
import { createPlacedRuntimeDir, discoverPlacedBridgeManifest, removePlacedRuntimeDir } from "../../src/runs/shared/placed-run-owner.ts";
import { runChildSession } from "../../src/runs/background/run-child-session.ts";
import { getAgentDir } from "../../src/shared/utils.ts";
import registerHerdrPiBridge, { assertMachineLoadsSubagentOnlyExtensions, resolveRemoteHerdrResources } from "../../src/extension/herdr-pi-bridge.ts";
import { createNativeSupervisorChannel } from "../../src/intercom/native-supervisor-channel.ts";
import { executeAsyncSingle } from "../../src/runs/background/async-execution.ts";
import { runSingleStepInner } from "../../src/runs/background/subagent-runner.ts";
import { runSync } from "../../src/runs/foreground/execution.ts";
import { DIRS } from "../../src/shared/types.ts";
import { makeAgent } from "../support/helpers.ts";
import * as agentsModule from "../../src/agents/agents.ts";
import { DefaultPackageManager } from "@earendil-works/pi-coding-agent";

const machine = { provider: "herdr" as const, id: "m1", label: "workmac", target: "remote.example", cwd: "/remote/repo" };
const runtime = { runId: "run", agent: "worker", childIndex: 0, fanoutChild: false, depth: 1, maxDepth: 1, inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, fast: false };
const packageVersion = (JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
function launch(remote: boolean): ChildSessionLaunch { return { cwd: remote ? machine.cwd : "/local/repo", ...(remote ? { machine, remoteResources: { agent: "worker" } } : {}), storage: { kind: "memory" }, extensionPaths: [], ambientExtensions: true, hooks: [], noSkills: true, noContextFiles: true, tools: ["read"], runtime }; }
const child: ChildSession = { subscribe: () => () => {}, prompt: async () => {}, steer: async () => {}, followUp: async () => {}, abort: async () => {}, dispose: async () => {}, messages: [], sessionFile: undefined, sessionId: "native", modelId: "provider/model" };
function mockBridgeSockets(): { sockets: EventEmitter[]; restore(): void } {
	const sockets: EventEmitter[] = [], original = netModule.createConnection;
	netModule.createConnection = (() => { const socket = Object.assign(new EventEmitter(), { write: () => true, destroy() {} }); sockets.push(socket); return socket; }) as unknown as typeof netModule.createConnection;
	syncBuiltinESMExports();
	return { sockets, restore() { netModule.createConnection = original; syncBuiltinESMExports(); } };
}
const eventFrame = (cursor: number) => encodeHerdrPiFrame({ protocol: 1, runId: "run_12345678", type: "event", cursor, nativeSessionId: "native", event: { type: "tool_execution_start", toolName: "read", args: { path: `file-${cursor}` } } });
/** The bridge writes manifest.json once its endpoint listens, a few event-loop turns after session_start returns. */
async function bridgeManifest(dir: string): Promise<{ socketPath: string; nativeSessionId: string }> {
	const file = path.join(dir, "manifest.json");
	for (let turn = 0; turn < 10_000 && !fs.existsSync(file); turn++) await new Promise((resolve) => setImmediate(resolve));
	return JSON.parse(fs.readFileSync(file, "utf8")) as { socketPath: string; nativeSessionId: string };
}

describe("pane-native Herdr placement public contracts", { skip: process.platform === "win32" }, () => {
	it("decodes two near-cap frames that arrive in one read", () => {
		const frame = (pad: number) => encodeHerdrPiFrame({ protocol: 1, runId: "run_decoder01", type: "event", pad: "x".repeat(pad) });
		const near = frame(HERDR_PI_MAX_FRAME_BYTES - 200);
		assert.equal(new HerdrPiFrameDecoder().push(Buffer.concat([near, near])).length, 2);
	});
	it("preserves explicit default versus named endpoint identity", () => {
		assert.equal(parseHerdrEndpoint(JSON.stringify({ socket: "/tmp/herdr.sock", session: null, version: "0.9.0", protocol: 22, running: true, compatible: true })).session, null);
		assert.equal(parseHerdrEndpoint(JSON.stringify({ socket: "/tmp/herdr.sock", session: null, version: "0.9.0", protocol: 22, running: true, compatible: true }), "default").session, null);
		assert.equal(parseHerdrEndpoint(JSON.stringify({ socket: "/tmp/herdr.sock", session: "default", version: "0.9.0", protocol: 22, running: true, compatible: true })).session, null);
		assert.equal(parseHerdrEndpoint(JSON.stringify({ socket: "/tmp/named.sock", session: "team", version: "0.9.0", protocol: 22, running: true, compatible: true }), "team").session, "team");
		assert.throws(() => parseHerdrEndpoint(JSON.stringify({ socket: "/tmp/wrong.sock", session: "wrong", version: "0.9.0", protocol: 22, running: true, compatible: true }), "team"), /identity mismatch/u);
		assert.throws(() => parseHerdrEndpoint(JSON.stringify({ socket: "/tmp/herdr.sock", session: null, version: "0.9.0", protocol: 22, running: false, compatible: true })), /stopped or incompatible/u);
	});

	it("allows native Pi placement while retaining unsupported-runner and managed-worktree gates", () => {
		assert.equal(formatHerdrMachineRunnerUnsupported({ machine: "workmac", agentName: "worker" }), process.platform === "win32" ? "Herdr saved-machine pane transport requires hardened OpenSSH StreamLocal forwarding, which is not supported from a Windows host yet." : undefined);
		assert.match(formatHerdrMachineRunnerUnsupported({ machine: "workmac", agentName: "job", runnerType: "external-job" }) ?? "", /cannot use pane-native/u);
		assert.match(formatHerdrMachineRunnerUnsupported({ machine: "workmac", agentName: "worker", worktree: true }) ?? "", /managed worktrees/u);
	});

	it("rejects local machine environment with an actionable remote-configuration message", () => {
		assert.throws(() => resolveHerdrMachinePlacement({ machine: "workmac", cwd: "/local/repo", catalogJson: JSON.stringify([{ id: "m1", label: "workmac", target: "remote.example", enabled: true }]), settings: { cwd: "/remote/repo", env: { API_TOKEN: "secret" } } }), /configured remotely.*remove machines\.workmac\.env/iu);
	});

	it("routes only placed native launches through the remote factory", async () => {
		let local = 0; let remote = 0; let seen: ChildSessionLaunch | undefined;
		const localFactory: ChildSessionFactory = { create: async () => { local++; return child; }, dispose: async () => {} };
		const factory = createPlacementAwareChildSessionFactory(localFactory, async (value) => { remote++; seen = value; return child; });
		await factory.create(launch(false)); await factory.create(launch(true));
		assert.equal(local, 1); assert.equal(remote, 1); assert.equal(seen?.machine?.cwd, "/remote/repo");
		assert.equal(seen?.cwd, "/remote/repo");
	});

	describe("when a parent session closes", () => {
		/** A real pane session whose owner records what reaches the pane; `prompt` decides how the pane takes typed text. */
		function paneChild(log: string[], prompt: (operation: string) => Promise<void> = async () => {}): HerdrPiSession {
			let prepared = "";
			const bridge = { failure: new Promise<never>(() => {}), failed: false, adopt: () => [], async prepare(_id: string, operation: string) { prepared = operation; return {}; }, close() {} } as unknown as BridgeChannel;
			const host = { async prompt() { log.push(prepared); await prompt(prepared); } };
			const owner = { identity: { agentName: "pi-a", nativeSessionId: "native" }, connection: {}, host, async cleanup(closePane: boolean) { log.push(closePane ? "pane closed" : "pane left open"); } };
			return new HerdrPiSession(owner as unknown as HerdrPlacedRunOwner, { async close() {} }, bridge, undefined, undefined, runtime);
		}
		const noLocal = { create: async () => child, dispose: async () => {}, disposeForParent: async () => {} };
		const from = (parentSessionFile: string): ChildSessionLaunch => ({ ...launch(true), parentSessionFile });

		it("stops its working pane children, and leaves finished panes and other sessions' children alone", async () => {
			const logs: string[][] = [[], [], []]; let next = 0;
			const factory = createPlacementAwareChildSessionFactory(noLocal, async () => paneChild(logs[next++]!));
			const working = await factory.create(from("/a.jsonl")), finished = await factory.create(from("/a.jsonl")), other = await factory.create(from("/b.jsonl"));
			const turn = assert.rejects(working.prompt("task"), /parent session shut down/u);
			void other.prompt("task").catch(() => {});
			await finished.dispose();
			await factory.disposeForParent("/a.jsonl");
			await turn;
			assert.deepEqual(logs, [["prompt", "abort", "pane closed"], ["pane left open"], ["prompt"]]);
			await factory.dispose();
			assert.deepEqual(logs, [["prompt", "abort", "pane closed"], ["pane left open"], ["prompt", "abort", "pane closed"]]);
		});

		it("stops every child of the first pane launches, also when the session closes before pane support has loaded", async () => {
			for (const closeWhileLoading of [false, true]) {
				const logs: string[][] = [[], []]; let next = 0;
				const factory = createLazyPlacementFactory(noLocal, async () => {
					await new Promise((resolve) => setImmediate(resolve));
					return createPlacementAwareChildSessionFactory(noLocal, async () => paneChild(logs[next++]!));
				});
				const creating = Promise.allSettled([factory.create(from("/a.jsonl")), factory.create(from("/a.jsonl"))]);
				if (!closeWhileLoading) await creating;
				await factory.disposeForParent("/a.jsonl");
				assert.deepEqual((await creating).map((result) => result.status), closeWhileLoading ? ["rejected", "rejected"] : ["fulfilled", "fulfilled"]);
				assert.deepEqual(logs, [["abort", "pane closed"], ["abort", "pane closed"]]);
			}
		});

		it("still stops children without a pane when pane support fails to load while the session closes", async () => {
			const closed: Array<string | undefined> = [];
			const factory = createLazyPlacementFactory({ ...noLocal, disposeForParent: async (parent) => { closed.push(parent); } }, async () => {
				await new Promise((resolve) => setImmediate(resolve));
				throw new Error("load failed");
			});
			const creating = assert.rejects(factory.create(from("/a.jsonl")), /load failed/u);
			await factory.disposeForParent("/a.jsonl");
			await creating;
			assert.deepEqual(closed, ["/a.jsonl"]);
		});

		it("closes the pane of a child that doesn't take the stop request", async (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
			const log: string[] = [];
			const factory = createPlacementAwareChildSessionFactory(noLocal, async () => paneChild(log, () => new Promise(() => {})));
			await factory.create(from("/a.jsonl"));
			const closed = factory.disposeForParent("/a.jsonl");
			await new Promise((resolve) => setImmediate(resolve));
			assert.deepEqual(log, ["abort"]);
			t.mock.timers.tick(3_000);
			await closed;
			assert.deepEqual(log, ["abort", "pane closed"]);
		});

		it("does not wait forever for a pane that can't be closed", async (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
			const stuck: ChildSession = { ...child, dispose: () => new Promise<void>(() => {}) };
			const factory = createPlacementAwareChildSessionFactory(noLocal, async () => stuck);
			await factory.create(from("/a.jsonl"));
			const closed = factory.disposeForParent("/a.jsonl");
			await new Promise((resolve) => setImmediate(resolve));
			t.mock.timers.tick(10_000);
			await closed;
		});

		it("stops a child whose pane was still starting, before it gets its task", async () => {
			const log: string[] = []; let started!: (session: ChildSession) => void;
			const factory = createPlacementAwareChildSessionFactory(noLocal, () => new Promise((resolve) => { started = resolve; }));
			const creating = factory.create(from("/a.jsonl"));
			await factory.disposeForParent("/a.jsonl");
			started(paneChild(log));
			await assert.rejects(creating, /shut down while the child's pane was starting/u);
			assert.deepEqual(log, ["abort", "pane closed"]);
		});
	});

	it("rejects MCP tool contracts at the public factory boundary before provisioning, and leaves required tools to the remote acknowledgement", async () => { let provisioned = 0; const factory = createPlacementAwareChildSessionFactory({ async create() { return child; }, async dispose() {} }, async () => { provisioned++; return child; }); await assert.rejects(factory.create({ ...launch(true), runtime: { ...runtime, mcpDirectTools: ["mcp_tool"] } }), /MCP direct tools/u); assert.equal(provisioned, 0); await factory.create({ ...launch(true), runtime: { ...runtime, requiredTools: ["read"] } }); assert.equal(provisioned, 1); });

	it("rejects Fast before provisioning a remote runner that cannot forward it", () => {
		const placed = launch(true);
		assert.throws(() => serializeHerdrPiLaunch({ ...placed, runtime: { ...placed.runtime, fast: true } }), /cannot forward fast mode.*fast: false/);
	});

	it("propagates resolved placement into the detached native child launch", () => {
		const built = buildRunnerChildLaunch({ agent: "worker", task: "inspect", machine, cwd: machine.cwd, tools: ["read"], inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false }, { cwd: "/local/repo", id: "run-route", flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {} });
		assert.deepEqual(built.session.machine, machine); assert.equal(built.session.cwd, machine.cwd);
		assert.deepEqual(built.session.remoteResources?.toolCeiling, ["read"]);
	});

	it("sends a remote fanout child every subagent tool name in its tool ceiling, so both ends need the typed tools", () => {
		const built = buildRunnerChildLaunch({ agent: "worker", task: "inspect", machine, cwd: machine.cwd, tools: ["read", "subagent"], inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false }, { cwd: "/local/repo", id: "run-route", flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {} });
		assert.deepEqual(built.session.remoteResources?.toolCeiling, ["read", "subagent", "subagent_agents", "subagent_status", "subagent_steer", "subagent_resume", "subagent_stop", "subagent_wait", "subagent_reply", "subagent_workflow"]);
	});

	it("skips a non-mandatory required child extension for a placed child but still refuses a mandatory one", () => {
		const extensionPath = fs.realpathSync(new URL(import.meta.url));
		const placed = (requiredExtensions: Array<{ id: string; path: string; requireForAllRunners?: true }>) => buildRunnerChildLaunch({ agent: "worker", task: "inspect", machine, cwd: machine.cwd, tools: ["read"], inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, requiredExtensions }, { cwd: "/local/repo", id: "run-required", flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {} }).session;
		assert.doesNotThrow(() => serializeHerdrPiLaunch(placed([{ id: "bili", path: extensionPath }])));
		assert.throws(() => serializeHerdrPiLaunch(placed([{ id: "policy", path: extensionPath, requireForAllRunners: true }])), /cannot transfer local extension paths/u);
	});

	it("projects native Git evidence through the detached child result", async () => { const built = buildRunnerChildLaunch({ agent: "worker", task: "inspect", machine, cwd: machine.cwd, tools: ["read"], inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false }, { cwd: "/local/repo", id: "run-native-result", flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {} }); const listeners = new Set<(event: any) => void>(); const placed: ChildSession = { ...child, machineEvidence: { provider: "herdr", machineId: "m1", initial: { head: "a", dirty: false }, final: { head: "b", dirty: true } }, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }, async prompt() { const message = { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } }; for (const listener of listeners) listener({ type: "message_end", message }); for (const listener of listeners) listener({ type: "agent_settled" }); } }; const result = await runChildSession({ factory: { async create() { return placed; }, async dispose() {} }, launch: built, prompt: "Task: inspect", appendChildEvent() {}, writeOutputLine() {} }); assert.deepEqual(result.nativeMachine, { provider: "herdr", machineId: "m1", initialGit: { head: "a", dirty: false }, finalGit: { head: "b", dirty: true } }); });

	it("does not transfer a placed child's subagentOnlyExtensions, and still refuses explicit local extension paths", () => {
		const build = (extra: { subagentOnlyExtensions?: string[]; extensions?: string[] }) => buildRunnerChildLaunch({ agent: "worker", task: "inspect", machine, cwd: machine.cwd, tools: ["read"], inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, ...extra }, { cwd: "/local/repo", id: "run-subagent-only", flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {} }).session;
		const placed = build({ subagentOnlyExtensions: ["npm:pi-lens", "/local/only.ts"] });
		assert.deepEqual(placed.extensionPaths, []);
		assert.doesNotThrow(() => serializeHerdrPiLaunch(placed));
		assert.throws(() => serializeHerdrPiLaunch(build({ extensions: ["/local/explicit.ts"] })), /cannot transfer local extension paths/u);
		const local = buildRunnerChildLaunch({ agent: "worker", task: "inspect", cwd: "/local/repo", tools: ["read"], inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, subagentOnlyExtensions: ["npm:pi-lens"] }, { cwd: "/local/repo", id: "run-subagent-only-local", flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {} }).session;
		assert.ok(local.extensionPaths.includes("npm:pi-lens"));
	});

	it("refuses a placed agent whose subagentOnlyExtensions the machine does not load as packages", () => {
		const configured = () => new Set(["npm:pi-lens", "git:github.com/org/tools"]);
		assert.doesNotThrow(() => assertMachineLoadsSubagentOnlyExtensions("reviewer", ["npm:pi-lens@1.2.3", "git:github.com/org/tools@v2", "https://github.com/org/tools"], configured));
		assert.throws(() => assertMachineLoadsSubagentOnlyExtensions("reviewer", ["ssh://git@github.com/org/tools"], configured), /does not load as packages: ssh:\/\/git@github\.com\/org\/tools\. .*Sources are compared only as npm:<name>\[@<version>\], git:<host>\/<owner>\/<repo>\[@<ref>\] or https:\/\/<host>\/<owner>\/<repo>\./u);
		assert.throws(() => assertMachineLoadsSubagentOnlyExtensions("reviewer", ["npm:pi-lens", "npm:pi-web-access"], configured), /does not load as packages: npm:pi-web-access\. Install them on the machine/u);
		assert.throws(() => assertMachineLoadsSubagentOnlyExtensions("reviewer", ["./local.ts"], configured), /\.\/local\.ts/u);
		assert.doesNotThrow(() => assertMachineLoadsSubagentOnlyExtensions("reviewer", [], () => { throw new Error("not read"); }));
	});

	it("reads a package source only in the plain forms whose identity is the one Pi gives it", () => {
		// getPackageIdentity is private in Pi's types; this compares against Pi's own answer so a Pi change shows up here.
		const { plainPackageIdentity } = agentsModule;
		const pi = new DefaultPackageManager({ cwd: os.tmpdir(), agentDir: getAgentDir(), settingsManager: {} as never }) as unknown as { getPackageIdentity(source: string, scope: "user"): string };
		for (const source of ["npm:pi-lens", "npm:pi-lens@1.2.3", "npm:@scope/pkg@^2.0.0", "npm:a.b_c~d", "git:github.com/a/b", "git:github.com/Org/Repo", "git:github.com/a/b@v1", "git:github.com/a_b/c.d", "git:github.com/a/b.git", "git:gitlab.com/a/b@v1.2", "git:bitbucket.org/a/b", "git:gist.github.com/a/b", "git:git.sr.ht/a/b", "git:codeberg.org/a/b", "git:example.com/A/B@main", "git:my-host.example.co/a/b", "https://github.com/a/b", "https://github.com/a/b.git@v1", "https://gitlab.com/Org/Repo", "https://example.com/a/b"]) assert.equal(plainPackageIdentity(source), pi.getPackageIdentity(source, "user"), source);
		for (const source of [" npm:pi-lens", "npm: pi-lens", "npm:Pi-Lens", "ssh://git@github.com/a/b", "git://github.com/a/b", "http://github.com/a/b", "git:a/b", "git:github:a/b", "git:GitHub.com/a/b", "git:www.github.com/a/b", "https://www.github.com/a/b", "git:github.com/a/b.git.git", "git:gitlab.com/a/b/c", "git:gitlab.com/a/b@feature/x", "git:git@github.com:a/b", "git:github.com/a/b#v1", "https://127.0.0.1/a/b", "github:a/b", "./local"]) assert.equal(plainPackageIdentity(source), undefined, source);
	});

	it("keeps native launch data-only and rejects local resources, callbacks, fork files, and nested delegation", () => {
		const clean = { ...launch(true), systemPrompt: "LOCAL_SECRET_PROMPT /Users/local/private" }; const wire = serializeHerdrPiLaunch(clean);
		assert.equal("tools" in wire, false); assert.doesNotMatch(JSON.stringify(wire), /remote\.example|\/local\/repo|callback|token/iu);
		assert.deepEqual(serializeHerdrPiLaunch({ ...clean, remoteResources: { ...clean.remoteResources!, reads: ["remote-only.md"] } }).resources.reads, ["remote-only.md"]);
		assert.doesNotMatch(JSON.stringify(wire), /LOCAL_SECRET_PROMPT|Users\/local/u);
		assert.throws(() => serializeHerdrPiLaunch({ ...clean, extensionPaths: ["/local/private.ts"] }), /cannot transfer local extension paths/u);
		assert.doesNotMatch(JSON.stringify(serializeHerdrPiLaunch({ ...clean, hooks: [{ name: "local", factory() {} }] })), /callback|factory|local/u);
		assert.throws(() => serializeHerdrPiLaunch({ ...clean, runtime: { ...runtime, nestedRoute: { rootRunId: "r", eventSink: "/local/events", controlInbox: "/local/control", capabilityToken: "SECRET" } } }), /Nested delegation/u);
		assert.throws(() => serializeHerdrPiLaunch({ ...clean, processEnv: { MCP_DIRECT_TOOLS: "local-server" } }), /bindings, MCP selections, or process environment/u);
		assert.throws(() => serializeHerdrPiLaunch({ ...clean, runtime: { ...runtime, permissions: { rules: { bash: "deny" } } as never } }), /permission rules/u);
		assert.throws(() => serializeHerdrPiLaunch({ ...clean, runtime: { ...runtime, structuredOutput: { schema: { type: "object" }, capture() {} } } }), /outputSchema/u);
	});

	it("launches a fresh placed child that was given a local session path, and refuses one that would restore a transcript", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "placed-session-"));
		try {
			const sessionFile = path.join(root, "run-0", "session.jsonl");
			const build = () => buildRunnerChildLaunch({ agent: "worker", task: "inspect", machine, cwd: machine.cwd, sessionFile, inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false }, { cwd: "/local/repo", id: "run-fresh", flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {} }).session;
			assert.equal(serializeHerdrPiLaunch(build()).resources.agent, "worker");
			fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "forked" })}\n`);
			assert.throws(() => serializeHerdrPiLaunch(build()), /fork, resume, or revival/u);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("launches a placed child whose machine cwd does not exist on this host, foreground and background", async () => {
		const remoteCwd = path.join(os.tmpdir(), `placed-remote-only-${Date.now().toString(36)}`);
		const placed = { ...machine, cwd: remoteCwd };
		const launchedCwds: string[] = [];
		const factory: ChildSessionFactory = { async create(launch) { launchedCwds.push(launch.cwd); const listeners = new Set<(event: any) => void>(); return { ...child, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }, async prompt() { const message = { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } }; for (const listener of listeners) listener({ type: "message_end", message }); for (const listener of listeners) listener({ type: "agent_settled" }); } }; }, async dispose() {} };
		const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "placed-runner-"));
		try {
			const foreground = await runSync(process.cwd(), [makeAgent("worker")], "worker", "inspect", { machine: placed, cwd: remoteCwd, acceptance: false, childSessionFactory: factory });
			assert.equal(foreground.exitCode, 0, foreground.error);
			const background = await runSingleStepInner({ agent: "worker", task: "inspect", machine: placed, cwd: remoteCwd, context: "fresh", inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false }, { cwd: process.cwd(), id: "placed-remote-cwd", flatIndex: 0, flatStepCount: 1, previousOutput: "", placeholder: "{previous}", outputFile: path.join(outputDir, "output.log"), sessionEnabled: false, childSessions: factory });
			assert.equal(background.exitCode, 0, background.error);
			assert.deepEqual(launchedCwds, [remoteCwd, remoteCwd]);
		} finally {
			fs.rmSync(outputDir, { recursive: true, force: true });
		}
	});

	it("refuses up front to revive a transcript onto a machine", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "placed-revival-"));
		const runId = `placed-revival-${Date.now().toString(36)}`;
		try {
			const sessionFile = path.join(root, "sessions", "run-0", "session.jsonl");
			const result = await executeAsyncSingle(runId, {
				agent: "worker", task: "Continue", agentConfig: makeAgent("worker", { machine: "workmac" }),
				ctx: { pi: { events: { emit() {} } }, cwd: root, currentSessionId: "placed-revival" },
				artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
				shareEnabled: false, sessionRoot: path.join(root, "sessions"), maxSubagentDepth: 1,
				sessionFile,
				revivalLease: { sessionFile, runId, sourceRunId: "placed-source" },
			});
			assert.equal(result.isError, true);
			assert.match(result.content[0]?.text ?? "", /does not support fork, resume, or revival/u);
			assert.equal(fs.existsSync(path.join(DIRS.async, runId)), false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("parses literal tagged Herdr 0.9 success envelopes", () => {
		assert.deepEqual(parseHerdrCreated({ type: "workspace_created", workspace: { workspace_id: "w" }, tab: { tab_id: "t" }, root_pane: { pane_id: "p" } }, "workspace_created"), { workspaceId: "w", tabId: "t", paneId: "p" });
		assert.deepEqual(parseHerdrCreated({ type: "tab_created", tab: { tab_id: "t2" }, root_pane: { pane_id: "p2" } }, "tab_created"), { tabId: "t2", paneId: "p2" });
		assert.equal(parseHerdrAgent({ type: "agent_started", agent: { terminal_id: "term", pane_id: "p" }, argv: [] }, "agent_started").terminal_id, "term");
		assert.equal(parseHerdrAgent({ type: "agent_info", agent: { terminal_id: "term" } }, "agent_info").terminal_id, "term");
		assert.deepEqual(parseHerdrSessionSnapshot({ type: "session_snapshot", snapshot: { workspaces: [] } }), { workspaces: [] });
	});

	it("subscribable provisioning uses session.snapshot and tagged tab envelopes", { skip: process.platform === "win32" }, async () => { const methods: string[] = []; const client = { async call(method: string) { methods.push(method); if (method === "session.snapshot") return { type: "session_snapshot", snapshot: { workspaces: [{ workspace_id: "w", label: "repo" }], panes: [{ workspace_id: "w", cwd: "/remote/repo" }], tabs: [], agents: [], layouts: [], version: "0.9.0", protocol: 1 } }; if (method === "tab.create") return { type: "tab_created", tab: { tab_id: "t" }, root_pane: { pane_id: "p" } }; throw new Error(method); }, async subscribe() { return () => {}; } }; assert.deepEqual(await provisionHerdrPane(client, "/remote/repo", "run_12345678", "/tmp/runtime"), { workspaceId: "w", tabId: "t", paneId: "p" }); assert.deepEqual(methods, ["session.snapshot", "tab.create"]); });
	it("caps a selected workspace at twenty panes before allocation", async () => { let creates = 0; const panes = Array.from({ length: HERDR_MAX_OWNED_PANES }, (_, index) => ({ workspace_id: "w", pane_id: `p${index}`, cwd: "/remote/repo" })); const client = { async call(method: string) { if (method === "session.snapshot") return { type: "session_snapshot", snapshot: { workspaces: [{ workspace_id: "w", label: "repo" }], panes } }; creates++; return {}; } }; await assert.rejects(provisionHerdrPane(client, "/remote/repo", "cap", "/tmp/runtime", undefined, "cap-key"), /pane limit of 20/u); assert.equal(creates, 0); });
	it("serializes concurrent reservations so only one twentieth pane allocates", async () => { const panes = Array.from({ length: HERDR_MAX_OWNED_PANES - 1 }, (_, index) => ({ workspace_id: "w", pane_id: `p${index}`, cwd: "/remote/repo" })); let creates = 0; const client = { async call(method: string) { if (method === "session.snapshot") return { type: "session_snapshot", snapshot: { workspaces: [{ workspace_id: "w", label: "repo" }], panes: [...panes] } }; if (method === "tab.create") { const paneId = `new-${++creates}`; panes.push({ workspace_id: "w", pane_id: paneId, cwd: "/remote/repo" }); await new Promise((resolve) => setTimeout(resolve, 5)); return { type: "tab_created", tab: { tab_id: `t-${creates}` }, root_pane: { pane_id: paneId } }; } throw new Error(method); } }; const results = await Promise.allSettled([provisionHerdrPane(client, "/remote/repo", "one", "/tmp/one", undefined, "shared-key"), provisionHerdrPane(client, "/remote/repo", "two", "/tmp/two", undefined, "shared-key")]); assert.equal(results.filter((result) => result.status === "fulfilled").length, 1); assert.equal(results.filter((result) => result.status === "rejected" && /pane limit of 20/u.test(String(result.reason))).length, 1); assert.equal(creates, 1); });
	it("uses alias-equivalent process locks, never steals a live holder, and recovers a dead holder", { skip: process.platform === "win32" }, async () => { const keyA = herdrPaneAllocationKey("host.example", "default", "/remote/repo"), keyB = herdrPaneAllocationKey("host.example", "default", "/remote/repo"); assert.equal(keyA, keyB); const fixture = path.resolve("test/fixtures/herdr-allocation-lock-child.ts"), encodedKey = Buffer.from(keyA).toString("base64url"), launch = (hold: number, timeout: number) => spawn(process.execPath, ["--experimental-strip-types", fixture, encodedKey, String(hold), String(timeout)], { env: process.env, stdio: ["ignore", "pipe", "pipe"] }), waitFor = (child: ReturnType<typeof launch>, stream: "stdout" | "stderr", match: RegExp) => new Promise<string>((resolve, reject) => { let text = ""; child[stream].on("data", (chunk) => { text += chunk; if (match.test(text)) resolve(text); }); child.on("error", reject); child.on("exit", (code) => { if (!match.test(text)) reject(new Error(`child exited ${code}: ${text}`)); }); }); const holder = launch(30_000, 2_000); await waitFor(holder, "stdout", /locked/u); const publishedPath = path.join(getAgentDir(), "pi-subagents", "herdr-allocation-locks", `${createHash("sha256").update(keyA).digest("hex")}.lock`), publishedStat = fs.lstatSync(publishedPath), published = JSON.parse(fs.readFileSync(publishedPath, "utf8")) as { pid: number; token: string }; assert.equal(publishedStat.isFile() && !publishedStat.isSymbolicLink() && (publishedStat.mode & 0o777) === 0o600, true); assert.equal(published.pid, holder.pid); assert.match(published.token, /^[a-f0-9]{32}$/u); const blocked = launch(0, 100), blockedExit = new Promise<number | null>((resolve) => blocked.once("exit", resolve)); await waitFor(blocked, "stderr", /Timed out waiting/u); assert.equal(await blockedExit, 2); holder.kill("SIGKILL"); await new Promise((resolve) => holder.once("exit", resolve)); let acquired = false; await withHerdrPaneAllocationLock(keyB, async () => { acquired = true; }, { timeoutMs: 2_000, pollMs: 10 }); assert.equal(acquired, true); });
	it("publishes only validated owner files, refuses unsafe owners, and preserves action plus release failures", { skip: process.platform === "win32" }, async () => { const root = path.join(getAgentDir(), "pi-subagents", "herdr-allocation-locks"), lockPath = (key: string) => path.join(root, `${createHash("sha256").update(key).digest("hex")}.lock`); await withHerdrPaneAllocationLock("initialize-safety-root", async () => {}); for (const kind of ["mode", "symlink"] as const) { const key = `unsafe-${kind}-${Date.now()}`, canonical = lockPath(key), target = `${canonical}.target`; try { fs.writeFileSync(target, JSON.stringify({ pid: process.pid, token: "a".repeat(32) }), { mode: kind === "mode" ? 0o644 : 0o600 }); if (kind === "symlink") fs.symlinkSync(target, canonical); else fs.renameSync(target, canonical); await assert.rejects(withHerdrPaneAllocationLock(key, async () => {}, { timeoutMs: 50, pollMs: 5 }), /owner record is unsafe|ELOOP/u); } finally { fs.rmSync(canonical, { force: true }); fs.rmSync(target, { force: true }); } } const key = `release-replacement-${Date.now()}`, canonical = lockPath(key), actionFailure = new Error("action failed"); try { await assert.rejects(withHerdrPaneAllocationLock(key, async () => { fs.unlinkSync(canonical); fs.writeFileSync(canonical, JSON.stringify({ pid: process.pid, token: "b".repeat(32) }), { mode: 0o600 }); throw actionFailure; }), (error) => error instanceof AggregateError && error.cause === actionFailure && error.errors[0] === actionFailure && /ownership changed/u.test(String(error.errors[1]))); } finally { fs.rmSync(canonical, { force: true }); } });
	it("preserves falsy action rejections with and without a release failure", async () => { let rejected = false; try { await withHerdrPaneAllocationLock(`falsy-${Date.now()}`, async () => Promise.reject(undefined)); } catch (error) { rejected = true; assert.equal(error, undefined); } assert.equal(rejected, true); const root = path.join(getAgentDir(), "pi-subagents", "herdr-allocation-locks"), key = `falsy-release-${Date.now()}`, canonical = path.join(root, `${createHash("sha256").update(key).digest("hex")}.lock`); try { await assert.rejects(withHerdrPaneAllocationLock(key, async () => { fs.unlinkSync(canonical); fs.writeFileSync(canonical, JSON.stringify({ pid: process.pid, token: "b".repeat(32) }), { mode: 0o600 }); return Promise.reject(undefined); }), (error) => error instanceof AggregateError && error.cause === undefined && error.errors[0] === undefined && /ownership changed/u.test(String(error.errors[1]))); } finally { fs.rmSync(canonical, { force: true }); } });
	it("tightens an existing private-owner state directory left at 0755, and never a symlink or a directory others can write", async (t) => {
		const previous = process.env.PI_CODING_AGENT_DIR, agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-state-")), state = path.join(agentDir, "pi-subagents"), other = path.join(agentDir, "other");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; fs.rmSync(agentDir, { recursive: true, force: true }); });
		const lock = () => withHerdrPaneAllocationLock("state-dir-repair", async () => "locked");
		fs.mkdirSync(other); fs.chmodSync(other, 0o755); fs.symlinkSync(other, state);
		await assert.rejects(lock(), /mode-0700/u);
		assert.equal(fs.statSync(other).mode & 0o777, 0o755);
		fs.unlinkSync(state); fs.mkdirSync(state); fs.chmodSync(state, 0o775);
		await assert.rejects(lock(), /mode-0700/u);
		assert.equal(fs.statSync(state).mode & 0o777, 0o775);
		fs.chmodSync(state, 0o755);
		assert.equal(await lock(), "locked");
		assert.equal(fs.statSync(state).mode & 0o777, 0o700);
	});
	it("prevents two detached aliases from allocating past twenty panes", { skip: process.platform === "win32" }, async () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-cap-")), statePath = path.join(dir, "state.json"), panes = Array.from({ length: HERDR_MAX_OWNED_PANES - 1 }, (_, index) => ({ workspace_id: "w", pane_id: `p${index}`, cwd: "/remote/repo" })); fs.writeFileSync(statePath, JSON.stringify({ workspaces: [{ workspace_id: "w", label: "repo" }], panes })); const fixture = path.resolve("test/fixtures/herdr-provision-child.ts"), key = Buffer.from(herdrPaneAllocationKey("same-target", "session", "/remote/repo")).toString("base64url"), launch = (id: string) => spawn(process.execPath, ["--experimental-strip-types", fixture, statePath, key, id], { env: process.env, stdio: ["ignore", "pipe", "pipe"] }), finish = (child: ReturnType<typeof launch>) => new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => { let out = "", err = ""; child.stdout.on("data", (value) => { out += value; }); child.stderr.on("data", (value) => { err += value; }); child.on("error", reject); child.on("exit", (code) => resolve({ code, out, err })); }); try { const children = [launch("alias-a"), launch("alias-b")], results = await Promise.all(children.map(finish)); assert.equal(results.filter((result) => result.code === 0 && /allocated/u.test(result.out)).length, 1); assert.equal(results.filter((result) => result.code === 2 && /pane limit of 20/u.test(result.err)).length, 1); assert.equal((JSON.parse(fs.readFileSync(statePath, "utf8")) as { panes: unknown[] }).panes.length, 20); } finally { fs.rmSync(dir, { recursive: true, force: true }); } });
	it("rejects duplicate deterministic workspaces and reuses one despite cwd projection drift", async () => { const label = `pi-subagents-${createHash("sha256").update("/remote/repo").digest("hex").slice(0, 10)}`; let creates = 0; const duplicate = { async call(method: string) { if (method === "session.snapshot") return { type: "session_snapshot", snapshot: { workspaces: [{ workspace_id: "a", label }, { workspace_id: "b", label }], panes: [] } }; creates++; return {}; } }; await assert.rejects(provisionHerdrPane(duplicate, "/remote/repo", "dup", "/tmp/dup", undefined, "dup-key"), /owned workspace identity is ambiguous/u); assert.equal(creates, 0); const reused = { async call(method: string, params: Record<string, unknown>) { if (method === "session.snapshot") return { type: "session_snapshot", snapshot: { workspaces: [{ workspace_id: "owned", label }], panes: [{ workspace_id: "owned", cwd: "/changed" }] } }; assert.equal(method, "tab.create"); assert.equal(params.workspace_id, "owned"); return { type: "tab_created", tab: { tab_id: "t" }, root_pane: { pane_id: "p" } }; } }; assert.equal((await provisionHerdrPane(reused, "/remote/repo", "reuse", "/tmp/reuse", undefined, "reuse-key")).workspaceId, "owned"); });
	it("creates one deterministic fallback when multiple unowned cwd workspaces exist", async () => {
		let workspaceCreates = 0;
		const label = `pi-subagents-${createHash("sha256").update("/remote/repo").digest("hex").slice(0, 10)}`;
		const workspaces: Record<string, unknown>[] = [{ workspace_id: "a", label: "a" }, { workspace_id: "b", label: "b" }];
		const panes: Record<string, unknown>[] = [{ workspace_id: "a", cwd: "/remote/repo" }, { workspace_id: "b", cwd: "/remote/repo" }];
		const client = { async call(method: string, params: Record<string, unknown>) { if (method === "session.snapshot") return { type: "session_snapshot", snapshot: { workspaces: [...workspaces], panes: [...panes] } }; if (method === "workspace.create") { workspaceCreates++; workspaces.push({ workspace_id: "owned", label }); panes.push({ workspace_id: "owned", cwd: "/remote/repo" }); return { type: "workspace_created", workspace: { workspace_id: "owned" }, tab: { tab_id: "t" }, root_pane: { pane_id: "p" } }; } if (method === "tab.create") { assert.equal(params.workspace_id, "owned"); return { type: "tab_created", tab: { tab_id: "t2" }, root_pane: { pane_id: "p2" } }; } throw new Error(method); } };
		await provisionHerdrPane(client, "/remote/repo", "first", "/tmp/first", undefined, "fallback-key"); await provisionHerdrPane(client, "/remote/repo", "second", "/tmp/second", undefined, "fallback-key"); assert.equal(workspaceCreates, 1);
	});

	it("permits destructive cleanup only for the exact current terminal and pane", () => { assert.equal(ownsHerdrPane({ terminal_id: "term", pane_id: "pane" }, "term", "pane"), true); assert.equal(ownsHerdrPane({ terminal_id: "term", pane_id: "moved" }, "term", "pane"), false); assert.equal(ownsHerdrPane({ terminal_id: "reused", pane_id: "pane" }, "term", "pane"), false); assert.equal(ownsHerdrPane({}, "term", "pane"), false); });
	it("starts immediately with one owner RPC and retains the exact requested argv", async () => { const methods: string[] = [], connection = { client: { async call(method: string) { methods.push(method); return { type: "agent_started", agent: { terminal_id: "term", pane_id: "pane" } }; } } }, owner = new (HerdrPlacedRunOwner as unknown as new (...args: unknown[]) => HerdrPlacedRunOwner)({ id: "m", target: "host", cwd: "/repo" }, "run", "/tmp/pi-subagents-herdr-owned", connection); owner.owned = { workspaceId: "w", tabId: "t", paneId: "pane" }; const started = await owner.start("claude", "a", ["--restricted"]); assert.deepEqual(methods, ["agent.start"]); assert.deepEqual(started.argv, ["claude", "--restricted"]); assert.deepEqual(owner.startedArgv, started.argv); });
	it("ignores the superseded connection's disconnect callback during replacement", async () => { let lost!: (error: Error) => void, disconnected = 0; const original = { client: { async subscribe(filters: unknown, _listener: unknown, onDisconnect: (error: Error) => void) { assert.deepEqual(filters, [{ type: "pane.agent_status_changed", pane_id: "p" }, { type: "pane.closed" }, { type: "pane.moved" }]); lost = onDisconnect; return () => {}; } }, async close() { lost(new Error("superseded connection closed")); } }, replacement = { client: {}, async close() {} }, owner = new (HerdrPlacedRunOwner as unknown as new (...args: unknown[]) => HerdrPlacedRunOwner)(machine, "stale-disconnect", "/tmp/pi-subagents-herdr-stale", original); owner.owned = { workspaceId: "w", tabId: "t", paneId: "p" }; await owner.subscribe(() => {}, () => { disconnected++; }); await owner.replaceConnection({ connection: replacement as never, unsubscribe: () => {}, paneId: "p", state: "ready" }); assert.equal(disconnected, 0); assert.equal(owner.snapshot.connection, "connected"); });
	it("rejects an initial subscription lost after acknowledgement but before adoption", async () => { let starts = 0, stops = 0; const connection = { client: { async subscribe(_filters: unknown, _listener: unknown, lost: (error: Error) => void) { lost(new Error("post-ack loss")); return () => { stops++; }; } } }, owner = new (HerdrPlacedRunOwner as unknown as new (...args: unknown[]) => HerdrPlacedRunOwner)(machine, "initial-race", "/tmp/pi-subagents-herdr-race", connection); owner.owned = { workspaceId: "w", tabId: "t", paneId: "p" }; await assert.rejects(owner.subscribe(() => {}, () => { starts++; }), /post-ack loss/u); assert.equal(starts, 0); assert.equal(stops, 1); assert.equal(owner.snapshot.connection, "connected"); });
	it("never adopts a Pi reconnect candidate lost before subscribe returns", async () => { const identity: HerdrRunIdentity = { runId: "run_12345678", machineId: "m1", target: "remote", session: null, workspaceId: "w", tabId: "t", paneId: "p", terminalId: "term", agentName: "pi-r", nativeSessionId: "native", cwd: "/remote", runtimeDir: "/tmp/run" }; let connects = 0, closes = 0, replacements = 0; const fakeSession = { identity, evidenceCursor: 0, placementSnapshot: { connection: "unknown" }, host: herdrPaneHost, reconnect() {}, async replaceTransport() { replacements++; } } as never; const fakeBridge = () => ({ frames: [], failure: new Promise<never>(() => {}), listeners: { add(listener: (frame: unknown) => void) { listener({ type: "ready", configured: true, runId: identity.runId, nativeSessionId: identity.nativeSessionId, packageVersion, protocol: 1, evidenceCursor: 0, evidenceFloor: 0 }); }, delete() {} }, close() {} }) as never; const connect = async () => { connects++; return { endpoint: { session: null, protocol: 22, version: "0.9.0" }, client: { async call() { return { type: "session_snapshot", snapshot: { agents: [{ terminal_id: "term", pane_id: "p", agent_status: "idle" }] } }; }, async subscribe(_filters: unknown, _listener: unknown, lost: (error: Error) => void) { lost(new Error("post-ack Pi loss")); return () => {}; } }, async forwardRemoteSocket() { return { socketPath: "/unused", async close() {} }; }, async close() { closes++; } }; }; await assert.rejects(reconnectHerdrPiSession(fakeSession, { ...launch(true), machine: { ...machine, cwd: "/remote" } }, { connect: connect as never, discoverManifest: (() => ({ socketPath: "/remote/bridge", nativeSessionId: "native", packageVersion, protocol: 1 })) as never, createBridge: fakeBridge }), /post-ack Pi loss/u); assert.equal(replacements, 0); assert.equal(connects, 3); assert.equal(closes, 3); });
	it("closes each adopted transport resource once when disposal races replacement", async () => { const identity: HerdrRunIdentity = { runId: "run_12345678", machineId: "m1", target: "remote", session: null, workspaceId: "w", tabId: "t", paneId: "p", terminalId: "term", agentName: "pi-r", nativeSessionId: "native", cwd: "/remote", runtimeDir: "/tmp/run" }; let releaseOld!: () => void, oldCloseStarted!: () => void, connectionCloses = 0, bridgeForwardCloses = 0, bridgeCloses = 0, unsubscribes = 0, cleanupCalls = 0; const oldClosePending = new Promise<void>((resolve) => { releaseOld = resolve; }), oldCloseEntered = new Promise<void>((resolve) => { oldCloseStarted = resolve; }); const adoptedBridge = { adopt: () => [], close() { bridgeCloses++; } } as unknown as BridgeChannel; const connection = { async close() { connectionCloses++; } } as never; let cleanupPromise: Promise<void> | undefined; const owner = { identity, connection: { async close() {} }, unsubscribe: () => {}, snapshot: { connection: "connected", state: "ready", identity, revision: 0 }, async replaceConnection(input: { connection: typeof connection; unsubscribe: () => void }) { const old = this.connection; this.connection = input.connection; this.unsubscribe = input.unsubscribe; await old.close(); }, cleanup() { return cleanupPromise ??= (async () => { cleanupCalls++; this.unsubscribe(); await this.connection.close(); })(); } } as unknown as HerdrPlacedRunOwner; const session = new HerdrPiSession(owner, { close: async () => { oldCloseStarted(); await oldClosePending; } }, { adopt: () => [], close() {} } as unknown as BridgeChannel, undefined, undefined, runtime); const replacing = session.replaceTransport({ connection, bridgeForward: { async close() { bridgeForwardCloses++; } }, bridge: adoptedBridge, unsubscribe() { unsubscribes++; }, paneId: "p2", cursor: 0, state: "working" }); await oldCloseEntered; await session.dispose(); releaseOld(); await replacing; assert.deepEqual({ connectionCloses, bridgeForwardCloses, bridgeCloses, unsubscribes, cleanupCalls }, { connectionCloses: 1, bridgeForwardCloses: 1, bridgeCloses: 1, unsubscribes: 1, cleanupCalls: 1 }); });
	it("retries the identical start only after a transient rejection and fresh unoccupied pane proof", async () => { const methods: string[] = []; let starts = 0, now = 0; const connection = { client: { async call(method: string, params: unknown) { methods.push(method); if (method === "pane.get") return { type: "pane_info", pane: { pane_id: "pane", workspace_id: "w", tab_id: "t", agent: null, agent_session: null } }; if (++starts === 1) throw new Error("agent target pane pane is not an available shell"); assert.deepEqual(params, { name: "a", kind: "codex", pane_id: "pane", args: ["--sandbox", "read-only"], timeout_ms: 45_000 }); return { type: "agent_started", agent: { terminal_id: "term", pane_id: "pane" } }; } } }, owner = new (HerdrPlacedRunOwner as unknown as new (...args: unknown[]) => HerdrPlacedRunOwner)({ id: "m", target: "host", cwd: "/repo" }, "run", "/tmp/pi-subagents-herdr-owned", connection); owner.owned = { workspaceId: "w", tabId: "t", paneId: "pane" }; const result = await owner.start("codex", "a", ["--sandbox", "read-only"], { timeoutMs: 20, pollMs: 10, clock: { now: () => now, async wait(ms) { now += ms; } } }); assert.deepEqual(methods, ["agent.start", "pane.get", "agent.start"]); assert.equal(starts, 2); assert.deepEqual(result, { terminalId: "term", paneId: "pane", argv: ["codex", "--sandbox", "read-only"] }); });
	it("does not retry a non-transient start error", async () => { let calls = 0; const connection = { client: { async call() { calls++; throw new Error("permission denied"); } } }, owner = new (HerdrPlacedRunOwner as unknown as new (...args: unknown[]) => HerdrPlacedRunOwner)({ id: "m", target: "host", cwd: "/repo" }, "run", "/tmp/pi-subagents-herdr-owned", connection); owner.owned = { workspaceId: "w", tabId: "t", paneId: "pane" }; await assert.rejects(owner.start("codex", "a", []), /permission denied/u); assert.equal(calls, 1); });
	it("rejects pane drift or occupation after a transient start rejection", async () => { for (const pane of [{ pane_id: "other", workspace_id: "w", tab_id: "t", agent: null }, { pane_id: "pane", workspace_id: "w", tab_id: "t", agent: "other" }]) { let starts = 0; const connection = { client: { async call(method: string) { if (method === "pane.get") return { type: "pane_info", pane }; starts++; throw new Error("is not an available shell"); } } }, owner = new (HerdrPlacedRunOwner as unknown as new (...args: unknown[]) => HerdrPlacedRunOwner)({ id: "m", target: "host", cwd: "/repo" }, "run", "/tmp/pi-subagents-herdr-owned", connection); owner.owned = { workspaceId: "w", tabId: "t", paneId: "pane" }; await assert.rejects(owner.start("codex", "a", []), /identity changed|became occupied/u); assert.equal(starts, 1); } });
	it("deadline rejection leaves ownership unset and cleanup closes the unoccupied pane", async () => { let starts = 0, closes = 0, now = 0, removals = 0; const connection = { client: { async call(method: string) { if (method === "agent.start") { starts++; throw new Error("is not an available shell"); } if (method === "pane.get") return { type: "pane_info", pane: { pane_id: "pane", workspace_id: "w", tab_id: "t", agent: null, agent_session: null } }; if (method === "session.snapshot") return { type: "session_snapshot", snapshot: { agents: [] } }; if (method === "pane.close") { closes++; return {}; } throw new Error(method); } }, async close() {} }, owner = new (HerdrPlacedRunOwner as unknown as new (...args: unknown[]) => HerdrPlacedRunOwner)({ id: "m", target: "host", cwd: "/repo" }, "run", "/tmp/pi-subagents-herdr-owned", connection, { shellCommand: () => "", run: () => { removals++; return { status: 0, stdout: "", stderr: "" }; } }); owner.owned = { workspaceId: "w", tabId: "t", paneId: "pane" }; await assert.rejects(owner.start("codex", "a", [], { timeoutMs: 20, pollMs: 10, clock: { now: () => now, async wait(ms) { now += ms; } } }), /startup deadline/u); assert.equal(starts, 3); assert.equal(owner.agentName, undefined); await owner.cleanup(true); assert.equal(closes, 1); assert.equal(removals, 1); });
	it("retries a prompt Herdr refuses because the started agent's name is not registered yet", async () => { const identity = { agentName: "pi-a" } as HerdrRunIdentity; let now = 0; const calls: unknown[] = []; const connection = { client: { async call(method: string, params: unknown) { calls.push([method, params]); if (calls.length === 1) throw new Error("pi-a is not an active named agent"); return {}; } } } as never; await herdrPaneHost.prompt(connection, identity, "/pi-subagents-bridge r1", { clock: { now: () => now, async wait(ms) { now += ms; } } }); assert.deepEqual(calls, [["agent.prompt", { target: "pi-a", text: "/pi-subagents-bridge r1" }], ["agent.wait", { target: "pi-a", until: ["idle", "done"], timeout_ms: 20_000 }], ["agent.prompt", { target: "pi-a", text: "/pi-subagents-bridge r1" }]]); });
	it("does not retry any other prompt error", async () => { let calls = 0; const connection = { client: { async call() { calls++; throw new Error("permission denied"); } } } as never; await assert.rejects(herdrPaneHost.prompt(connection, { agentName: "pi-a" } as HerdrRunIdentity, "x"), /permission denied/u); assert.equal(calls, 1); });
	it("gives up on an unregistered agent name at the prompt deadline", async () => { for (const waitFails of [true, false]) { let now = 0, calls = 0; const connection = { client: { async call(method: string) { if (method === "agent.wait") { if (waitFails) throw new Error("agent target pi-a not found"); return {}; } if (++calls > 10) throw new Error("prompt retried without pausing"); throw new Error("pi-a is not an active named agent"); } } } as never; await assert.rejects(herdrPaneHost.prompt(connection, { agentName: "pi-a" } as HerdrRunIdentity, "x", { timeoutMs: 300, pollMs: 100, clock: { now: () => now, async wait(ms) { now += ms; } } }), /not an active named agent/u); assert.equal(calls, 4); } });
	it("does not resend a refused task prompt after the run is aborted during the retry wait", async () => {
		const identity = { agentName: "pi-a", nativeSessionId: "native" } as HerdrRunIdentity; const sent: string[] = []; let now = 0, session!: HerdrPiSession;
		const connection = { client: { async call(method: string, params: { text: string }) { if (method === "agent.wait") throw new Error("agent target pi-a not found"); sent.push(params.text); if (sent.length === 1) throw new Error("pi-a is not an active named agent"); if (sent.length > 2) throw new Error("task prompt resent after abort"); return {}; } } };
		const clock = { now: () => now, async wait(ms: number) { now += ms; await session.abort(); } };
		const host = { ...herdrPaneHost, prompt: (c: never, i: HerdrRunIdentity, text: string, options?: object) => herdrPaneHost.prompt(c, i, text, { ...options, clock }) };
		const bridge = { failure: new Promise<never>(() => {}), failed: false, adopt: () => [], prepare: async () => ({}), close() {} } as unknown as BridgeChannel;
		session = new HerdrPiSession({ identity, connection, host, async cleanup() {} } as unknown as HerdrPlacedRunOwner, { async close() {} }, bridge, undefined, undefined, runtime);
		await assert.rejects(session.prompt("task"), /not sent because the run was stopped/u);
		assert.equal(sent.length, 2);
		assert.notEqual(sent[1], sent[0]);
	});

	it("resolves agent instructions, skills, memory, and refinements from a distinct remote fixture", () => {
		const remote = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-remote-resources-")); fs.mkdirSync(path.join(remote, ".git"));
		fs.mkdirSync(path.join(remote, ".pi", "agents"), { recursive: true }); fs.writeFileSync(path.join(remote, ".pi", "agents", "remote-worker.md"), "---\nname: remote-worker\ndescription: Remote\ntools: read\nskills:\n  - remote-skill\nmemory: { scope: project, path: remote-worker }\ninheritProjectContext: true\ninheritGlobalContext: false\ninheritSkills: true\n---\nREMOTE_AGENT_INSTRUCTIONS\n");
		fs.mkdirSync(path.join(remote, ".pi", "skills", "remote-skill"), { recursive: true }); fs.writeFileSync(path.join(remote, ".pi", "skills", "remote-skill", "SKILL.md"), "---\ndescription: REMOTE_SKILL_DESCRIPTION\n---\nREMOTE_SKILL_CONTENT\n");
		fs.mkdirSync(path.join(remote, ".pi", "agent-memory", "remote-worker"), { recursive: true }); fs.writeFileSync(path.join(remote, ".pi", "agent-memory", "remote-worker", "MEMORY.md"), "REMOTE_MEMORY_CONTENT\n");
		const refinement = path.join(remote, ".pi", "subagents", "refinements", "remote-worker.md"); fs.mkdirSync(path.dirname(refinement), { recursive: true }); fs.writeFileSync(refinement, `<!-- pi-subagents-refinement:v1\n${JSON.stringify({ agent: "remote-worker", revision: 1, updatedAt: new Date().toISOString(), base: { source: "project", filePath: ".pi/agents/remote-worker.md", systemPromptSha256: "abc" }, evidence: {} })}\n-->\n\n\`\`\`pi-subagents-refinement-current\nREMOTE_REFINEMENT_CONTENT\n\`\`\`\n\n\`\`\`pi-subagents-refinement-snapshots-json\n[]\n\`\`\`\n`);
		try { const resolved = resolveRemoteHerdrResources(remote, { agent: "remote-worker" }); assert.match(resolved.systemPrompt, /REMOTE_AGENT_INSTRUCTIONS/u); assert.match(resolved.systemPrompt, /REMOTE_SKILL_DESCRIPTION/u); assert.match(resolved.systemPrompt, /REMOTE_MEMORY_CONTENT/u); assert.match(resolved.systemPrompt, /REMOTE_REFINEMENT_CONTENT/u); assert.doesNotMatch(resolved.systemPrompt, /LOCAL_/u); assert.throws(() => resolveRemoteHerdrResources(remote, { agent: "remote-worker", skills: ["missing"] }), /Remote Pi skills not found/u); }
		finally { fs.rmSync(remote, { recursive: true, force: true }); }
	});

	it("uses remote defaults for omitted tools and intersects wider remote tools with the caller ceiling", () => {
		const remote = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-tools-")); fs.mkdirSync(path.join(remote, ".git")); fs.mkdirSync(path.join(remote, ".pi", "agents"), { recursive: true });
		fs.writeFileSync(path.join(remote, ".pi", "agents", "defaults.md"), "---\nname: defaults\ndescription: defaults\ndefaultReads: remote-only.md\ninheritProjectContext: true\ninheritGlobalContext: true\ninheritSkills: true\n---\nDefaults\n");
		fs.writeFileSync(path.join(remote, "remote-only.md"), "remote context\n");
		fs.writeFileSync(path.join(remote, ".pi", "agents", "wide.md"), "---\nname: wide\ndescription: wide\ntools: read, bash\ninheritProjectContext: true\ninheritGlobalContext: true\ninheritSkills: true\n---\nWide\n");
		try { const defaults = resolveRemoteHerdrResources(remote, { agent: "defaults", toolCeiling: ["read"] }, ["read", "bash"]); assert.deepEqual(defaults.tools, ["read"]); assert.ok(defaults.systemPrompt.includes(`[Read from: ${path.join(remote, "remote-only.md")}]`)); assert.doesNotMatch(resolveRemoteHerdrResources(remote, { agent: "defaults", reads: false }, ["read"]).systemPrompt, /remote-only\.md/u); assert.deepEqual(resolveRemoteHerdrResources(remote, { agent: "wide", toolCeiling: ["read"] }, ["read", "bash"]).tools, ["read"]); } finally { fs.rmSync(remote, { recursive: true, force: true }); }
	});

	it("resolves a remote agent by its exact name before another agent's alias", () => {
		const remote = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-alias-")); fs.mkdirSync(path.join(remote, ".git")); fs.mkdirSync(path.join(remote, ".pi", "agents"), { recursive: true });
		fs.writeFileSync(path.join(remote, ".pi", "agents", "coder.md"), "---\nname: coder\ndescription: exact\n---\nEXACT\n");
		fs.writeFileSync(path.join(remote, ".pi", "agents", "other.md"), "---\nname: other\ndescription: other\naliases: coder\n---\nOTHER\n");
		fs.writeFileSync(path.join(remote, ".pi", "agents", "dup-a.md"), "---\nname: dup-a\ndescription: dup a\naliases: dup\n---\nA\n");
		fs.writeFileSync(path.join(remote, ".pi", "agents", "dup-b.md"), "---\nname: dup-b\ndescription: dup b\naliases: dup\n---\nB\n");
		try { const resolved = resolveRemoteHerdrResources(remote, { agent: "coder" }, ["read"]); assert.equal(resolved.agent, "coder"); assert.match(resolved.systemPrompt, /EXACT/u); assert.doesNotMatch(resolved.systemPrompt, /OTHER/u); assert.throws(() => resolveRemoteHerdrResources(remote, { agent: "dup" }, ["read"]), /not found unambiguously/u); } finally { fs.rmSync(remote, { recursive: true, force: true }); }
	});

	it("blocks a malformed preferred project agent with one configured scan root", () => {
		const remote = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-scan-priority-"));
		fs.mkdirSync(path.join(remote, ".git"));
		fs.mkdirSync(path.join(remote, ".pi", "agents"), { recursive: true });
		fs.mkdirSync(path.join(remote, ".agents"), { recursive: true });
		const scanRoot = path.join(remote, "scan-a");
		fs.mkdirSync(scanRoot);
		fs.writeFileSync(path.join(remote, ".pi", "settings.json"), JSON.stringify({ subagents: { agentScanDirs: [scanRoot] } }));
		fs.writeFileSync(path.join(remote, ".agents", "reviewer.md"), "---\nname: reviewer\ndescription: Valid legacy reviewer\n---\nVALID_LEGACY_REVIEWER\n");
		fs.writeFileSync(path.join(remote, ".pi", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Broken preferred reviewer\nrunner:\n  type: unknown\n---\nBROKEN_PREFERRED_REVIEWER\n");
		try {
			assert.throws(
				() => resolveRemoteHerdrResources(remote, { agent: "reviewer" }, ["read"]),
				/Agent 'reviewer' has invalid configuration: Agent 'reviewer' has invalid runner\.type/u,
			);
		} finally { fs.rmSync(remote, { recursive: true, force: true }); }
	});

	it("keeps a valid preferred project agent over a malformed legacy agent with two configured scan roots", () => {
		const remote = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-scan-priority-"));
		fs.mkdirSync(path.join(remote, ".git"));
		fs.mkdirSync(path.join(remote, ".pi", "agents"), { recursive: true });
		fs.mkdirSync(path.join(remote, ".agents"), { recursive: true });
		const scanRoots = [path.join(remote, "scan-a"), path.join(remote, "scan-b")];
		for (const scanRoot of scanRoots) fs.mkdirSync(scanRoot);
		fs.writeFileSync(path.join(remote, ".pi", "settings.json"), JSON.stringify({ subagents: { agentScanDirs: scanRoots } }));
		fs.writeFileSync(path.join(remote, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: Valid preferred worker\n---\nVALID_PREFERRED_WORKER\n");
		fs.writeFileSync(path.join(remote, ".agents", "worker.md"), "---\nname: worker\ndescription: Broken legacy worker\nrunner:\n  type: unknown\n---\nBROKEN_LEGACY_WORKER\n");
		try {
			const resolved = resolveRemoteHerdrResources(remote, { agent: "worker" }, ["read"]);
			assert.equal(resolved.agent, "worker");
			assert.match(resolved.systemPrompt, /VALID_PREFERRED_WORKER/u);
			assert.doesNotMatch(resolved.systemPrompt, /BROKEN_/u);
		} finally { fs.rmSync(remote, { recursive: true, force: true }); }
	});

	it("rejects Pi tool modifier entries in the remote agent's tools instead of filtering or activating them", () => {
		const remote = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-modifiers-")); fs.mkdirSync(path.join(remote, ".git")); fs.mkdirSync(path.join(remote, ".pi", "agents"), { recursive: true });
		fs.writeFileSync(path.join(remote, ".pi", "agents", "modifier.md"), "---\nname: modifier\ndescription: modifier\ntools: read, +codemode\n---\nModifier\n");
		const rejected = { message: /^Agent 'modifier' lists Pi tool modifier entry in `tools`: \+codemode\. .*use `excludeTools` to drop one\.$/u };
		try { assert.throws(() => resolveRemoteHerdrResources(remote, { agent: "modifier", toolCeiling: ["read"] }, ["read", "bash"]), rejected); assert.throws(() => resolveRemoteHerdrResources(remote, { agent: "modifier" }, ["read", "bash"]), rejected); } finally { fs.rmSync(remote, { recursive: true, force: true }); }
	});

	it("admits a placed agent's subagentOnlyExtensions only when the machine's settings load the package's extensions in full", () => {
		const remote = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-packages-")); fs.mkdirSync(path.join(remote, ".git")); fs.mkdirSync(path.join(remote, ".pi", "agents"), { recursive: true });
		fs.writeFileSync(path.join(remote, ".pi", "agents", "lens-worker.md"), "---\nname: lens-worker\ndescription: lens\ntools: read\nsubagentOnlyExtensions: npm:pi-lens\n---\nLens\n");
		fs.writeFileSync(path.join(remote, ".pi", "agents", "git-worker.md"), "---\nname: git-worker\ndescription: git\ntools: read\nsubagentOnlyExtensions: git:github.com/a/b\n---\nGit\n");
		const projectSettings = path.join(remote, ".pi", "settings.json"), userSettings = path.join(getAgentDir(), "settings.json"), savedUser = fs.existsSync(userSettings) ? fs.readFileSync(userSettings, "utf8") : undefined;
		const missing = /Remote agent '(?:lens|git)-worker' lists subagentOnlyExtensions this machine does not load as packages: (?:npm:pi-lens|git:github\.com\/a\/b)\. Install them on the machine/u;
		const unreadable = /settings\.json lists the package .*, which this check cannot compare with certainty\. Write it as npm:<name>\[@<version>\], git:<host>\/<owner>\/<repo>\[@<ref>\] or https:\/\/<host>\/<owner>\/<repo> there/u;
		const lens = (extra: Record<string, unknown> = {}) => ({ source: "npm:pi-lens", ...extra });
		// [case, project packages, user packages, outcome]; the agent is lens-worker (npm:pi-lens), the project is trusted and Pi starts in the fixture root unless the case says otherwise.
		const cases: [string, unknown[] | undefined, unknown[] | undefined, "admitted" | "refused" | "unreadable", { trusted?: boolean; cwd?: string; agent?: string }?][] = [
			["project string with a version", ["npm:pi-lens@1.2.3"], undefined, "admitted"],
			["project object without filters", [lens()], undefined, "admitted"],
			["user string only", undefined, ["npm:pi-lens"], "admitted"],
			["project autoload:false over a user string", [lens({ autoload: false })], ["npm:pi-lens"], "admitted"],
			["project autoload:false with extensions [] over a user string", [lens({ autoload: false, extensions: [] })], ["npm:pi-lens"], "admitted"],
			["project string over a user extensions []", ["npm:pi-lens"], [lens({ extensions: [] })], "admitted"],
			["no entry", [], undefined, "refused"],
			["extensions []", [lens({ extensions: [] })], undefined, "refused"],
			["extensions with an exclusion", [lens({ extensions: ["!extensions/lens.ts"] })], undefined, "refused"],
			["project extensions [] over a user string", [lens({ extensions: [] })], ["npm:pi-lens"], "refused"],
			["project autoload:false delta excluding a file over a user string", [lens({ autoload: false, extensions: ["-extensions/lens.ts"] })], ["npm:pi-lens"], "refused"],
			["user autoload:false", undefined, [lens({ autoload: false })], "refused"],
			["user autoload:false with only skills", undefined, [lens({ autoload: false, skills: ["review"] })], "refused"],
			["project autoload:false with no user entry", [lens({ autoload: false })], undefined, "refused"],
			["project autoload:false over a user extensions []", [lens({ autoload: false })], [lens({ extensions: [] })], "refused"],
			["user extensions [] listed before a user string", undefined, [lens({ extensions: [] }), "npm:pi-lens"], "refused"],
			["project string in an untrusted project", ["npm:pi-lens"], undefined, "refused", { trusted: false }],
			["project string in a parent directory's settings", ["npm:pi-lens"], undefined, "refused", { cwd: "sub" }],
			["git agent, user git string with a ref", undefined, ["git:github.com/a/b@v1"], "admitted", { agent: "git-worker" }],
			["git agent, user https string", undefined, ["https://github.com/a/b.git"], "admitted", { agent: "git-worker" }],
			["git agent, project https extensions [] over a user git string", [{ source: "https://github.com/a/b", extensions: [] }], ["git:github.com/a/b"], "refused", { agent: "git-worker" }],
			["local paths next to a user string", undefined, ["./local-ext", "~/other-ext", "/abs/ext", "npm:pi-lens"], "admitted"],
			// A Windows absolute path carries a colon (the drive letter), so it must not be read as a scheme source.
			["windows drive path next to a user string", undefined, ["F:/github/ext", "C:\\ext", "npm:pi-lens"], "admitted"],
			["an unreadable source in an untrusted project", [" npm:pi-lens"], ["npm:pi-lens"], "admitted", { trusted: false }],
			// Pi reads each of these sources as a different package than a plain reading would, or as the same package under another spelling.
			["user ' npm:pi-lens' with a leading space", undefined, [" npm:pi-lens"], "unreadable"],
			["user ssh:// extensions [] before a user git string", undefined, [{ source: "ssh://git@github.com/a/b", extensions: [] }, "git:github.com/a/b"], "unreadable", { agent: "git-worker" }],
			["project ssh:// extensions [] over a user git string", [{ source: "ssh://git@github.com/a/b", extensions: [] }], ["git:github.com/a/b"], "unreadable", { agent: "git-worker" }],
			["project git:a/b extensions [] over a user https string", [{ source: "git:a/b", extensions: [] }], ["https://github.com/a/b"], "unreadable", { agent: "git-worker" }],
			["user upper-case host extensions [] before a user git string", undefined, [{ source: "git:GitHub.com/a/b", extensions: [] }, "git:github.com/a/b"], "unreadable", { agent: "git-worker" }],
		];
		fs.mkdirSync(path.join(remote, "sub"));
		try {
			const outcomes = cases.map(([name, project, user, , options]) => {
				fs.rmSync(projectSettings, { force: true }); if (project) fs.writeFileSync(projectSettings, JSON.stringify({ packages: project }));
				fs.mkdirSync(path.dirname(userSettings), { recursive: true }); fs.writeFileSync(userSettings, JSON.stringify(user ? { packages: user } : {}));
				try { resolveRemoteHerdrResources(options?.cwd ? path.join(remote, options.cwd) : remote, { agent: options?.agent ?? "lens-worker" }, ["read"], options?.trusted ?? true); return [name, "admitted"]; } catch (error) { if (missing.test(String(error))) return [name, "refused"]; assert.match(String(error), unreadable); return [name, "unreadable"]; }
			});
			assert.deepEqual(outcomes, cases.map(([name, , , outcome]) => [name, outcome]));
		} finally { fs.rmSync(remote, { recursive: true, force: true }); if (savedUser === undefined) fs.rmSync(userSettings, { force: true }); else fs.writeFileSync(userSettings, savedUser); }
	});

	it("counts the machine's project packages for a placed child only when the machine's Pi trusts the project", { skip: process.platform === "win32" }, async () => {
		const project = fs.mkdtempSync(path.join(os.tmpdir(), "pct-")); fs.mkdirSync(path.join(project, ".git")); fs.mkdirSync(path.join(project, ".pi", "agents"), { recursive: true });
		fs.writeFileSync(path.join(project, ".pi", "agents", "lens-worker.md"), "---\nname: lens-worker\ndescription: lens\ntools: read\nsubagentOnlyExtensions: npm:pi-lens\n---\nLens\n"); fs.writeFileSync(path.join(project, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:pi-lens"] }));
		const old = { cwd: process.cwd(), mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV] };
		// The bridge resolves the agent and the settings in the cwd the machine's Pi started in.
		const configure = async (runId: string, trusted: boolean) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pct-run-")); process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = runId; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir; const handlers = new Map<string, Function>(); let bridge: BridgeChannel | undefined;
			const pi = { registerTool() {}, registerCommand() {}, on(name: string, handler: Function) { handlers.set(name, handler); }, getActiveTools: () => ["read"], setActiveTools() {} };
			try {
				registerHerdrPiBridge(pi as never); handlers.get("session_start")?.({}, { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, isIdle: () => true, hasPendingMessages: () => false, isProjectTrusted: () => trusted, ui: { notify() {} } });
				bridge = new BridgeChannel(path.join(dir, "bridge.sock"), runId);
				return await Promise.race([bridge.configure({ agent: "lens-worker", toolCeiling: ["read"] }), bridge.failure]).then((frame) => `configured ${String(frame.agent)}`, (error: Error) => error.message);
			} finally { bridge?.close(); handlers.get("session_shutdown")?.(); fs.rmSync(dir, { recursive: true, force: true }); }
		};
		try {
			process.chdir(project);
			assert.equal(await configure("run_trusted01", true), "configured lens-worker");
			assert.match(await configure("run_untrust01", false), /does not load as packages: npm:pi-lens\./u);
		} finally { process.chdir(old.cwd); old.mode === undefined ? delete process.env[HERDR_PI_MODE_ENV] : process.env[HERDR_PI_MODE_ENV] = old.mode; old.run === undefined ? delete process.env[HERDR_PI_RUN_ENV] : process.env[HERDR_PI_RUN_ENV] = old.run; old.dir === undefined ? delete process.env[HERDR_PI_RUNTIME_DIR_ENV] : process.env[HERDR_PI_RUNTIME_DIR_ENV] = old.dir; fs.rmSync(project, { recursive: true, force: true }); }
	});

	it("preserves canonical contact_supervisor progress and structured-interview semantics", { skip: process.platform === "win32" }, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-supervisor-")); const old = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV] }; process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = "run_supervisor1"; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir; const handlers = new Map<string, Function>(); let tool: any; let command: any; let socket: net.Socket | undefined;
		// The active tool set lives on the Pi API; the event context does not carry it.
		let activeTools = ["read", "bash"]; const pi = { registerTool(value: unknown) { tool = value; }, registerCommand(_name: string, value: unknown) { command = value; }, on(name: string, handler: Function) { handlers.set(name, handler); }, getActiveTools: () => [...activeTools], setActiveTools(value: string[]) { activeTools = [...value]; } };
		try { registerHerdrPiBridge(pi as never); const ctx = { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, model: { provider: "p", id: "m" }, isIdle: () => true, hasPendingMessages: () => false }; handlers.get("session_start")?.({}, ctx); socket = net.createConnection(path.join(dir, "bridge.sock")); const decoder = new HerdrPiFrameDecoder(); const frames: any[] = []; socket.on("data", (chunk) => frames.push(...decoder.push(chunk))); await new Promise<void>((resolve) => socket!.once("connect", resolve)); socket.write(encodeHerdrPiFrame({ protocol: 1, runId: "run_supervisor1", type: "configure", requestId: "cfg", resources: { agent: "worker", toolCeiling: ["read"] } })); await new Promise((resolve) => setTimeout(resolve, 30)); assert.deepEqual(frames.find((frame) => frame.type === "ready")?.tools, ["read", "bash"]); assert.deepEqual(frames.find((frame) => frame.type === "configured")?.tools, ["read"]);
			const progressPromise = tool.execute("tc1", { reason: "progress_update", message: "halfway" }); await new Promise((resolve) => setTimeout(resolve, 10)); const progressRequest = frames.find((frame) => frame.type === "supervisor-request" && frame.reason === "progress_update"); assert.equal(progressRequest?.expectsReply, false); socket.write(encodeHerdrPiFrame({ protocol: 1, runId: "run_supervisor1", type: "supervisor-delivered", requestId: progressRequest.requestId })); const progress = await progressPromise; assert.equal(progress.details.delivered, true);
			const interviewPromise = tool.execute("tc2", { reason: "interview_request", interview: { title: "Choose", questions: [{ id: "x" }] } }); await new Promise((resolve) => setTimeout(resolve, 10)); const request = frames.find((frame) => frame.type === "supervisor-request" && frame.reason === "interview_request"); assert.deepEqual(request.interview, { title: "Choose", questions: [{ id: "x" }] }); socket.write(encodeHerdrPiFrame({ protocol: 1, runId: "run_supervisor1", type: "prepare", requestId: "reply_1", operation: "supervisor-reply", supervisorId: request.requestId, text: '{"x":"yes"}' })); await new Promise((resolve) => setTimeout(resolve, 10)); await command.handler("reply_1", ctx); const interview = await interviewPromise; assert.deepEqual(interview.details.structuredReply, { x: "yes" }); socket.destroy(); handlers.get("session_shutdown")?.(); }
		finally { socket?.destroy(); handlers.get("session_shutdown")?.(); old.mode === undefined ? delete process.env[HERDR_PI_MODE_ENV] : process.env[HERDR_PI_MODE_ENV] = old.mode; old.run === undefined ? delete process.env[HERDR_PI_RUN_ENV] : process.env[HERDR_PI_RUN_ENV] = old.run; old.dir === undefined ? delete process.env[HERDR_PI_RUNTIME_DIR_ENV] : process.env[HERDR_PI_RUNTIME_DIR_ENV] = old.dir; fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("stops the placed child's turn on an abort request", { skip: process.platform === "win32" }, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-abort-")); const old = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV] }; process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = "run_abort0001"; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir; const handlers = new Map<string, Function>(); let command: any; let socket: net.Socket | undefined; let aborts = 0;
		// Pi's extension API has no abort(); only the command context does.
		const pi = { registerTool() {}, registerCommand(_name: string, value: unknown) { command = value; }, on(name: string, handler: Function) { handlers.set(name, handler); }, getActiveTools: () => ["read"], setActiveTools() {} };
		try { registerHerdrPiBridge(pi as never); const ctx = { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, isIdle: () => false, hasPendingMessages: () => false, abort: () => { aborts++; } }; handlers.get("session_start")?.({}, ctx); socket = net.createConnection(path.join(dir, "bridge.sock")); const decoder = new HerdrPiFrameDecoder(); const frames: any[] = []; socket.on("data", (chunk) => frames.push(...decoder.push(chunk))); await new Promise<void>((resolve) => socket!.once("connect", resolve));
			socket.write(encodeHerdrPiFrame({ protocol: 1, runId: "run_abort0001", type: "configure", requestId: "cfg", resources: { agent: "worker", toolCeiling: ["read"] } })); socket.write(encodeHerdrPiFrame({ protocol: 1, runId: "run_abort0001", type: "prepare", requestId: "abort_1", operation: "abort" })); await new Promise((resolve) => setTimeout(resolve, 30));
			await command.handler("abort_1", ctx); await new Promise((resolve) => setTimeout(resolve, 10)); assert.equal(aborts, 1); assert.ok(frames.some((frame) => frame.type === "control-ack" && frame.requestId === "abort_1" && frame.operation === "abort")); }
		finally { socket?.destroy(); handlers.get("session_shutdown")?.(); old.mode === undefined ? delete process.env[HERDR_PI_MODE_ENV] : process.env[HERDR_PI_MODE_ENV] = old.mode; old.run === undefined ? delete process.env[HERDR_PI_RUN_ENV] : process.env[HERDR_PI_RUN_ENV] = old.run; old.dir === undefined ? delete process.env[HERDR_PI_RUNTIME_DIR_ENV] : process.env[HERDR_PI_RUNTIME_DIR_ENV] = old.dir; fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("gives a placed reviewer its watchdog_diff tool and names tools Pi could not activate without crashing", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-tools-")); const old = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV] }; process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = "run_toolset01"; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir; const handlers = new Map<string, Function>(); const sockets: net.Socket[] = []; const notices: string[] = [];
		// Like Pi, setActiveTools ignores names no extension registered.
		const registered = new Set(["read", "bash", "contact_supervisor"]); let activeTools = ["read", "bash"]; const pi = { registerTool(value: { name: string }) { registered.add(value.name); }, registerCommand() {}, on(name: string, handler: Function) { handlers.set(name, handler); }, getAllTools: () => [...registered].map((name) => ({ name })), getActiveTools: () => [...activeTools], setActiveTools(value: string[]) { activeTools = value.filter((name) => registered.has(name)); } };
		const configure = async (toolCeiling: string[]) => { const socket = net.createConnection(path.join(dir, "bridge.sock")); sockets.push(socket); const decoder = new HerdrPiFrameDecoder(); const frames: any[] = []; socket.on("data", (chunk) => frames.push(...decoder.push(chunk))); socket.on("error", () => {}); await new Promise<void>((resolve) => socket.once("connect", resolve)); socket.write(encodeHerdrPiFrame({ protocol: 1, runId: "run_toolset01", type: "configure", requestId: "cfg", resources: { agent: "reviewer", toolCeiling } })); await new Promise((resolve) => setTimeout(resolve, 50)); return frames.find((frame) => frame.type === "configured"); };
		try { registerHerdrPiBridge(pi as never); handlers.get("session_start")?.({}, { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, isIdle: () => true, hasPendingMessages: () => false, ui: { notify: (message: string) => notices.push(message) } });
			assert.equal(await configure(["read", "grep"]), undefined); assert.deepEqual(notices, ["pi-subagents bridge: Remote Pi did not apply the resolved active-tool set exactly (not available: grep)."]);
			assert.deepEqual((await configure(["read", "watchdog_diff"]))?.tools, ["read", "watchdog_diff"]); }
		finally { for (const socket of sockets) socket.destroy(); handlers.get("session_shutdown")?.(); old.mode === undefined ? delete process.env[HERDR_PI_MODE_ENV] : process.env[HERDR_PI_MODE_ENV] = old.mode; old.run === undefined ? delete process.env[HERDR_PI_RUN_ENV] : process.env[HERDR_PI_RUN_ENV] = old.run; old.dir === undefined ? delete process.env[HERDR_PI_RUNTIME_DIR_ENV] : process.env[HERDR_PI_RUNTIME_DIR_ENV] = old.dir; fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("gives a placed child the parent's acceptance instructions in its system prompt", async () => {
		let placedLaunch: ChildSessionLaunch | undefined;
		const factory: ChildSessionFactory = { async create(value) { placedLaunch = value; const listeners = new Set<(event: any) => void>(); return { ...child, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }, async prompt() { const message = { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } }; for (const listener of listeners) listener({ type: "message_end", message }); for (const listener of listeners) listener({ type: "agent_settled" }); } }; }, async dispose() {} };
		await runSync(process.cwd(), [makeAgent("worker")], "worker", "inspect", { machine: { ...machine, cwd: os.tmpdir() }, cwd: os.tmpdir(), childSessionFactory: factory });
		const resources = serializeHerdrPiLaunch(placedLaunch!).resources;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pha-")); const old = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV] }; process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = "run_accept001"; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir; const handlers = new Map<string, Function>(); let socket: net.Socket | undefined;
		let activeTools = ["read", "bash"]; const pi = { registerTool() {}, registerCommand() {}, on(name: string, handler: Function) { handlers.set(name, handler); }, getAllTools: () => activeTools.map((name) => ({ name })), getActiveTools: () => [...activeTools], setActiveTools(value: string[]) { activeTools = [...value]; }, getThinkingLevel: () => "low" };
		try {
			registerHerdrPiBridge(pi as never); handlers.get("session_start")?.({}, { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, isIdle: () => true, hasPendingMessages: () => false });
			socket = net.createConnection(path.join(dir, "bridge.sock")); const decoder = new HerdrPiFrameDecoder(); const frames: any[] = []; socket.on("data", (chunk) => frames.push(...decoder.push(chunk))); await new Promise<void>((resolve) => socket!.once("connect", resolve));
			socket.write(encodeHerdrPiFrame({ protocol: 1, runId: "run_accept001", type: "configure", requestId: "cfg", resources: { ...resources, toolCeiling: ["read"] } })); await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(frames.find((frame) => frame.type === "configured")?.thinkingLevel, "low");
			const prompt = (handlers.get("before_agent_start")?.({ systemPrompt: "BASE" }) as { systemPrompt: string }).systemPrompt;
			assert.match(prompt, /## Acceptance Contract\nAcceptance level: attested/u);
			assert.match(prompt, /```acceptance-report/u);
		} finally { socket?.destroy(); handlers.get("session_shutdown")?.(); old.mode === undefined ? delete process.env[HERDR_PI_MODE_ENV] : process.env[HERDR_PI_MODE_ENV] = old.mode; old.run === undefined ? delete process.env[HERDR_PI_RUN_ENV] : process.env[HERDR_PI_RUN_ENV] = old.run; old.dir === undefined ? delete process.env[HERDR_PI_RUNTIME_DIR_ENV] : process.env[HERDR_PI_RUNTIME_DIR_ENV] = old.dir; fs.rmSync(dir, { recursive: true, force: true }); }
	});

	for (const reason of ["need_decision", "interview_request", "successful_reply", "ask_after_idle_channel_cleanup", "unanswered_after_renewal", "timeout_reply_write_fails", "answered_then_left_behind"] as const) {
		const title = reason === "unanswered_after_renewal" ? "times out an unanswered placed ask at its renewed deadline, as a local child does"
			: reason === "timeout_reply_write_fails" ? "keeps a placed ask open while its timeout reply can't be written, and times it out once it can"
			: reason === "answered_then_left_behind" ? "refuses a second answer to a placed ask whose reply was delivered, even when its request file is left behind"
			: `preserves ${reason} through the shared Herdr/Rex supervisor file relay and bridge`;
		it(title, { timeout: 10_000 }, async () => {
			// Short prefix: the bridge socket lives under this dir, and macOS caps Unix socket paths at 104 bytes.
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "psr-"));
			const bridgeDir = path.join(dir, "bridge"), supervisorDir = path.join(dir, "supervisor");
			fs.mkdirSync(bridgeDir);
			fs.mkdirSync(path.join(supervisorDir, "requests"), { recursive: true });
			fs.mkdirSync(path.join(supervisorDir, "replies"));
			const saved = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV], askTimeout: process.env.PI_INTERCOM_ASK_TIMEOUT_MS };
			if (reason === "unanswered_after_renewal" || reason === "timeout_reply_write_fails") process.env.PI_INTERCOM_ASK_TIMEOUT_MS = "400";
			const runId = "run_relay123";
			process.env[HERDR_PI_MODE_ENV] = "1";
			process.env[HERDR_PI_RUN_ENV] = runId;
			process.env[HERDR_PI_RUNTIME_DIR_ENV] = bridgeDir;
			const handlers = new Map<string, Function>();
			let tool: any, command: any, session: HerdrPiSession | undefined, bridge: BridgeChannel | undefined;
			const pi = { registerTool(value: unknown) { tool = value; }, registerCommand(_name: string, value: unknown) { command = value; }, on(name: string, handler: Function) { handlers.set(name, handler); }, getActiveTools: () => ["read"], setActiveTools() {} };
			try {
				registerHerdrPiBridge(pi as never);
				const ctx = { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, model: { provider: "p", id: "m" }, isIdle: () => true, hasPendingMessages: () => false };
				handlers.get("session_start")?.({}, ctx);
				bridge = new BridgeChannel(path.join(bridgeDir, "bridge.sock"), runId);
				await bridge.configure({ agent: "worker", toolCeiling: ["read"] });
				const identity: HerdrRunIdentity = { runId, machineId: "m1", target: "remote", session: null, workspaceId: "w", tabId: "t", paneId: "p", terminalId: "term", agentName: "pi-relay", nativeSessionId: "native", cwd: process.cwd(), runtimeDir: bridgeDir };
				const host = { async prompt(_connection: unknown, _identity: unknown, text: string) { await command.handler(text.slice("/pi-subagents-bridge ".length), ctx); } };
				const owner = { identity, machine, connection: {}, host, async cleanup() {} } as unknown as HerdrPlacedRunOwner;
				session = new HerdrPiSession(owner, { async close() {} }, bridge, ["read"], "p/m", { ...runtime, runId, supervisorChannelDir: supervisorDir, orchestratorSessionId: "parent" });
				const requested = new Promise<{ requestId: string }>((resolve) => {
					bridge!.listeners.add((frame) => { if (frame.type === "supervisor-request") resolve(frame as { requestId: string }); });
				});
				// Attach both handlers before sending a response, including the expected tool rejection.
				// The parent's stale-channel cleanup removes an idle channel's empty directories.
				if (reason === "ask_after_idle_channel_cleanup") fs.rmSync(supervisorDir, { recursive: true, force: true });
				const outcome = tool.execute("ask", { reason: reason === "interview_request" ? reason : "need_decision", message: "Choose an approach" })
					.then((value: any) => ({ value }), (error: Error) => ({ error }));
				const { requestId } = await Promise.race([requested, bridge.failure]);
				const requestFile = path.join(supervisorDir, "requests", `${requestId}.json`);
				assert.ok(fs.existsSync(requestFile), "the remote ask must reach the parent's file mailbox");
				if (reason === "unanswered_after_renewal") {
					// The parent renews an ask while Pi holds its notice back from a busy parent run.
					const renewedUntil = Date.now() + 1_200;
					fs.writeFileSync(requestFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(requestFile, "utf8")), expiresAt: renewedUntil }));
					const result = await outcome;
					assert.equal(result.value, undefined);
					assert.equal(result.error?.message, "Timed out waiting for supervisor reply.");
					assert.ok(Date.now() > renewedUntil, "the ask waits out the parent's renewal");
					assert.equal(fs.existsSync(requestFile), false, "the parent can no longer answer it");
					return;
				}
				if (reason === "answered_then_left_behind") {
					// Two Pi windows of the parent session list the question, and the first one answers it.
					const window = () => createNativeSupervisorChannel({ getAllTools: () => [], registerTool() {}, sendMessage: () => true, on: () => () => {}, appendEntry() {} } as never, {
						baseCwd: process.cwd(), currentSessionId: "parent", supervisorOwnerSessionId: "parent", asyncJobs: new Map(), foregroundControls: new Map(), lastForegroundControlId: null,
						cleanupTimers: new Map(), poller: null, completionSeen: new Map(), watcher: null, watcherRestartTimer: null, resultFileCoalescer: { schedule: () => false, clear: () => {} },
					} as never, { getChannelDirs: () => ({ dirs: [supervisorDir] }) });
					const first = window(), second = window();
					try {
						first.start();
						second.start();
						assert.equal(first.hasPendingRequests() && second.hasPendingRequests(), true);
						const request = fs.readFileSync(requestFile, "utf8");
						await first.runParentAction({ action: "reply", replyTo: requestId, message: "Proceed with approach A" });
						assert.match((await outcome).value.content[0].text, /Proceed with approach A/);
						const reply = path.join(supervisorDir, "replies", `${requestId}.json`);
						const until = Date.now() + 5_000;
						while ((JSON.parse(fs.readFileSync(reply, "utf8")) as { delivered?: boolean }).delivered !== true) { assert.ok(Date.now() < until, "the relay records the delivery"); await new Promise((resolve) => setTimeout(resolve, 10)); }
						// A crash between saving the answer and removing the request would leave the request file behind.
						fs.writeFileSync(requestFile, request);
						await assert.rejects(second.runParentAction({ action: "reply", replyTo: requestId, message: "Proceed with approach B" }), /was already answered/);
						assert.equal(fs.existsSync(requestFile), false, "the left-behind request is cleaned up");
						assert.equal((JSON.parse(fs.readFileSync(reply, "utf8")) as { message?: unknown }).message, undefined);
					} finally {
						first.dispose();
						second.dispose();
					}
					return;
				}
				if (reason === "timeout_reply_write_fails") {
					// The disk is full for the first three writes into the replies directory: each leaves an empty file and fails.
					const write = fsModule.writeFileSync;
					let failures = 0, timer: NodeJS.Timeout | undefined;
					fsModule.writeFileSync = ((target: fs.PathOrFileDescriptor, data: string, options?: fs.WriteFileOptions) => {
						if (failures < 3 && path.dirname(String(target)) === path.join(supervisorDir, "replies")) {
							failures++;
							write(target, "", options);
							throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
						}
						return write(target, data, options);
					}) as typeof fsModule.writeFileSync;
					syncBuiltinESMExports();
					try {
						const result = await Promise.race([outcome, new Promise<{ error?: Error }>((resolve) => { timer = setTimeout(() => resolve({}), 4_000); })]);
						assert.equal(failures, 3);
						assert.equal(result.error?.message, "Timed out waiting for supervisor reply.");
					} finally {
						clearTimeout(timer);
						fsModule.writeFileSync = write;
						syncBuiltinESMExports();
					}
					return;
				}
				const error = "Supervisor unavailable: the parent is blocked in an async:false workflow. Report the blocker and partial results, then stop.";
				fs.writeFileSync(path.join(supervisorDir, "replies", `${requestId}.json`), JSON.stringify({ type: "subagent.supervisor.reply", requestId, createdAt: Date.now(), message: reason === "successful_reply" ? "Proceed with approach A" : "", ...(reason === "successful_reply" ? {} : { error }) }));
				const result = await outcome;
				if (reason === "successful_reply") {
					assert.equal(result.error, undefined);
					assert.match(result.value.content[0].text, /Reply from supervisor:\*\*\nProceed with approach A/);
				} else {
					assert.equal(result.value, undefined, "a transport failure must not become a successful empty reply");
					assert.equal(result.error?.message, error);
				}
			} finally {
				await session?.dispose();
				bridge?.close();
				handlers.get("session_shutdown")?.();
				if (saved.mode === undefined) delete process.env[HERDR_PI_MODE_ENV]; else process.env[HERDR_PI_MODE_ENV] = saved.mode;
				if (saved.run === undefined) delete process.env[HERDR_PI_RUN_ENV]; else process.env[HERDR_PI_RUN_ENV] = saved.run;
				if (saved.dir === undefined) delete process.env[HERDR_PI_RUNTIME_DIR_ENV]; else process.env[HERDR_PI_RUNTIME_DIR_ENV] = saved.dir;
				if (saved.askTimeout === undefined) delete process.env.PI_INTERCOM_ASK_TIMEOUT_MS; else process.env.PI_INTERCOM_ASK_TIMEOUT_MS = saved.askTimeout;
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	it("delivers a supervisor reply once when its delivered record can't be saved", { timeout: 10_000 }, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-reply-once-"));
		const reply = path.join(dir, "replies", "ask-1.json");
		fs.mkdirSync(path.dirname(reply));
		fs.writeFileSync(reply, JSON.stringify({ requestId: "ask-1", message: "Proceed" }));
		const identity: HerdrRunIdentity = { runId: "run_replyonce", machineId: "m1", target: "remote", session: null, workspaceId: "w", tabId: "t", paneId: "p", terminalId: "term", agentName: "pi-r", nativeSessionId: "native", cwd: "/remote", runtimeDir: dir };
		let sent = 0, failedSaves = 0;
		const bridge = { adopt: () => [], close() {}, failure: new Promise<never>(() => {}), prepare: async () => { sent++; return {}; } } as unknown as BridgeChannel;
		const owner = { identity, connection: {}, host: { async prompt() {} }, async cleanup() {} } as unknown as HerdrPlacedRunOwner;
		const rename = fsModule.renameSync;
		let session: HerdrPiSession | undefined;
		try {
			fsModule.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
				if (String(to) !== reply) return rename(from, to);
				failedSaves++;
				throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" });
			}) as typeof fsModule.renameSync;
			syncBuiltinESMExports();
			session = new HerdrPiSession(owner, { async close() {} }, bridge, undefined, undefined, { ...runtime, supervisorChannelDir: dir });
			const deadline = Date.now() + 5_000;
			while (failedSaves === 0) { assert.ok(Date.now() < deadline, "the reply is delivered and its record fails to save"); await new Promise((resolve) => setTimeout(resolve, 10)); }
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(sent, 1);
			assert.equal((JSON.parse(fs.readFileSync(reply, "utf8")) as { message?: string }).message, "Proceed");
		} finally {
			fsModule.renameSync = rename;
			syncBuiltinESMExports();
			await session?.dispose();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps polling supervisor replies when a scan or a delivery fails", { timeout: 10_000 }, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-reply-fault-"));
		const replies = path.join(dir, "replies"), reply = path.join(replies, "ask-1.json");
		fs.mkdirSync(replies);
		fs.writeFileSync(reply, JSON.stringify({ requestId: "ask-1", message: "Proceed" }));
		const identity: HerdrRunIdentity = { runId: "run_replyfault", machineId: "m1", target: "remote", session: null, workspaceId: "w", tabId: "t", paneId: "p", terminalId: "term", agentName: "pi-r", nativeSessionId: "native", cwd: "/remote", runtimeDir: dir };
		let prepares = 0, deliver = false;
		const bridge = { adopt: () => [], close() {}, failure: new Promise<never>(() => {}), prepare: async () => { prepares++; if (!deliver) throw new Error("bridge write failed"); return {}; } } as unknown as BridgeChannel;
		const owner = { identity, connection: {}, host: { async prompt() {} }, async cleanup() {} } as unknown as HerdrPlacedRunOwner;
		const readdir = fsModule.readdirSync;
		let session: HerdrPiSession | undefined;
		try {
			fsModule.readdirSync = ((target: fs.PathLike, options?: unknown) => {
				if (String(target) === replies) throw Object.assign(new Error(`EMFILE: too many open files, scandir '${replies}'`), { code: "EMFILE" });
				return (readdir as (target: fs.PathLike, options?: unknown) => unknown)(target, options);
			}) as typeof fsModule.readdirSync;
			syncBuiltinESMExports();
			session = new HerdrPiSession(owner, { async close() {} }, bridge, undefined, undefined, { ...runtime, supervisorChannelDir: dir });
			await new Promise((resolve) => setTimeout(resolve, 150));
			assert.equal(prepares, 0, "a failed scan delivers nothing");
			fsModule.readdirSync = readdir;
			syncBuiltinESMExports();
			const deadline = Date.now() + 5_000;
			while (prepares < 2) { assert.ok(Date.now() < deadline, "the poll keeps running after a failed scan"); await new Promise((resolve) => setTimeout(resolve, 10)); }
			assert.ok(fs.existsSync(reply), "a failed delivery keeps the reply for the next tick");
			deliver = true;
			// A delivered reply stays as a record without a message, so the question can't be answered again.
			while ((JSON.parse(fs.readFileSync(reply, "utf8")) as { delivered?: boolean }).delivered !== true) { assert.ok(Date.now() < deadline, "the reply is delivered once the bridge works"); await new Promise((resolve) => setTimeout(resolve, 10)); }
		} finally {
			fsModule.readdirSync = readdir;
			syncBuiltinESMExports();
			await session?.dispose();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	// An in-process SDK session in the child loads the extension again and may start (and end) its own session; the first session to start owns the bridge.
	for (const starts of [["native"], ["native", "sdk"], ["sdk"]]) it(`gives the bridge to the first session that starts when the extension loads twice (${starts.join(", then ")} starts)`, { skip: process.platform === "win32" }, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-twice-")); const old = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV] }; process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = "run_twice001"; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir; let socket: net.Socket | undefined;
		const fakePi = () => { const handlers = new Map<string, Function>(); return { handlers, pi: { registerTool() {}, registerCommand() {}, on(name: string, handler: Function) { handlers.set(name, handler); }, getActiveTools: () => ["read"], setActiveTools() {} } }; };
		const loads = { native: fakePi(), sdk: fakePi() }, ctx = (id: string) => ({ sessionManager: { getSessionId: () => id, getSessionFile: () => `/remote/${id}` }, isIdle: () => true, hasPendingMessages: () => false });
		try {
			registerHerdrPiBridge(loads.native.pi as never); registerHerdrPiBridge(loads.sdk.pi as never);
			for (const id of starts) loads[id as keyof typeof loads].handlers.get("session_start")?.({}, ctx(id));
			if (starts.length > 1) loads.sdk.handlers.get("session_shutdown")?.();
			assert.equal((await bridgeManifest(dir)).nativeSessionId, starts[0]);
			socket = net.createConnection(path.join(dir, "bridge.sock")); const decoder = new HerdrPiFrameDecoder(); const frames: any[] = []; socket.on("data", (chunk) => frames.push(...decoder.push(chunk))); await new Promise<void>((resolve) => socket!.once("connect", resolve)); await new Promise((resolve) => setTimeout(resolve, 30));
			assert.equal(frames.find((frame) => frame.type === "ready")?.nativeSessionId, starts[0]);
		} finally { socket?.destroy(); loads.sdk.handlers.get("session_shutdown")?.(); loads.native.handlers.get("session_shutdown")?.(); old.mode === undefined ? delete process.env[HERDR_PI_MODE_ENV] : process.env[HERDR_PI_MODE_ENV] = old.mode; old.run === undefined ? delete process.env[HERDR_PI_RUN_ENV] : process.env[HERDR_PI_RUN_ENV] = old.run; old.dir === undefined ? delete process.env[HERDR_PI_RUNTIME_DIR_ENV] : process.env[HERDR_PI_RUNTIME_DIR_ENV] = old.dir; fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("leaves the remote operator's APPEND_SYSTEM.md out of the child's prompt", { skip: process.platform === "win32" }, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-append-")); const old = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV] }; process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = "run_append01"; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir; const handlers = new Map<string, Function>(); let socket: net.Socket | undefined;
		const pi = { registerTool() {}, registerCommand() {}, on(name: string, handler: Function) { handlers.set(name, handler); }, getActiveTools: () => ["read"], setActiveTools() {} };
		try {
			registerHerdrPiBridge(pi as never); handlers.get("session_start")?.({}, { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, model: { provider: "p", id: "m" }, isIdle: () => true, hasPendingMessages: () => false });
			socket = net.createConnection(path.join(dir, "bridge.sock")); const decoder = new HerdrPiFrameDecoder(); const frames: any[] = []; socket.on("data", (chunk) => frames.push(...decoder.push(chunk))); await new Promise<void>((resolve) => socket!.once("connect", resolve));
			socket.write(encodeHerdrPiFrame({ protocol: 1, runId: "run_append01", type: "configure", requestId: "cfg", resources: { agent: "worker", toolCeiling: ["read"] } })); await new Promise((resolve) => setTimeout(resolve, 30)); assert.ok(frames.some((frame) => frame.type === "configured"));
			// As Pi's runner builds it: systemPrompt renders from the mutable systemPromptOptions.
			const systemPromptOptions = { appendSystemPrompt: "REMOTE_OPERATOR_APPEND" };
			const event = { systemPromptOptions, get systemPrompt() { return `base${systemPromptOptions.appendSystemPrompt ? `\n<addendum>${systemPromptOptions.appendSystemPrompt}</addendum>` : ""}`; } };
			const result = handlers.get("before_agent_start")?.(event, {});
			assert.equal(systemPromptOptions.appendSystemPrompt, "");
			assert.doesNotMatch(result.systemPrompt, /REMOTE_OPERATOR_APPEND/u);
			assert.match(result.systemPrompt, /<active_agent name="worker"\/>/u);
		} finally { socket?.destroy(); handlers.get("session_shutdown")?.(); old.mode === undefined ? delete process.env[HERDR_PI_MODE_ENV] : process.env[HERDR_PI_MODE_ENV] = old.mode; old.run === undefined ? delete process.env[HERDR_PI_RUN_ENV] : process.env[HERDR_PI_RUN_ENV] = old.run; old.dir === undefined ? delete process.env[HERDR_PI_RUNTIME_DIR_ENV] : process.env[HERDR_PI_RUNTIME_DIR_ENV] = old.dir; fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("sends a configure failure's reason to the parent instead of only closing the connection", { skip: process.platform === "win32" }, async () => {
		// Short prefix: the bridge socket lives under this dir, and macOS caps Unix socket paths at 104 bytes.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pcf-")); const old = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV] }; process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = "run_cfgfail01"; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir; const handlers = new Map<string, Function>(); let bridge: BridgeChannel | undefined;
		const pi = { registerTool() {}, registerCommand() {}, on(name: string, handler: Function) { handlers.set(name, handler); }, getActiveTools: () => ["read"], setActiveTools() {} };
		try {
			registerHerdrPiBridge(pi as never); handlers.get("session_start")?.({}, { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, model: { provider: "p", id: "m" }, isIdle: () => true, hasPendingMessages: () => false });
			bridge = new BridgeChannel(path.join(dir, "bridge.sock"), "run_cfgfail01");
			await assert.rejects(Promise.race([bridge.configure({ agent: "no-such-agent-xyz", toolCeiling: ["read"] }), bridge.failure]), /Remote Pi could not configure the child: .*no-such-agent-xyz/u);
			await assert.rejects(bridge.failure, /could not configure the child/u);
		} finally { bridge?.close(); handlers.get("session_shutdown")?.(); old.mode === undefined ? delete process.env[HERDR_PI_MODE_ENV] : process.env[HERDR_PI_MODE_ENV] = old.mode; old.run === undefined ? delete process.env[HERDR_PI_RUN_ENV] : process.env[HERDR_PI_RUN_ENV] = old.run; old.dir === undefined ? delete process.env[HERDR_PI_RUNTIME_DIR_ENV] : process.env[HERDR_PI_RUNTIME_DIR_ENV] = old.dir; fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("forwards a placed child's tool calls to the parent session, keeping oversized args under the frame cap", { skip: process.platform === "win32" }, async () => {
		// Short prefix: the bridge socket lives under this dir, and macOS caps Unix socket paths at 104 bytes.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pte-")); const old = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV] }; process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = "run_toolevt01"; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir; const handlers = new Map<string, Function>(); let bridge: BridgeChannel | undefined; let session: HerdrPiSession | undefined;
		const pi = { registerTool() {}, registerCommand() {}, on(name: string, handler: Function) { handlers.set(name, handler); }, getActiveTools: () => ["read", "write"], setActiveTools() {} };
		try {
			registerHerdrPiBridge(pi as never); handlers.get("session_start")?.({}, { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, model: { provider: "p", id: "m" }, isIdle: () => true, hasPendingMessages: () => false });
			bridge = new BridgeChannel(path.join(dir, "bridge.sock"), "run_toolevt01"); await bridge.configure({ agent: "worker", toolCeiling: ["read", "write"] });
			const identity: HerdrRunIdentity = { runId: "run_toolevt01", machineId: "m1", target: "remote", session: null, workspaceId: "w", tabId: "t", paneId: "p", terminalId: "term", agentName: "pi-tools", nativeSessionId: "native", cwd: process.cwd(), runtimeDir: dir };
			session = new HerdrPiSession({ identity, machine, connection: {}, host: { async prompt() {} }, async cleanup() {} } as unknown as HerdrPlacedRunOwner, { async close() {} }, bridge, ["read", "write"], "p/m", runtime);
			const events: any[] = []; session.subscribe((event) => events.push(event));
			handlers.get("tool_execution_start")?.({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "src/a.ts" } }, {});
			handlers.get("tool_execution_end")?.({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [] }, isError: false }, {});
			handlers.get("tool_execution_start")?.({ type: "tool_execution_start", toolCallId: "c2", toolName: "write", args: { path: "big.txt", content: "x".repeat(2 * HERDR_PI_MAX_FRAME_BYTES) } }, {});
			const deadline = Date.now() + 5_000; while (events.length < 3) { assert.ok(Date.now() < deadline, "tool events reach the parent session"); await new Promise((resolve) => setTimeout(resolve, 10)); }
			assert.deepEqual(events.slice(0, 2), [{ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "src/a.ts" } }, { type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: false }]);
			assert.equal(events[2].toolName, "write"); assert.equal(events[2].args.path, "big.txt"); assert.ok(events[2].args.content.length < HERDR_PI_MAX_FRAME_BYTES);
		} finally { await session?.dispose(); bridge?.close(); handlers.get("session_shutdown")?.(); old.mode === undefined ? delete process.env[HERDR_PI_MODE_ENV] : process.env[HERDR_PI_MODE_ENV] = old.mode; old.run === undefined ? delete process.env[HERDR_PI_RUN_ENV] : process.env[HERDR_PI_RUN_ENV] = old.run; old.dir === undefined ? delete process.env[HERDR_PI_RUNTIME_DIR_ENV] : process.env[HERDR_PI_RUNTIME_DIR_ENV] = old.dir; fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("shrinks a placed child's message that is over the frame cap, so it still reaches the parent and the journal still replays", { skip: process.platform === "win32" }, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pbm-")); const old = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV] }; process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = "run_bigmsg01"; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir; const handlers = new Map<string, Function>(); let bridge: BridgeChannel | undefined; let replay: BridgeChannel | undefined; let session: HerdrPiSession | undefined;
		const pi = { registerTool() {}, registerCommand() {}, on(name: string, handler: Function) { handlers.set(name, handler); }, getActiveTools: () => ["read", "write"], setActiveTools() {} };
		const ctx = { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, model: { provider: "p", id: "m" }, isIdle: () => true, hasPendingMessages: () => false };
		try {
			registerHerdrPiBridge(pi as never); handlers.get("session_start")?.({}, ctx);
			bridge = new BridgeChannel(path.join(dir, "bridge.sock"), "run_bigmsg01"); await bridge.configure({ agent: "worker", toolCeiling: ["read", "write"] });
			const identity: HerdrRunIdentity = { runId: "run_bigmsg01", machineId: "m1", target: "remote", session: null, workspaceId: "w", tabId: "t", paneId: "p", terminalId: "term", agentName: "pi-big", nativeSessionId: "native", cwd: process.cwd(), runtimeDir: dir };
			session = new HerdrPiSession({ identity, machine, connection: {}, host: { async prompt() {} }, async cleanup() {} } as unknown as HerdrPlacedRunOwner, { async close() {} }, bridge, ["read", "write"], "p/m", runtime);
			const events: any[] = []; session.subscribe((event) => events.push(event));
			handlers.get("message_end")?.({ type: "message_end", message: { role: "toolResult", toolCallId: "c1", toolName: "read", isError: false, content: [{ type: "text", text: "Read image file [image/png]" }, { type: "image", mimeType: "image/png", data: "A".repeat(2 * HERDR_PI_MAX_FRAME_BYTES) }], timestamp: 1 } }, ctx);
			handlers.get("message_end")?.({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Writing it." }, { type: "toolCall", id: "c2", name: "write", arguments: { path: "big.txt", content: "x".repeat(2 * HERDR_PI_MAX_FRAME_BYTES) } }], timestamp: 2 } }, ctx);
			handlers.get("agent_settled")?.({}, ctx);
			const deadline = Date.now() + 5_000; while (events.filter((event) => event.type === "message_end").length < 2) { assert.ok(Date.now() < deadline, "the oversized messages reach the parent session"); await new Promise((resolve) => setTimeout(resolve, 10)); }
			const [toolResult, assistant] = events.filter((event) => event.type === "message_end").map((event) => event.message);
			assert.deepEqual(toolResult.content[0], { type: "text", text: "Read image file [image/png]" }); assert.match(toolResult.content[1].text, /Image \(image\/png\) omitted by the pi-subagents bridge/u); assert.equal(toolResult.toolCallId, "c1");
			assert.equal(assistant.content[0].text, "Writing it."); assert.equal(assistant.content[1].arguments.path, "big.txt"); assert.equal(assistant.stopReason, "toolUse");
			bridge.close(); await new Promise((resolve) => setTimeout(resolve, 20));
			replay = new BridgeChannel(path.join(dir, "bridge.sock"), "run_bigmsg01");
			const replayDeadline = Date.now() + 5_000; while (!replay.frames.some((frame) => frame.type === "ready")) { assert.ok(Date.now() < replayDeadline, "a reconnect replays the journal and gets ready"); await new Promise((resolve) => setTimeout(resolve, 10)); }
			const settled = replay.frames.find((frame) => frame.type === "settled") as { finalAssistant?: { content: { text?: string }[] } } | undefined;
			assert.equal(settled?.finalAssistant?.content[0]?.text, "Writing it.");
		} finally { await session?.dispose(); bridge?.close(); replay?.close(); handlers.get("session_shutdown")?.(); old.mode === undefined ? delete process.env[HERDR_PI_MODE_ENV] : process.env[HERDR_PI_MODE_ENV] = old.mode; old.run === undefined ? delete process.env[HERDR_PI_RUN_ENV] : process.env[HERDR_PI_RUN_ENV] = old.run; old.dir === undefined ? delete process.env[HERDR_PI_RUNTIME_DIR_ENV] : process.env[HERDR_PI_RUNTIME_DIR_ENV] = old.dir; fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("frames correlated bridge data and fails closed on malformed, partial, or oversized evidence", () => {
		const decoder = new HerdrPiFrameDecoder(); const encoded = encodeHerdrPiFrame({ protocol: 1, runId: "run_12345678", type: "settled", requestId: "q1", idle: true, pending: false });
		assert.deepEqual(decoder.push(encoded)[0], { protocol: 1, runId: "run_12345678", type: "settled", requestId: "q1", idle: true, pending: false });
		assert.throws(() => new HerdrPiFrameDecoder().push(Buffer.from("not-json\n")), /malformed JSON/u);
		const partial = new HerdrPiFrameDecoder(); partial.push(Buffer.from('{"protocol":1')); assert.throws(() => partial.end(), /partial frame/u);
		assert.throws(() => new HerdrPiFrameDecoder().push(Buffer.alloc(HERDR_PI_MAX_FRAME_BYTES + 1)), /exceeds/u);
		assert.throws(() => new HerdrPiFrameDecoder().push(Buffer.concat([Buffer.from('{"protocol":1,"runId":"run_12345678","type":"x","v":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}\n')])), /UTF-8/u);
	});

	it("reconnects by exact identities and evidence cursor without redispatch", async () => {
		const identity: HerdrRunIdentity = { runId: "run_12345678", machineId: "m1", target: "remote", session: null, workspaceId: "w1", tabId: "t1", paneId: "p1", terminalId: "term1", agentName: "agent", nativeSessionId: "native1", cwd: "/remote", runtimeDir: "/tmp/run" };
		let prompts = 0; const order: string[] = [];
		const result = await boundedHerdrReconnect(identity, 4, async () => { order.push("subscribe", "snapshot"); return { endpoint: { session: null, protocol: 22, version: "0.9.0" }, agents: [{ terminal_id: "term1", pane_id: "p2", agent_status: "working" }], bridge: { runId: identity.runId, nativeSessionId: "native1", packageVersion, protocol: 1, evidenceFloor: 3, evidenceCursor: 6 } }; });
		assert.equal(result.ok, true); assert.deepEqual(order, ["subscribe", "snapshot"]); assert.equal(prompts, 0); if (result.ok) assert.equal(result.paneId, "p2");
	});
	it("rejects reconnect candidates from a different package version", async () => {
		const identity: HerdrRunIdentity = { runId: "run_12345678", machineId: "m1", target: "remote", session: null, workspaceId: "w1", tabId: "t1", paneId: "p1", terminalId: "term1", agentName: "agent", nativeSessionId: "native1", cwd: "/remote", runtimeDir: "/tmp/run" };
		const candidate = { endpoint: { session: null, protocol: 22, version: "0.9.0" }, agents: [{ terminal_id: "term1", pane_id: "p1", agent_status: "idle" }], bridge: { runId: identity.runId, nativeSessionId: identity.nativeSessionId, packageVersion: `${packageVersion}-different`, protocol: 1, evidenceFloor: 1, evidenceCursor: 5 } };
		assert.deepEqual(await boundedHerdrReconnect(identity, 5, async () => candidate, { attempts: 1 }), { ok: false, reason: "Bridge run, package, protocol, or native session identity changed." });
	});

	it("keeps an accepted public prompt pending across transport replacement and replay without redispatch", { skip: process.platform === "win32" }, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-replay-")); const one = path.join(dir, "one.sock"); const two = path.join(dir, "two.sock"); let firstSocket: net.Socket | undefined; let requestId = ""; let dispatches = 0;
		const server1 = net.createServer((socket) => { firstSocket = socket; let text = ""; socket.on("data", (chunk) => { text += chunk; const line = text.split("\n").find(Boolean); if (!line) return; const frame = JSON.parse(line); requestId = frame.requestId; socket.write(encodeHerdrPiFrame({ protocol: 1, runId: "run_12345678", type: "prepared", requestId, nativeSessionId: "native1", cursor: 1 })); }); }); await new Promise<void>((resolve) => server1.listen(one, resolve));
		const frame = (value: Record<string, unknown>) => encodeHerdrPiFrame({ protocol: 1, runId: "run_12345678", nativeSessionId: "native1", ...value }), event = (cursor: number) => frame({ type: "event", cursor, event: { type: "tool_execution_start", toolName: "read", args: { path: `file-${cursor}` } } });
		let secondSocket: net.Socket | undefined; const server2 = net.createServer((socket) => { secondSocket = socket; socket.write(Buffer.concat([frame({ type: "accepted", requestId, cursor: 2 }), frame({ type: "settled", requestId, cursor: 3, idle: true, pending: false }), frame({ type: "ready", configured: true, packageVersion, evidenceCursor: 3, evidenceFloor: 1, cursor: 4 }), event(5)])); }); await new Promise<void>((resolve) => server2.listen(two, resolve));
		const fakeConnection = () => ({ endpoint: { socket: "/tmp/h", session: null, version: "0.9.0", protocol: 1, compatible: true as const, running: true as const }, socketPath: "/tmp/h", client: { async call() { dispatches++; firstSocket?.write(encodeHerdrPiFrame({ protocol: 1, runId: "run_12345678", type: "accepted", requestId, nativeSessionId: "native1", cursor: 2 })); setTimeout(() => firstSocket?.destroy(), 5); return {}; }, async subscribe() { return () => {}; } }, async forwardRemoteSocket() { throw new Error("unused"); }, async close() {} });
		const identity: HerdrRunIdentity = { runId: "run_12345678", machineId: "m1", target: "remote", session: null, workspaceId: "w1", tabId: "t1", paneId: "p1", terminalId: "term1", agentName: "agent", nativeSessionId: "native1", cwd: "/remote", runtimeDir: "/tmp/run" };
		const bridge = new BridgeChannel(one, identity.runId); const connection = fakeConnection(); const owner = { identity, connection, host: herdrPaneHost, snapshot: { connection: "connected", state: "ready", identity, revision: 0 }, async replaceConnection(input: { connection: ReturnType<typeof fakeConnection>; paneId: string; state: "ready" | "working" | "blocked" | "settled" | "unknown" }) { this.connection = input.connection; this.identity = { ...this.identity, paneId: input.paneId }; this.snapshot = { connection: "connected", state: input.state, identity: this.identity, revision: this.snapshot.revision + 1 }; }, async cleanup() { await this.connection.close(); }, statusSubscriptions: () => [], observeEvent() {}, markConnectionUnknown: () => true } as unknown as HerdrPlacedRunOwner; const session = new HerdrPiSession(owner, { async close() {} }, bridge, ["read"], "p/m", runtime);
		const reconnectConnection = { endpoint: { session: null, protocol: 22, version: "0.9.0" }, client: { async call(method: string) { if (method === "session.snapshot") return { type: "session_snapshot", snapshot: { agents: [{ terminal_id: "term1", pane_id: "p1", agent_status: "idle" }] } }; dispatches++; return {}; }, async subscribe() { return () => {}; } }, async forwardRemoteSocket() { return { socketPath: two, async close() {} }; }, async close() {} };
		let next: BridgeChannel | undefined; session.armReconnect(() => reconnectHerdrPiSession(session, { ...launch(true), machine: { ...machine, cwd: "/remote" } }, { connect: (async () => reconnectConnection) as never, discoverManifest: (async () => ({ socketPath: "/remote/bridge" })) as never, createBridge: (socketPath, runId) => next = new BridgeChannel(socketPath, runId) }));
		let settles = 0; const seen: string[] = []; let liveSeen!: () => void; const live = new Promise<void>((resolve) => { liveSeen = resolve; }); session.subscribe((value) => { if (value.type === "agent_settled") settles++; if (value.type === "tool_execution_start") { seen.push((value as { args: { path: string } }).args.path); if (seen.includes("file-6")) liveSeen(); } });
		try { await session.prompt("work"); secondSocket!.write(event(6)); await live; assert.equal(dispatches, 1); assert.equal(settles, 1); assert.deepEqual(seen, ["file-5", "file-6"]); assert.equal(session.placementSnapshot.connection, "connected"); assert.deepEqual([bridge.frames.length, next?.frames.length], [0, 0]); } finally { await session.dispose(); await Promise.all([new Promise<void>((resolve) => server1.close(() => resolve())), new Promise<void>((resolve) => server2.close(() => resolve()))]); fs.rmSync(dir, { recursive: true, force: true }); }
	});
	it("delivers more than 1,024 live frames to an attached session once, in order, without retaining them", async () => {
		const mock = mockBridgeSockets();
		try {
			const identity: HerdrRunIdentity = { runId: "run_12345678", machineId: "m1", target: "remote", session: null, workspaceId: "w", tabId: "t", paneId: "p", terminalId: "term", agentName: "pi-r", nativeSessionId: "native", cwd: "/remote", runtimeDir: "/tmp/run" };
			const owner = { identity, connection: { async close() {} }, snapshot: { connection: "connected", state: "ready", identity, revision: 0 }, async cleanup() {} } as unknown as HerdrPlacedRunOwner;
			const bridge = new BridgeChannel("mock", identity.runId), session = new HerdrPiSession(owner, { async close() {} }, bridge, undefined, undefined, runtime), seen: string[] = [];
			session.subscribe((event) => { if (event.type === "tool_execution_start") seen.push((event as { args: { path: string } }).args.path); });
			for (let cursor = 1; cursor <= 1100; cursor++) mock.sockets[0]!.emit("data", eventFrame(cursor));
			assert.deepEqual(seen, Array.from({ length: 1100 }, (_, index) => `file-${index + 1}`)); assert.equal(bridge.failed, false); assert.equal(bridge.frames.length, 0);
			await session.dispose();
		} finally { mock.restore(); }
	});
	it("still fails closed when an unadopted bridge backlog exceeds its bound", async () => {
		const mock = mockBridgeSockets();
		try { const bridge = new BridgeChannel("mock", "run_12345678"); for (let cursor = 1; cursor <= 1025; cursor++) mock.sockets[0]!.emit("data", eventFrame(cursor)); await assert.rejects(bridge.failure, /replay queue exceeded its bound/u); bridge.close(); } finally { mock.restore(); }
	});

	it("keeps reconnect unknown for terminal/native mismatch, missing pane, restart evidence gap, and disposal", async () => {
		const identity: HerdrRunIdentity = { runId: "run_12345678", machineId: "m1", target: "remote", session: null, workspaceId: "w1", tabId: "t1", paneId: "p1", terminalId: "term1", agentName: "agent", nativeSessionId: "native1", cwd: "/remote", runtimeDir: "/tmp/run" };
		const base = { endpoint: { session: null, protocol: 22, version: "0.9.0" }, agents: [{ terminal_id: "term1", pane_id: "p1", agent_status: "idle" }], bridge: { runId: identity.runId, nativeSessionId: "native1", packageVersion, protocol: 1, evidenceFloor: 1, evidenceCursor: 5 } };
		assert.match((await boundedHerdrReconnect(identity, 5, async () => ({ ...base, bridge: { ...base.bridge, nativeSessionId: "other" } }), { attempts: 1 })).reason, /identity changed/u);
		assert.match((await boundedHerdrReconnect(identity, 5, async () => ({ ...base, agents: [] }), { attempts: 1 })).reason, /terminal is missing/u);
		assert.match((await boundedHerdrReconnect(identity, 5, async () => ({ ...base, bridge: { ...base.bridge, evidenceFloor: 9, evidenceCursor: 9 } }), { attempts: 1 })).reason, /evidence has a gap/u);
		let called = 0; assert.match((await boundedHerdrReconnect(identity, 5, async () => { called++; return base; }, { disposed: () => true })).reason, /disposed/u); assert.equal(called, 0);
	});

	it("cleans common-owner success, startup failure, mismatch, and runtime removal exactly once", async () => {
		const make = (mode: "exact" | "empty" | "mismatch" | "occupied", removalFails = false) => { const calls: string[] = []; const connection = { endpoint: { socket: "/h", session: null, version: "0.9.0", protocol: 1, compatible: true as const, running: true as const }, socketPath: "/h", client: { async call(method: string) { calls.push(method); if (method === "agent.get") return { type: "agent_info", agent: { terminal_id: mode === "exact" ? "term" : "other", pane_id: mode === "exact" ? "pane" : "elsewhere" } }; if (method === "session.snapshot") return { type: "session_snapshot", snapshot: { agents: mode === "occupied" ? [{ terminal_id: "foreign", pane_id: "pane" }] : [] } }; return {}; }, async subscribe() { return () => {}; } }, async forwardRemoteSocket() { throw new Error("unused"); }, async close() { calls.push("close"); } }; const owner = new (HerdrPlacedRunOwner as unknown as new (...args: unknown[]) => HerdrPlacedRunOwner)({ id: "m", target: "host", cwd: "/repo" }, "run", "/tmp/pi-subagents-herdr-owned", connection, { shellCommand: () => "", run: () => { calls.push("remove"); return removalFails ? { status: 1, stdout: "", stderr: "remove failed" } : { status: 0, stdout: "", stderr: "" }; } }); owner.owned = { workspaceId: "w", tabId: "t", paneId: "pane" }; if (mode !== "empty") { owner.terminalId = "term"; owner.agentName = "agent"; } return { owner, calls }; };
		for (const mode of ["exact", "empty", "mismatch"] as const) { const { owner, calls } = make(mode); await owner.cleanup(true); await owner.cleanup(true); assert.equal(calls.filter((value) => value === "pane.close").length, 1); assert.equal(calls.filter((value) => value === "remove").length, 1); }
		const uncertain = make("occupied"); await assert.rejects(uncertain.owner.cleanup(true), /uncertain/u); assert.equal(uncertain.calls.includes("pane.close"), false); assert.equal(uncertain.calls.filter((value) => value === "remove").length, 1);
		const removal = make("exact", true); const concurrent = await Promise.allSettled([removal.owner.cleanup(true), removal.owner.cleanup(true), removal.owner.cleanup(true)]); assert.equal(concurrent.every((result) => result.status === "rejected" && /remove failed/u.test(String(result.reason))), true); await assert.rejects(removal.owner.cleanup(true), /remove failed/u); assert.equal(removal.calls.filter((value) => value === "pane.close").length, 1); assert.equal(removal.calls.filter((value) => value === "remove").length, 1);
	});
});

// A Windows named pipe is open to every local account, so a Windows parent sets this token; the bridge checks it on any platform when it is set.
describe("placed bridge token", () => {
	it("gives the client slot only to the parent that sends the run's token, while a tokenless client that connected first gets nothing", async () => {
		const runId = "run_token0001", token = "ab".repeat(32), dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-token-"));
		const old = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV], token: process.env[HERDR_PI_TOKEN_ENV] };
		process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = runId; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir; process.env[HERDR_PI_TOKEN_ENV] = token;
		const handlers = new Map<string, Function>(), sockets: net.Socket[] = []; let bridge: BridgeChannel | undefined;
		const pi = { registerTool() {}, registerCommand() {}, on(name: string, handler: Function) { handlers.set(name, handler); }, getActiveTools: () => ["read"], setActiveTools() {} };
		// Every unauthenticated socket reads, so a byte sent to one fails the test instead of keeping the socket open.
		let strangerBytes = 0;
		const connect = async (socketPath: string) => { const socket = net.createConnection(socketPath); sockets.push(socket); socket.on("error", () => {}); socket.on("data", (chunk: Buffer) => { strangerBytes += chunk.byteLength; }); await new Promise<void>((resolve) => socket.once("connect", () => resolve())); return socket; };
		const closed = (socket: net.Socket) => new Promise<void>((resolve) => { if (socket.destroyed) resolve(); else socket.once("close", () => resolve()); });
		try {
			registerHerdrPiBridge(pi as never); handlers.get("session_start")?.({}, { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, isIdle: () => true, hasPendingMessages: () => false });
			assert.equal(process.env[HERDR_PI_TOKEN_ENV], undefined);
			const { socketPath } = await bridgeManifest(dir);
			const squatter = await connect(socketPath);
			const wrong = await connect(socketPath); wrong.write(encodeHerdrPiFrame({ protocol: 1, runId, type: "auth", token: "cd".repeat(32) })); await closed(wrong);
			const oversized = await connect(socketPath); oversized.write("x".repeat(2048)); await closed(oversized);
			bridge = new BridgeChannel(socketPath, runId, token);
			const ready = await Promise.race([new Promise<{ type: string; nativeSessionId?: unknown }>((resolve) => bridge!.listeners.add((frame) => { if (frame.type === "ready") resolve(frame); })), bridge.failure]);
			assert.equal(ready.nativeSessionId, "native");
			assert.equal(strangerBytes, 0);
			assert.equal(squatter.destroyed, false);
		} finally {
			bridge?.close(); for (const socket of sockets) socket.destroy(); handlers.get("session_shutdown")?.();
			for (const [name, value] of [[HERDR_PI_MODE_ENV, old.mode], [HERDR_PI_RUN_ENV, old.run], [HERDR_PI_RUNTIME_DIR_ENV, old.dir], [HERDR_PI_TOKEN_ENV, old.token]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("Windows named-pipe bridge", () => {
	it("discovers a named pipe through manifest.json, exchanges a frame and removes its runtime directory", { skip: process.platform !== "win32" }, async () => {
		const runId = "win32-pipe-0001";
		const runtimeDir = await createPlacedRuntimeDir({} as never, runId);
		const socketPath = herdrPiBridgePipe(runId);
		const server = net.createServer((socket) => { socket.once("data", (chunk) => socket.write(`echo:${chunk.toString()}`)); });
		await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, () => resolve()); });
		try {
			fs.writeFileSync(path.join(runtimeDir, "manifest.json"), JSON.stringify({ protocol: 1, packageVersion: "0.0.0-test", runId, socketPath, nativeSessionId: "native-1", pid: process.pid }));
			const manifest = await discoverPlacedBridgeManifest({} as never, runId, runtimeDir);
			assert.equal(manifest.socketPath, socketPath);
			const frame = await new Promise<string>((resolve, reject) => {
				const client = net.createConnection(socketPath, () => client.write("ping"));
				client.once("data", (chunk) => { resolve(chunk.toString()); client.end(); });
				client.once("error", reject);
			});
			assert.equal(frame, "echo:ping");
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			removePlacedRuntimeDir({} as never, runtimeDir);
			assert.equal(fs.existsSync(runtimeDir), false);
		}
	});
});
