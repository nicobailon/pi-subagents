import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { deriveForkPromptCacheKey } from "../../src/runs/shared/child-tool-plan.ts";
import { createPlacementAwareChildSessionFactory, HerdrPiSession } from "../../src/runs/shared/herdr-placed-run.ts";
import { resolveMachinePlacement } from "../../src/runs/shared/herdr-machine.ts";
import { REX_BUNDLE_BIN, resolveRexBinary, rexCommandEnv } from "../../src/runs/shared/rex-machine.ts";
import { closeOwnedRexPane, connectRex } from "../../src/runs/shared/rex-pane-host.ts";
import type { RexMachineReference } from "../../src/shared/types.ts";

// Live check against a private Rex server and a real Pi: PI_SUBAGENTS_REX_SMOKE=1 npm run test:unit -- (or run this file alone).
// It never talks to the operator's Rex server: REX_SESSION/REX_BLOCK/REX_SERVER are dropped and every call names the private socket.
const enabled = process.env.PI_SUBAGENTS_REX_SMOKE === "1";
const realHome = os.userInfo().homedir;
// The test loader isolates HOME, so the Rex server bundle is looked up under the real home directory here.
const bundleRex = path.join(realHome, REX_BUNDLE_BIN);
function findRex(): string | undefined { try { return resolveRexBinary(); } catch { return fs.existsSync(bundleRex) ? bundleRex : undefined; } }
function findPi(): string | undefined { const found = spawnSync("/bin/sh", ["-c", "command -v pi"], { encoding: "utf8" }); return found.status === 0 && found.stdout.trim() ? found.stdout.trim() : undefined; }
const rexBin = enabled ? findRex() : undefined, piBin = enabled ? findPi() : undefined;
const skip = !enabled ? "set PI_SUBAGENTS_REX_SMOKE=1" : process.platform === "win32" ? "Rex placement is POSIX-only" : !rexBin ? "Rex is not installed" : !piBin ? "pi is not on PATH" : false;
const worktree = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const log = (line: string) => process.stdout.write(`[rex-smoke] ${line}\n`);

describe("Rex local placement against a private Rex server and a real Pi", { skip }, () => {
	it("launches a background Pi tab, completes one bridge prompt round trip, and proves the block gone on dispose", { timeout: 180_000 }, async () => {
		const scratch = fs.mkdtempSync("/tmp/rxs."), socket = path.join(scratch, "s.sock"), server = `unix://${socket}`, serverEnv = { ...rexCommandEnv(), HOME: realHome };
		// HERDR_* and HC_* too: run from a Herdr pane or a Herdr Core terminal, `local` would resolve there.
		for (const name of Object.keys(serverEnv)) if (name.startsWith("PI_") || name.startsWith("HERDR_") || name.startsWith("HC_")) delete serverEnv[name];
		fs.writeFileSync(path.join(scratch, "c.lua"), "");
		const rex = (args: string[]) => spawnSync(rexBin!, ["--autostart=false", "-S", server, ...args], { encoding: "utf8", env: serverEnv, timeout: 15_000 });
		const serverProcess = spawn(rexBin!, ["--autostart=false", "server", "run", "--listen", server, "--state-dir", path.join(scratch, "st"), "--config", path.join(scratch, "c.lua")], { env: serverEnv, stdio: "ignore", detached: true });
		const previousPiBinary = process.env.PI_SUBAGENT_PI_BINARY;
		let serverStopped = false;
		const stopServer = async () => { if (serverStopped) return; serverStopped = true; if (serverProcess.exitCode === null) { serverProcess.kill("SIGTERM"); await new Promise<void>((resolve) => { const timer = setTimeout(() => { serverProcess.kill("SIGKILL"); resolve(); }, 5_000); serverProcess.once("exit", () => { clearTimeout(timer); resolve(); }); }); } };
		try {
			for (let attempt = 0; attempt < 100 && !fs.existsSync(socket); attempt++) await new Promise((resolve) => setTimeout(resolve, 50));
			assert.ok(fs.existsSync(socket), "private Rex server did not start");
			const created = rex(["new", "smoke-parent", "--json", "--shell=none", "--", "/bin/sleep", "600"]);
			assert.equal(created.status, 0, created.stderr);
			const createdSession: { session_id: string } = JSON.parse(created.stdout);
			const session = createdSession.session_id;
			log(`private server ${server}, parent session ${session}`);

			const project = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "project-")));
			fs.mkdirSync(path.join(project, ".pi", "agents"), { recursive: true });
			fs.writeFileSync(path.join(project, ".pi", "agents", "rex-smoke.md"), "---\nname: rex-smoke\ndescription: Rex placement smoke agent\ntools: read\n---\nYou answer in one short line.\n");
			const wrapper = path.join(scratch, "pi"), sessions = path.join(scratch, "sessions");
			fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(piBin)} -ne -e ${JSON.stringify(path.join(worktree, "index.ts"))} --session-dir ${JSON.stringify(sessions)} "$@"\n`, { mode: 0o755 });
			process.env.PI_SUBAGENT_PI_BINARY = wrapper;

			// The parent's view: REX_SESSION/REX_SERVER name the private session, and resolution asks that server to confirm it.
			const resolved = resolveMachinePlacement({ machine: "local", cwd: project, env: { ...serverEnv, REX_BIN_DIR: path.dirname(rexBin!), REX_SESSION: session, REX_SERVER: server } }).machine;
			const machine: RexMachineReference = { provider: "rex", id: "local", session, server, cwd: project };
			assert.deepEqual(resolved, machine);
			// Any model the operator's Pi is logged in to; override with PI_SUBAGENTS_REX_SMOKE_MODEL.
			const model = process.env.PI_SUBAGENTS_REX_SMOKE_MODEL ?? "opencode-go/glm-5.3-flash";
			const launch: ChildSessionLaunch = { cwd: project, machine, remoteResources: { agent: "rex-smoke" }, storage: { kind: "memory" }, extensionPaths: [], ambientExtensions: true, hooks: [], noSkills: true, noContextFiles: true, tools: ["read"], model, runtime: { runId: "rexsmoke", agent: "rex-smoke", childIndex: 0, fanoutChild: false, depth: 1, maxDepth: 1, inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, fast: false } };
			const factory = createPlacementAwareChildSessionFactory({ create: async () => { throw new Error("local factory must not run for machine 'local'"); }, dispose: async () => {} });
			const started = Date.now();
			const child = await factory.create(launch);
			assert.ok(child instanceof HerdrPiSession);
			const identity = child.identity;
			log(`bridge ready+configured in ${Date.now() - started}ms: window ${identity.tabId}, block ${identity.paneId}, native session ${identity.nativeSessionId}, tools ${JSON.stringify(child.requestedTools)}, model ${child.model}`);
			assert.equal(identity.session, session);
			assert.equal(identity.workspaceId, session);
			assert.equal(identity.terminalId, identity.paneId);
			const listed: { active_window_id: string; windows: Array<{ window_id: string; label: string }> } = JSON.parse(rex(["session", "inspect", session, "--json"]).stdout);
			const tab = listed.windows.find((window) => window.window_id === identity.tabId);
			log(`tab label ${tab?.label}; active window is still the parent: ${listed.active_window_id !== identity.tabId}`);
			assert.equal(tab?.label, `subagent-${identity.runId.slice(-8)}`);
			assert.notEqual(listed.active_window_id, identity.tabId);

			const promptStarted = Date.now();
			await child.prompt("Reply with exactly the word rex-ok and nothing else.");
			const assistant = child.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
			const text = assistant?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("") ?? "";
			const screen = rex(["capture", "-s", session, "-b", identity.paneId, "--trim"]).stdout.trim().split("\n").filter((line) => line.trim()).slice(-6).join(" | ");
			log(`prompt round trip in ${Date.now() - promptStarted}ms; assistant said ${JSON.stringify(text)} (stop ${assistant?.stopReason}${assistant?.errorMessage ? `, error ${assistant.errorMessage}` : ""})`);
			log(`visible pane tail: ${screen}`);
			assert.match(text, /rex-ok/u);

			await child.abort();
			await child.dispose();
			const aborted = rex(["block", "inspect", "-s", session, identity.paneId]);
			log(`after abort + dispose: block inspect exit ${aborted.status}; runtime dir exists ${fs.existsSync(identity.runtimeDir)}`);
			assert.equal(aborted.status, 3);
			assert.equal(fs.existsSync(identity.runtimeDir), false);

			// A minimized child must still answer its parent, without creating or focusing another tab.
			const parentWindowId = listed.active_window_id;
			const finished = await factory.create({ ...launch, machine: { ...machine, parentWindowId }, runtime: { ...launch.runtime, runId: "rexsmoke2" } });
			assert.ok(finished instanceof HerdrPiSession);
			const kept = finished.identity;
			assert.equal(kept.tabId, parentWindowId);
			const view = JSON.parse(rex(["session", "inspect", session, "--json"]).stdout);
			assert.equal(view.windows.length, 1);
			assert.notEqual(view.windows[0].focused_block_id, kept.paneId);
			const floating = view.windows[0].layers.find((layer: { kind: string }) => layer.kind === "floating");
			assert.equal(floating.state, "minimized");
			assert.equal(floating.blocks[0].block_id, kept.paneId);
			await finished.prompt("Reply with exactly the word rex-floating-ok and nothing else.");
			const reply = finished.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
			assert.ok(reply?.content.some((part) => part.type === "text" && part.text.includes("rex-floating-ok")));
			await finished.dispose();
			const keptInspect = rex(["block", "inspect", "-s", session, kept.paneId]);
			log(`finished child after dispose: block inspect exit ${keptInspect.status}; runtime dir exists ${fs.existsSync(kept.runtimeDir)}`);
			assert.equal(keptInspect.status, 0);
			assert.equal(fs.existsSync(kept.runtimeDir), false);
			const transient = await factory.create({ ...launch, machine: { ...machine, parentWindowId, retainCompleted: 0 }, runtime: { ...launch.runtime, parentSessionId: "smoke-parent", runId: "rexsmoke3" } });
			assert.ok(transient instanceof HerdrPiSession);
			await transient.prompt("Reply with exactly the word rex-done and nothing else.");
			await transient.dispose();
			assert.equal(rex(["block", "inspect", "-s", session, transient.identity.paneId]).status, 3);
			assert.equal(rex(["block", "inspect", "-s", session, kept.paneId]).status, 0);
			const connection = await connectRex(machine, { bin: rexBin });
			await closeOwnedRexPane(connection, { workspaceId: session, tabId: kept.tabId, paneId: kept.paneId });
			assert.equal(rex(["block", "inspect", "-s", session, kept.paneId]).status, 3);

			const parent = SessionManager.create(project, sessions);
			const secret = `rex-secret-${randomBytes(8).toString("hex")}`;
			const leaf = parent.appendMessage({ role: "user", content: `The test code is ${secret}.`, timestamp: Date.now() - 1000 });
			const parentSessionFile = parent.getSessionFile()!, forkParentId = parent.getSessionId();
			const original = fs.readFileSync(parentSessionFile, "utf8");
			const forks = await Promise.all([0, 1, 2, 3].map(async (index) => {
				const runId = `rexbranch${index}`, dir = path.join(sessions, runId);
				const file = SessionManager.open(parentSessionFile, dir).createBranchedSession(leaf)!;
				const branch: ChildSessionLaunch = { ...launch, machine: { ...machine, parentWindowId, retainCompleted: 3 }, parentSessionFile, forkParentId,
					storage: { kind: "file", sessionFile: file }, runtime: { ...launch.runtime, runId, parentSessionId: forkParentId, forkCacheKey: deriveForkPromptCacheKey(forkParentId) } };
				const child = await factory.create(branch);
				assert.ok(child instanceof HerdrPiSession);
				return { child, branch, file, marker: `branch-${randomBytes(8).toString("hex")}` };
			}));
			const window = JSON.parse(rex(["session", "inspect", session, "--json"]).stdout).windows[0];
			assert.equal(window.window_id, parentWindowId);
			assert.equal(window.focused_block_id, view.windows[0].focused_block_id);
			assert.equal(new Set(forks.map(({ child }) => child.sessionId)).size, 4);
			for (const { child } of forks) assert.ok(window.layers.some((layer: { state: string; blocks: { block_id: string }[] }) => layer.state === "minimized" && layer.blocks.some((block) => block.block_id === child.identity.paneId)));
			log("four distinct minimized forks in the parent window");
			for (const { child, marker } of forks) {
				await child.prompt(`${marker}: Reply with only the test code from the previous user message.`);
				const result = child.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
				assert.ok(result?.content.some((part) => part.type === "text" && part.text.includes(secret)));
				await child.dispose();
			}
			for (const [index, { child, file, marker }] of forks.entries()) {
				assert.equal(rex(["block", "inspect", "-s", session, child.identity.paneId]).status, index === 0 ? 3 : 0);
				const transcript = fs.readFileSync(file, "utf8");
				for (const other of forks) assert.equal(transcript.includes(other.marker), marker === other.marker);
			}
			const first = forks[0]!;
			// This parent-only notice is newer than the fork and must not reach the resumed model request.
			SessionManager.open(first.file).appendCustomMessageEntry("subagent-notify", `The test code is rex-secret-${randomBytes(8).toString("hex")}.`, false);
			const supervisor = SessionManager.create(project, sessions);
			supervisor.appendMessage({ role: "user", content: "Take over the saved worker.", timestamp: Date.now() });
			const resumed = await factory.create({ ...first.branch, parentSessionFile: supervisor.getSessionFile(), restoresOwnSession: true,
				inheritedFork: { parentFile: parentSessionFile, parentId: forkParentId, childId: first.child.identity.nativeSessionId },
				runtime: { ...first.branch.runtime, parentSessionId: supervisor.getSessionId(), runId: "rexrevival" } });
			assert.ok(resumed instanceof HerdrPiSession);
			assert.equal(resumed.sessionId, first.child.sessionId);
			await resumed.prompt("Repeat only the test code from the previous message.");
			const answer = resumed.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
			assert.ok(answer?.content.some((part) => part.type === "text" && part.text.includes(secret)), "the resumed fork must filter parent-only notices");
			await resumed.abort(); await resumed.dispose();
			assert.equal(rex(["block", "inspect", "-s", session, resumed.identity.paneId]).status, 3);
			assert.equal(fs.readFileSync(parentSessionFile, "utf8"), original);
			log("fork inheritance, isolation, retention, resume and abort verified");
			await factory.dispose();

			await stopServer();
			await assert.rejects(closeOwnedRexPane(connection, { workspaceId: session, tabId: identity.tabId, paneId: identity.paneId }), /unreachable/u);
			log("after server stop: cleanup reports the server unreachable instead of gone");
		} finally {
			if (previousPiBinary === undefined) delete process.env.PI_SUBAGENT_PI_BINARY; else process.env.PI_SUBAGENT_PI_BINARY = previousPiBinary;
			await stopServer();
			fs.rmSync(scratch, { recursive: true, force: true });
		}
	});
});
