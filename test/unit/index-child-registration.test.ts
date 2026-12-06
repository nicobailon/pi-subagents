import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { SUBAGENT_CHILD_ENV } from "../../src/runs/shared/child-runtime-config.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function parentToolEnv(agentDir?: string): NodeJS.ProcessEnv {
	const env = { ...process.env };
	delete env[SUBAGENT_CHILD_ENV];
	if (agentDir) env.PI_CODING_AGENT_DIR = agentDir;
	return env;
}

describe("subagent extension child mode", () => {
	it("collapses tool detail before direct subagent tool execution", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			const events = { on() { return () => {}; }, emit() {} };
			let registeredTool;
			const fakePi = new Proxy({
				events,
				registerTool(tool) { if (tool.name === "subagent") registeredTool = tool; },
				registerCommand() {},
				registerShortcut() {},
				registerMessageRenderer() {},
				sendMessage() {},
				getSessionName() { return undefined; },
			}, {
				get(target, prop) {
					if (prop in target) return target[prop];
					return () => undefined;
				},
			});
			registerSubagentExtension(fakePi);
			if (!registeredTool) throw new Error("tool not registered");
			if (registeredTool.exposure !== "direct") throw new Error("codemode scripts call subagent through Pi's direct exposure, got " + registeredTool.exposure);
			const calls = [];
			const ctx = {
				cwd: process.cwd(),
				isIdle() { return false; }, hasUI: true,
				ui: {
					setToolsExpanded(value) { calls.push(value); },
					setWidget() {},
					requestRender() {},
					theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } },
				},
				sessionManager: { getSessionId() { return "session-test"; }, getSessionFile() { return null; }, buildContextEntries() { return []; } },
				modelRegistry: { getAvailable() { return []; } },
			};
			await registeredTool.execute("collapse-check", { action: "list" }, new AbortController().signal, undefined, ctx);
			if (calls[0] !== false) throw new Error("expected setToolsExpanded(false), got " + JSON.stringify(calls));
		`;

		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				"./test/support/register-loader.mjs",
				"--input-type=module",
				"--eval",
				script,
			],
			{ cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" },
		);
	});

	it("renders the workflow source without reading the script", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			const events = { on() { return () => {}; }, emit() {} };
			let registeredTool;
			const fakePi = new Proxy({
				events,
				registerTool(tool) { if (tool.name === "subagent") registeredTool = tool; },
				registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, getSessionName() {},
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			registerSubagentExtension(fakePi);
			if (!registeredTool) throw new Error("tool not registered");
			const theme = { fg(_name, text) { return text; }, bold(text) { return text; } };
			const rows = [
				registeredTool.renderCall({ workflow: true, async: true }, theme).text,
				registeredTool.renderCall({ workflow: "./ci/sweep.js" }, theme).text,
				registeredTool.renderCall({ workflow: "review" }, theme).text,
				registeredTool.renderCall({ args: { agent: "probe", task: "Inspect" } }, theme).text,
				registeredTool.renderCall({ args: { action: "status" } }, theme).text,
				registeredTool.renderCall({ args: { workflow: "parallel", args: { tasks: [] } } }, theme).text,
			];
			const expected = ["subagent workflow (reply block) [async]", "subagent workflow ./ci/sweep.js", "subagent workflow review", "subagent probe", "subagent status", "subagent workflow parallel"];
			if (JSON.stringify(rows) !== JSON.stringify(expected)) throw new Error("expected " + JSON.stringify(expected) + ", got " + JSON.stringify(rows));
		`;
		execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" });
	});

	it("rejects model-sent workflowScript and workflowScriptPath on parent and fanout tools before execution", () => {
		const script = String.raw`
			import assert from "node:assert/strict";
			import { validateToolArguments } from "@earendil-works/pi-ai";
			import registerSubagentExtension from "./index.ts";
			import registerFanoutChildSubagentExtension from "./src/extension/fanout-child.ts";
			const tools = {};
			const makePi = (name) => new Proxy({
				events: { on() { return () => {}; }, emit() {} },
				registerTool(tool) { if (tool.name === "subagent") tools[name] = tool; },
				registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, getSessionName() {},
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			registerSubagentExtension(makePi("parent"));
			registerFanoutChildSubagentExtension(makePi("fanout"), { fanoutChild: true, depth: 1, fast: false });
			const expanded = [];
			const ctx = {
				cwd: process.cwd(), isIdle() { return false; }, hasUI: true,
				ui: { setToolsExpanded(value) { expanded.push(value); } },
				sessionManager: { getSessionId() { return "session-test"; }, getSessionFile() { return null; }, getBranch() { return []; }, buildContextEntries() { return []; } },
				modelRegistry: { getAvailable() { return []; } },
			};
			for (const tool of [tools.parent]) {
				const first = await tool.execute("model-script", { workflowScript: "return 1" }, new AbortController().signal, undefined, ctx);
				assert.equal(first.isError, true);
				assert.match(first.content[0].text, /workflowScript was removed.*subagent\(\{ workflow: true \}\)/);
				await assert.rejects(tool.execute("model-path", { workflowScriptPath: "ci/sweep.js" }, new AbortController().signal, undefined, ctx), /workflowScriptPath was removed.*workflow: "\.\/path\/to\/script\.js"/);
			}
			// The fanout child's typed launch tool declares neither field, so Pi's validation refuses both.
			for (const field of ["workflowScript", "workflowScriptPath"]) {
				assert.throws(() => validateToolArguments(tools.fanout, { type: "toolCall", id: "model", name: "subagent", arguments: { agent: "scout", task: "t", [field]: "x" } }), /must not have additional properties/);
			}
			assert.deepEqual(expanded, [], "rejected calls must not reach parent execution");
		`;
		execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" });
	});

	it("keeps registered tool errors actionable while successful results stay collapsed", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			const events = { on() { return () => {}; }, emit() {} };
			let registeredTool;
			const fakePi = new Proxy({
				events,
				registerTool(tool) { if (tool.name === "subagent") registeredTool = tool; },
				registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
				sendMessage() {}, getSessionName() { return undefined; },
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			registerSubagentExtension(fakePi);
			if (!registeredTool) throw new Error("tool not registered");

			const theme = { fg(_name, text) { return text; }, bold(text) { return text; } };
			const render = (text, isError) => registeredTool.renderResult({
				content: [{ type: "text", text }],
				details: { mode: "management", results: [] },
			}, { expanded: false }, theme, { isError, state: {} }).render(120).join("\n");

			const error = render("Agent configuration is invalid.\nSet tools to an array.\nRetry the subagent call.", true);
			if (!error.includes("Set tools to an array.")) throw new Error("error remediation was hidden: " + error);
			if (!error.includes("Retry the subagent call.")) throw new Error("error retry guidance was hidden: " + error);
			if (error.includes("3 lines")) throw new Error("error was collapsed: " + error);

			const success = render("Managed agents:\n- reviewer\n- writer", false);
			if (!success.includes("Managed agents: · 3 lines")) throw new Error("success summary was not collapsed: " + success);
			if (success.includes("- reviewer") || success.includes("- writer")) throw new Error("success details were not collapsed: " + success);
		`;

		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				"./test/support/register-loader.mjs",
				"--input-type=module",
				"--eval",
				script,
			],
			{ cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" },
		);
	});

	it("shows the user each teaching note: its first line folded, all of it expanded", () => {
		const script = String.raw`
			import assert from "node:assert/strict";
			import registerSubagentExtension from "./index.ts";
			import { renderSubagentResult } from "./src/tui/render.ts";
			const events = { on() { return () => {}; }, emit() {} };
			let registeredTool;
			const fakePi = new Proxy({
				events,
				registerTool(tool) { if (tool.name === "subagent") registeredTool = tool; },
				registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
				sendMessage() {}, getSessionName() { return undefined; },
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			registerSubagentExtension(fakePi);
			const theme = { fg(_name, text) { return text; }, bold(text) { return text; } };
			const details = { mode: "management", results: [] };
			const render = (content, expanded) => registeredTool.renderResult({ content, details }, { expanded }, theme, { isError: false, state: {} }).render(80);
			const reply = { type: "text", text: "Async: worker [r-1f3]" };
			const launch = { type: "text", text: "Next: {action:\"status\", id} checks it." };
			const workflow = { type: "text", text: "Workflow scripts: a statement body with top-level await.\nEvery runs.run item needs a stable key." };

			const plain = render([reply], false);
			assert.deepEqual(plain, renderSubagentResult({ content: [reply], details }, { expanded: false }, theme).render(80));

			const folded = render([reply, launch, workflow], false);
			assert.equal(folded[0], "Async: worker [r-1f3]");
			assert.equal(folded[1], "↳ Next: {action:\"status\", id} checks it.");
			assert.equal(folded[2], "↳ Workflow scripts: a statement body with top-level await.");
			assert.match(folded[3], /^Press .* to expand$/);
			assert.equal(folded.length, 4);

			const expanded = render([reply, launch, workflow], true).join("\n");
			assert.match(expanded, /Every runs\.run item needs a stable key\./);
			assert.doesNotMatch(expanded, /↳/);
		`;

		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				"./test/support/register-loader.mjs",
				"--input-type=module",
				"--eval",
				script,
			],
			{ cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" },
		);
	});

	it("shows what the guide taught in the folded row, and the full text expanded", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-guide-view-"));
		const script = String.raw`
			import assert from "node:assert/strict";
			import registerSubagentExtension from "./index.ts";
			const register = () => {
				let registered;
				registerSubagentExtension(new Proxy({
					events: { on() { return () => {}; }, emit() {} },
					registerTool(tool) { if (tool.name === "subagent") registered = tool; },
					registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, getSessionName() {},
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } }));
				return registered;
			};
			let registeredTool = register();
			const ctx = { cwd: process.cwd(), hasUI: false, sessionManager: { getSessionId() { return "guide-view"; }, getSessionFile() { return null; }, buildContextEntries() { return []; } }, modelRegistry: { getAvailable() { return []; } } };
			const theme = { fg(_name, text) { return text; }, bold(text) { return text; } };
			const row = async (args, expanded = false) => {
				const result = await registeredTool.execute("guide-view", args, new AbortController().signal, undefined, ctx);
				const context = { isError: false, state: {} };
				const call = registeredTool.renderCall(args, theme, context);
				const lines = registeredTool.renderResult(result, { expanded }, theme, context).render(200).map((line) => line.trimEnd());
				return { result, call: call.render(200)[0].trimEnd(), lines };
			};

			const first = await row({});
			assert.equal(first.call, "subagent guide");
			assert.match(first.lines[0], /^↳ guide \(~[\d,]+ tok, once\)$/);
			assert.match(first.lines[1], /^   Launch  subagent\(\{agent, task, …\}\) · cwd · .* · timeoutMs$/);
			assert.ok(first.lines[1].length <= 96, first.lines[1]);
			assert.equal(first.lines[2], "   Manage  status · steer · resume · stop · reply · wait");
			assert.match(first.lines[3], /^   Agents  \S+(, \S+)*$/);
			assert.match(first.lines[4], /^Press .* to read it all$/);
			assert.equal(first.lines.length, 5);
			assert.match(first.result.content[0].text, /^subagent guide\. /);
			assert.doesNotMatch(first.result.content[0].text, /↳|tok, once/);

			const again = await row({ action: "guide" });
			assert.equal(again.call, "subagent guide");
			assert.match(again.lines[0], /^↳ guide \(~[\d,]+ tok, again\)$/);
			assert.deepEqual(again.lines.slice(1, 4).map((line) => line.slice(0, 11)), ["   Launch  ", "   Manage  ", "   Agents  "]);
			assert.match(again.lines[4], /^Press .* to read it all$/);
			assert.equal(again.lines.length, 5);

			const section = await row({ action: "guide", topic: "workflows/parallel-sequential-lanes" });
			assert.deepEqual(section.lines.slice(0, 2), ["↳ Parallel sequential lanes", "   For a bounded set of independent chains, runs.lanes(...) removes the mechanical loop that would otherwise connect each lane's stages."]);
			assert.match(section.lines[2], /^Press .* to read it$/);
			assert.equal(section.lines.length, 3);

			const configuration = await row({ action: "guide", topic: "configuration/mainwindowrenderer" });
			assert.deepEqual(configuration.lines.slice(0, 2), ["↳ mainWindowRenderer", "   Controls only the main chat subagent call/result renderer."]);

			const action = await row({ action: "guide", topic: "schedule" });
			assert.equal(action.lines[0], "↳ schedule");
			assert.match(action.lines[1], /^   schedule\.create: name or id, /);
			assert.match(action.lines[2], /^Press .* to read it$/);
			assert.equal(action.lines.length, 3);

			const expanded = (await row({ action: "guide", topic: "workflows/parallel-sequential-lanes" }, true)).lines.join("\n");
			assert.match(expanded, /### Parallel sequential lanes/);
			assert.match(expanded, /runs\.lanes\(\[/);
			assert.doesNotMatch(expanded, /^↳/m);

			registeredTool = register();
			const failed = await row({ action: "get", agent: "nope" });
			assert.equal(failed.result.isError, true);
			assert.match(failed.result.content[1].text, /^subagent guide\. /);
			const guideAt = failed.lines.findIndex((line) => line.startsWith("↳ guide ("));
			assert.match(failed.lines[guideAt], /^↳ guide \(~[\d,]+ tok, once\)$/);
			assert.deepEqual(failed.lines.slice(guideAt + 1, guideAt + 4).map((line) => line.slice(0, 11)), ["   Launch  ", "   Manage  ", "   Agents  "]);
			assert.equal(failed.lines.some((line) => line.startsWith("↳ subagent guide")), false);
		`;

		try {
			execFileSync(
				process.execPath,
				["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script],
				{ cwd: projectRoot, env: parentToolEnv(agentDir), stdio: "pipe" },
			);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	});

	it("keeps the folded guide row within compactResultMaxLines, and stable when expanded in summary display", () => {
		const guideRows = (subagentConfig: object) => {
			const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-guide-config-"));
			try {
				const configDir = path.join(agentDir, "extensions", "subagent");
				fs.mkdirSync(configDir, { recursive: true });
				fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(subagentConfig), "utf-8");
				const script = String.raw`
					import registerSubagentExtension from "./index.ts";
					let tool;
					registerSubagentExtension(new Proxy({
						events: { on() { return () => {}; }, emit() {} },
						registerTool(registered) { if (registered.name === "subagent") tool = registered; },
						registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, getSessionName() {},
					}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } }));
					const ctx = { cwd: process.cwd(), hasUI: false, sessionManager: { getSessionId() { return "guide-config"; }, getSessionFile() { return null; }, buildContextEntries() { return []; } }, modelRegistry: { getAvailable() { return []; } } };
					const theme = { fg(_name, text) { return text; }, bold(text) { return text; } };
					const result = await tool.execute("guide", {}, new AbortController().signal, undefined, ctx);
					const render = (expanded) => tool.renderResult(result, { expanded }, theme, { isError: false, state: {} }).render(200).map((line) => line.trimEnd());
					process.stdout.write(JSON.stringify({ folded: render(false), expanded: render(true) }));
				`;
				return JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env: parentToolEnv(agentDir), encoding: "utf-8" })) as { folded: string[]; expanded: string[] };
			} finally {
				fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
			}
		};

		const capped = guideRows({ mainWindowRenderer: { compactResultMaxLines: 4 } });
		assert.equal(capped.folded.length, 4);
		assert.match(capped.folded[0]!, /^↳ guide \(~[\d,]+ tok, once\)$/);
		assert.match(capped.folded[3]!, /^… 2 rows hidden · Press .* to expand$/);
		assert.match(capped.expanded.join("\n"), /^subagent guide\. /);

		const summary = guideRows({ inlineToolDisplay: "summary" });
		assert.equal(summary.folded.length, 1);
		assert.match(summary.folded[0]!, /^↳ guide \(~[\d,]+ tok, once\)$/);
		assert.deepEqual(summary.expanded, summary.folded);
	});

	it("rejects blank action at the public executor boundary", () => {
		const script = String.raw`
			import assert from "node:assert/strict";
			import registerSubagentExtension from "./index.ts";
			const events = { on() { return () => {}; }, emit() {} };
			let registeredTool;
			const fakePi = new Proxy({
				events,
				registerTool(tool) { if (tool.name === "subagent") registeredTool = tool; },
				registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, getSessionName() {},
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			registerSubagentExtension(fakePi);
			if (!registeredTool) throw new Error("tool not registered");
			const blank = await registeredTool.execute("blank-action", { action: "", agent: "reviewer" }, new AbortController().signal, undefined, { cwd: process.cwd(), hasUI: false, sessionManager: { buildContextEntries() { return []; } } });
			assert.equal(blank.isError, true);
			assert.match(blank.content[0].text, /action must be a non-empty/);
		`;

		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				"./test/support/register-loader.mjs",
				"--input-type=module",
				"--eval",
				script,
			],
			{ cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" },
		);
	});

	it("does not animate foreground results on a timer", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			const events = { on() { return () => {}; }, emit() {} };
			let registeredTool;
			const fakePi = new Proxy({
				events,
				registerTool(tool) { if (tool.name === "subagent") registeredTool = tool; },
				registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
				sendMessage() {}, getSessionName() { return undefined; },
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			registerSubagentExtension(fakePi);
			if (!registeredTool) throw new Error("tool not registered");
			let invalidations = 0;
			let legacyTicks = 0;
			const context = {
				state: { subagentResultAnimationTimer: setInterval(() => { legacyTicks += 1; }, 10) },
				invalidate() { invalidations += 1; },
			};
			registeredTool.renderResult({
				content: [{ type: "text", text: "running" }],
				details: {
					mode: "single",
					results: [{
						agent: "worker", task: "quiet", exitCode: 0, messages: [],
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
						progress: { status: "running", index: 0, agent: "worker", toolCount: 0, tokens: 0, durationMs: 0 },
					}],
				},
			}, { expanded: false }, { fg(_name, text) { return text; }, bold(text) { return text; } }, context);
			await new Promise((resolve) => setTimeout(resolve, 120));
			if (context.state.subagentResultAnimationTimer) clearInterval(context.state.subagentResultAnimationTimer);
			if (context.state.subagentResultAnimationTimer !== undefined) throw new Error("legacy timer was not cleared");
			if (legacyTicks !== 0) throw new Error("legacy timer ticked " + legacyTicks + " times");
			if (invalidations !== 0) throw new Error("foreground result invalidated " + invalidations + " times");
		`;

		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				"./test/support/register-loader.mjs",
				"--input-type=module",
				"--eval",
				script,
			],
			{ cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" },
		);
	});

	it("keeps summary inline tool display to one stable row for every supported state", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-inline-display-config-"));
		try {
			const configDir = path.join(agentDir, "extensions", "subagent");
			fs.mkdirSync(configDir, { recursive: true });
			fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ inlineToolDisplay: "summary" }), "utf-8");

			const script = String.raw`
				import registerSubagentExtension from "./index.ts";
				const events = { on() { return () => {}; }, emit() {} };
				let registeredTool;
				const fakePi = new Proxy({
					events,
					registerTool(tool) { if (tool.name === "subagent") registeredTool = tool; },
					registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, getSessionName() {},
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				registerSubagentExtension(fakePi);
				if (!registeredTool) throw new Error("tool not registered");
				const theme = { fg(_name, text) { return text; }, bold(text) { return text; } };
				const base = {
					agent: "delegate", task: "quiet", messages: [],
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				};
				const running = registeredTool.renderResult({
					content: [{ type: "text", text: "partial output that must not appear" }],
					details: { mode: "single", results: [{ ...base, exitCode: 0, progress: { status: "running", index: 0, agent: "delegate", toolCount: 2, tokens: 300, durationMs: 20_000 } }] },
				}, { expanded: false, isPartial: true }, theme, { state: {} }).render(120);
				const asyncSingle = registeredTool.renderResult({
					content: [{ type: "text", text: "Async: delegate [single-run]" }],
					details: { mode: "single", runId: "single-run", asyncId: "single-run", asyncDir: "/tmp/single-run", results: [] },
				}, { expanded: false }, theme, { state: {} }).render(120);
				const asyncChain = registeredTool.renderResult({
					content: [{ type: "text", text: "Async chain [chain-run]" }],
					details: { mode: "chain", runId: "chain-run", asyncId: "chain-run", asyncDir: "/tmp/chain-run", results: [] },
				}, { expanded: false }, theme, { state: {} }).render(120);
				const completed = registeredTool.renderResult({
					content: [{ type: "text", text: "completed output that must not appear" }],
					details: { mode: "single", results: [{ ...base, exitCode: 0 }] },
				}, { expanded: true, isPartial: false }, theme, { state: {} }).render(120);
				const stopped = registeredTool.renderResult({
					content: [{ type: "text", text: "cancelled output that must not appear" }],
					details: { mode: "single", results: [{ ...base, exitCode: 1, stopped: true, error: "Cancelled by user" }] },
				}, { expanded: true, isPartial: false }, theme, { state: {} }).render(120);
				const paused = registeredTool.renderResult({
					content: [{ type: "text", text: "paused output that must not appear" }],
					details: { mode: "single", results: [{ ...base, exitCode: 1, interrupted: true }] },
				}, { expanded: true, isPartial: false }, theme, { state: {} }).render(120);
				const failed = registeredTool.renderResult({
					content: [{ type: "text", text: "failed output that must not appear" }],
					details: { mode: "single", results: [{ ...base, exitCode: 1, stopped: false }] },
				}, { expanded: true, isPartial: false }, theme, { state: {} }).render(120);
				const failedWithPaused = registeredTool.renderResult({
					content: [{ type: "text", text: "aggregate output that must not appear" }],
					details: { mode: "parallel", results: [{ ...base, agent: "paused", exitCode: 1, interrupted: true }, { ...base, agent: "failed", exitCode: 1, stopped: false }] },
				}, { expanded: true, isPartial: false }, theme, { state: {} }).render(120);
				const failedWithStopped = registeredTool.renderResult({
					content: [{ type: "text", text: "aggregate output that must not appear" }],
					details: { mode: "parallel", results: [{ ...base, agent: "stopped", exitCode: 1, stopped: true }, { ...base, agent: "failed", exitCode: 1, stopped: false }] },
				}, { expanded: true, isPartial: false }, theme, { state: {} }).render(120);
				const contextError = registeredTool.renderResult({
					content: [{ type: "text", text: "Agent configuration is invalid." }],
					details: { mode: "management", results: [] },
				}, { expanded: false, isPartial: false }, theme, { isError: true, state: {} }).render(120);
				if (running.length !== 1 || running[0] !== "● delegate · running") throw new Error("unexpected running summary: " + JSON.stringify(running));
				if (asyncSingle.length !== 1 || asyncSingle[0] !== "● single · running") throw new Error("unexpected async single summary: " + JSON.stringify(asyncSingle));
				if (asyncChain.length !== 1 || asyncChain[0] !== "● chain · running") throw new Error("unexpected async chain summary: " + JSON.stringify(asyncChain));
				if (completed.length !== 1 || completed[0] !== "✓ delegate · completed") throw new Error("unexpected completed summary: " + JSON.stringify(completed));
				if (stopped.length !== 1 || stopped[0] !== "■ delegate · stopped") throw new Error("unexpected stopped summary: " + JSON.stringify(stopped));
				if (paused.length !== 1 || paused[0] !== "■ delegate · paused") throw new Error("unexpected paused summary: " + JSON.stringify(paused));
				if (failed.length !== 1 || failed[0] !== "✗ delegate · failed") throw new Error("unexpected failed summary: " + JSON.stringify(failed));
				if (failedWithPaused.length !== 1 || failedWithPaused[0] !== "✗ parallel · failed") throw new Error("unexpected paused aggregate summary: " + JSON.stringify(failedWithPaused));
				if (failedWithStopped.length !== 1 || failedWithStopped[0] !== "✗ parallel · failed") throw new Error("unexpected stopped aggregate summary: " + JSON.stringify(failedWithStopped));
				if (contextError.length !== 1 || contextError[0] !== "✗ management · failed") throw new Error("unexpected context error summary: " + JSON.stringify(contextError));
			`;
			const env = parentToolEnv();
			env.PI_CODING_AGENT_DIR = agentDir;
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env, stdio: "pipe" });
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("uses configured main-window renderer spacing for call rows", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-renderer-density-config-"));
		try {
			const configDir = path.join(agentDir, "extensions", "subagent");
			fs.mkdirSync(configDir, { recursive: true });
			fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ mainWindowRenderer: { horizontalSpacing: 0 } }), "utf-8");

			const script = String.raw`
				import registerSubagentExtension from "./index.ts";
				const events = { on() { return () => {}; }, emit() {} };
				let registeredTool;
				const fakePi = new Proxy({
					events,
					registerTool(tool) { if (tool.name === "subagent") registeredTool = tool; },
					registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, getSessionName() {},
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				registerSubagentExtension(fakePi);
				if (!registeredTool) throw new Error("tool not registered");
				const theme = { fg(_name, text) { return text; }, bold(text) { return text; } };
				const call = registeredTool.renderCall({ agent: "worker", async: true }, theme).render(120).map((line) => line.trimEnd());
				if (call.length !== 1 || call[0] !== "subagentworker[async]") throw new Error("unexpected call row: " + JSON.stringify(call));
			`;
			const env = parentToolEnv();
			env.PI_CODING_AGENT_DIR = agentDir;
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env, stdio: "pipe" });
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("uses configured main-window renderer density for slash results", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-slash-renderer-density-config-"));
		try {
			const configDir = path.join(agentDir, "extensions", "subagent");
			fs.mkdirSync(configDir, { recursive: true });
			fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ mainWindowRenderer: { horizontalSpacing: 0, compactResultMaxLines: 3 } }), "utf-8");

			const script = String.raw`
				import registerSubagentExtension from "./index.ts";
				const events = { on() { return () => {}; }, emit() {} };
				let slashRenderer;
				const fakePi = new Proxy({
					events,
					registerTool() {}, registerCommand() {}, registerShortcut() {}, sendMessage() {}, getSessionName() {},
					registerMessageRenderer(type, renderer) { if (type === "subagent-slash-result") slashRenderer = renderer; },
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				registerSubagentExtension(fakePi);
				if (!slashRenderer) throw new Error("slash renderer not registered");
				const result = slashRenderer({ details: {
					requestId: "slash-density",
					result: { content: [{ type: "text", text: "done" }], details: { mode: "parallel", results: [
						{ agent: "scout", task: "a", exitCode: 0, messages: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } },
						{ agent: "reviewer", task: "b", exitCode: 0, messages: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } },
						{ agent: "writer", task: "c", exitCode: 0, messages: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } },
					] } },
				} }, { expanded: false }, { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } });
				const lines = result.render(120);
				if (lines.length !== 6) throw new Error("expected outer spacer, box rows, and three capped result rows: " + JSON.stringify(lines));
				if (!lines[4].includes("rows hidden")) throw new Error("compact cap was not applied: " + JSON.stringify(lines));
			`;
			const env = parentToolEnv();
			env.PI_CODING_AGENT_DIR = agentDir;
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env, stdio: "pipe" });
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("rerenders slash results with the active theme after an appearance change", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-slash-renderer-theme-"));
		try {
			const script = String.raw`
				import registerSubagentExtension from "./index.ts";
				const handlers = new Map();
				const events = { on() { return () => {}; }, emit() {} };
				let slashRenderer;
				const fakePi = new Proxy({
					events,
					on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
					registerTool() {}, registerCommand() {}, registerShortcut() {}, sendMessage() {}, getSessionName() {},
					registerMessageRenderer(type, renderer) { if (type === "subagent-slash-result") slashRenderer = renderer; },
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				const lightTheme = {
					fg(name, text) { return "light-fg(" + name + ":" + text + ")"; },
					bg(name, text) { return "light-bg(" + name + ":" + text + ")"; },
					bold(text) { return "light-bold(" + text + ")"; },
				};
				const darkTheme = {
					fg(name, text) { return "dark-fg(" + name + ":" + text + ")"; },
					bg(name, text) { return "dark-bg(" + name + ":" + text + ")"; },
					bold(text) { return "dark-bold(" + text + ")"; },
				};
				let currentTheme = lightTheme;
				const ui = {
					get theme() { return currentTheme; },
					setWidget() {}, requestRender() {},
					onTerminalInput() { return () => {}; },
					setStatus() {}, notify() {},
				};
				const ctx = {
					cwd: process.cwd(), isIdle() { return false; }, hasUI: true, ui,
					sessionManager: { getSessionId() { return "slash-theme-session"; }, getSessionFile() { return null; }, getEntries() { return []; }, buildContextEntries() { return []; } },
					modelRegistry: { getAvailable() { return []; } },
				};
				registerSubagentExtension(fakePi);
				for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
				if (!slashRenderer) throw new Error("slash renderer not registered");
				const component = slashRenderer({ details: {
					requestId: "slash-theme",
					result: { content: [{ type: "text", text: "done" }], details: { mode: "single", results: [
						{ agent: "worker", task: "theme", exitCode: 0, messages: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } },
					] } },
				} }, { expanded: false }, lightTheme);
				const lightLines = component.render(120).join("\\n");
				if (!lightLines.includes("light-bg(toolSuccessBg:")) throw new Error("initial theme was not rendered: " + lightLines);

				currentTheme = darkTheme;
				const darkLines = component.render(120).join("\\n");
				if (!darkLines.includes("dark-bg(toolSuccessBg:")) throw new Error("active theme was not rendered after appearance change: " + darkLines);
				if (darkLines.includes("light-bg(toolSuccessBg:")) throw new Error("slash result retained stale theme: " + darkLines);
				for (const handler of handlers.get("session_shutdown") ?? []) await handler();
			`;
			const env = parentToolEnv(agentDir);
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env, stdio: "pipe" });
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("registers no slash commands or shortcut when enableSlashCommands is false, and keeps the subagent tool", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			const registered = { tools: [], commands: [], shortcuts: [] };
			const fakePi = new Proxy({
				events: { on() { return () => {}; }, emit() {} },
				registerTool(tool) { registered.tools.push(tool.name); },
				registerCommand(name) { registered.commands.push(name); },
				registerShortcut(key) { registered.shortcuts.push(key); },
				registerMessageRenderer() {}, sendMessage() {}, getSessionName() { return undefined; },
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			registerSubagentExtension(fakePi);
			process.stdout.write(JSON.stringify(registered));
		`;
		const register = (config: object) => {
			const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-slash-commands-config-"));
			try {
				const configDir = path.join(agentDir, "extensions", "subagent");
				fs.mkdirSync(configDir, { recursive: true });
				fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ foregroundDetachShortcut: "ctrl+alt+d", ...config }), "utf-8");
				const output = execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env: parentToolEnv(agentDir), encoding: "utf-8" });
				return JSON.parse(output) as { tools: string[]; commands: string[]; shortcuts: string[] };
			} finally {
				fs.rmSync(agentDir, { recursive: true, force: true });
			}
		};
		const defaults = register({});
		assert.ok(defaults.commands.includes("run") && defaults.commands.includes("subagents-watchdog") && defaults.commands.includes("prompt-workflow"));
		assert.deepEqual(defaults.shortcuts, ["ctrl+alt+d"]);
		const disabled = register({ enableSlashCommands: false });
		assert.deepEqual(disabled.commands, []);
		assert.deepEqual(disabled.shortcuts, []);
		assert.deepEqual(disabled.tools, defaults.tools);
		assert.ok(disabled.tools.includes("subagent"));
	});

	it("yields the wait action for an owned nested supervisor request", () => {
		const script = String.raw`
			import assert from "node:assert/strict";
			import * as fs from "node:fs";
			import * as path from "node:path";
			import registerSubagentExtension from "./index.ts";
			import { updateActiveRunIndex } from "./src/runs/background/active-run-index.ts";
			import { ensureSupervisorChannelDir, resolveSupervisorChannelDir } from "./src/intercom/native-supervisor-channel.ts";
			import { DIRS, INTERCOM_DETACH_REQUEST_EVENT } from "./src/shared/types.ts";

			const handlers = new Map();
			const eventHandlers = new Map();
			const events = {
				on(channel, handler) {
					eventHandlers.set(channel, [...(eventHandlers.get(channel) ?? []), handler]);
					return () => eventHandlers.set(channel, (eventHandlers.get(channel) ?? []).filter((candidate) => candidate !== handler));
				},
				emit(channel, payload) { for (const handler of eventHandlers.get(channel) ?? []) handler(payload); },
			};
			let subagentTool;
			const fakePi = new Proxy({
				events,
				on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
				registerTool(tool) { if (tool.name === "subagent") subagentTool = tool; },
				registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, getSessionName() {},
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });

			const runId = "workflow-root-" + crypto.randomUUID();
			const requestId = "nested-request-" + crypto.randomUUID();
			const runtimeSessionId = "owner-runtime-" + crypto.randomUUID();
			const ownerSessionId = "owner-session-" + crypto.randomUUID();
			const asyncDir = path.join(DIRS.async, runId);
			const channelDir = resolveSupervisorChannelDir("nested-reviewer-run", "reviewer", 0);
			const requestFile = path.join(channelDir, "requests", requestId + ".json");
			const ctx = {
				cwd: process.cwd(), isIdle() { return false; }, hasUI: false,
				sessionManager: {
					getSessionId() { return ownerSessionId; },
					getSessionFile() { return runtimeSessionId; },
					getEntries() { return []; },
					buildContextEntries() { return []; },
				},
				modelRegistry: { getAvailable() { return []; } },
			};

			try {
				fs.mkdirSync(asyncDir, { recursive: true });
				fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
					runId, sessionId: runtimeSessionId, mode: "workflow", state: "running",
					startedAt: Date.now(), lastUpdate: Date.now(), cwd: process.cwd(), pid: process.pid,
					steps: [{ agent: "worker", status: "running", index: 0 }],
				}), "utf-8");
				updateActiveRunIndex(asyncDir, "running");
				registerSubagentExtension(fakePi);
				for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
				if (!subagentTool) throw new Error("subagent tool not registered");

				const startedAt = Date.now();
				const waiting = subagentTool.execute("nested-supervisor", { action: "wait", id: runId, timeoutMs: 1500 }, new AbortController().signal, undefined, ctx);
				await new Promise((resolve) => setTimeout(resolve, 25));
				ensureSupervisorChannelDir(channelDir);
				fs.writeFileSync(requestFile, JSON.stringify({
					type: "subagent.supervisor.request", id: requestId, createdAt: Date.now(), expiresAt: Date.now() + 60_000,
					reason: "need_decision", message: "Choose the safe path", expectsReply: true,
					orchestratorSessionId: ownerSessionId, runId: "nested-reviewer-run", agent: "reviewer", childIndex: 0,
				}), "utf-8");
				events.emit(INTERCOM_DETACH_REQUEST_EVENT, { requestId, runId: "nested-reviewer-run", agent: "reviewer", childIndex: 0 });

				const result = await waiting;
				assert.equal(result.isError, undefined);
				assert.deepEqual(result.details.wait, {
					reason: "supervisor_request", timedOut: false, activeRunIds: [runId], activeProviderItems: [],
				});
				assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "running");
				assert.ok(Date.now() - startedAt < 1200, "the wait did not yield promptly");
			} finally {
				for (const handler of handlers.get("session_shutdown") ?? []) await handler();
				fs.rmSync(asyncDir, { recursive: true, force: true });
				fs.rmSync(channelDir, { recursive: true, force: true });
			}
		`;
		execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" });
	});

	it("does not restore the async widget from tool results when asyncWidget is disabled", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-async-widget-config-"));
		try {
			const configDir = path.join(agentDir, "extensions", "subagent");
			fs.mkdirSync(configDir, { recursive: true });
			fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ asyncWidget: false }), "utf-8");
			const script = String.raw`
				import registerSubagentExtension from "./index.ts";
				const eventHandlers = new Map();
				const handlers = new Map();
				const events = { on(channel, handler) { eventHandlers.set(channel, handler); return () => {}; }, emit() {} };
				const fakePi = new Proxy({
					events,
					on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
					registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
					sendMessage() {}, getSessionName() { return undefined; },
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				const widgets = [];
				const ctx = {
					cwd: process.cwd(), isIdle() { return false; }, hasUI: true,
					ui: { setWidget(key, value) { widgets.push({ key, value }); }, requestRender() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } },
					sessionManager: { getSessionId() { return "session-widget"; }, getSessionFile() { return null; }, getEntries() { return []; }, buildContextEntries() { return []; } },
					modelRegistry: { getAvailable() { return []; } },
				};
				registerSubagentExtension(fakePi);
				for (const handler of handlers.get("session_start")) await handler({}, ctx);
				widgets.length = 0;
				eventHandlers.get("subagent:async-started")({ id: "widget-run", pid: 1, sessionId: "session-widget", mode: "single", agent: "worker", asyncDir: "/tmp/widget-run" });
				for (const handler of handlers.get("tool_result")) await handler({ toolName: "subagent" }, ctx);
				const asyncWidgets = widgets.filter((entry) => entry.key === "subagent-async");
				if (asyncWidgets.length < 2 || asyncWidgets.some((entry) => entry.value !== undefined)) throw new Error("async widget rendered despite disabled config: " + JSON.stringify(asyncWidgets));
				for (const handler of handlers.get("session_shutdown")) await handler();
			`;
			const env = parentToolEnv();
			env.PI_CODING_AGENT_DIR = agentDir;
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env, stdio: "pipe" });
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("mounts the async widget with its configured fold and layout", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-async-widget-collapsed-config-"));
		try {
			const configDir = path.join(agentDir, "extensions", "subagent");
			fs.mkdirSync(configDir, { recursive: true });
			fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ asyncWidgetCollapsed: true, asyncWidgetLayout: "rows" }), "utf-8");
			const script = String.raw`
				import registerSubagentExtension from "./index.ts";
				const eventHandlers = new Map();
				const handlers = new Map();
				const events = { on(channel, handler) { eventHandlers.set(channel, handler); return () => {}; }, emit() {} };
				const fakePi = new Proxy({
					events,
					on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
					registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
					sendMessage() {}, getSessionName() { return undefined; },
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				let widget;
				const ctx = {
					cwd: process.cwd(), isIdle() { return false; }, hasUI: true,
					ui: {
						setWidget(key, value) { if (key === "subagent-async") widget = value; },
						requestRender() {}, getToolsExpanded() { return false; },
						theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } },
					},
					sessionManager: { getSessionId() { return "session-widget"; }, getSessionFile() { return null; }, getEntries() { return []; }, buildContextEntries() { return []; } },
					modelRegistry: { getAvailable() { return []; } },
				};
				registerSubagentExtension(fakePi);
				for (const handler of handlers.get("session_start")) await handler({}, ctx);
				eventHandlers.get("subagent:async-started")({ id: "widget-run", pid: 1, sessionId: "session-widget", mode: "single", agent: "worker", asyncDir: "/tmp/widget-run" });
				if (!widget) throw new Error("async widget was not mounted");
				const component = widget({ requestRender() {} }, ctx.ui.theme);
				const lines = component.render(120);
				if (lines.length !== 1) throw new Error("configured collapsed widget must render one line: " + JSON.stringify(lines));
				component.handleMouse({ type: "click", button: "left", y: 0, shift: false, alt: false, ctrl: false });
				const unfolded = component.render(120);
				if (unfolded.length !== 2 || !unfolded[0].includes("Async agents")) throw new Error("configured rows layout must render a header and one line for the run: " + JSON.stringify(unfolded));
				for (const handler of handlers.get("session_shutdown")) await handler();
			`;
			const env = parentToolEnv(agentDir);
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env, stdio: "pipe" });
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("shows active async work in the under-editor widget when FleetView is enabled", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-async-widget-fleet-"));
		try {
			const configDir = path.join(agentDir, "extensions", "subagent");
			fs.mkdirSync(configDir, { recursive: true });
			fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ fleetView: true }), "utf-8");
			const script = String.raw`
				import registerSubagentExtension from "./index.ts";
				const eventHandlers = new Map();
				const handlers = new Map();
				const events = { on(channel, handler) { eventHandlers.set(channel, handler); return () => {}; }, emit() {} };
				const fakePi = new Proxy({
					events,
					on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
					registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
					sendMessage() {}, getSessionName() { return undefined; },
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				const widgets = [];
				const ctx = {
					cwd: process.cwd(), isIdle() { return false; }, hasUI: true,
					ui: { setWidget(key, value) { widgets.push({ key, value }); }, requestRender() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } },
					sessionManager: { getSessionId() { return "session-widget"; }, getSessionFile() { return null; }, getEntries() { return []; }, buildContextEntries() { return []; } },
					modelRegistry: { getAvailable() { return []; } },
				};
				registerSubagentExtension(fakePi);
				for (const handler of handlers.get("session_start")) await handler({}, ctx);
				widgets.length = 0;
				eventHandlers.get("subagent:async-started")({ id: "widget-run", pid: 1, sessionId: "session-widget", mode: "workflow", agent: "worker", asyncDir: "/tmp/widget-run" });
				for (const handler of handlers.get("tool_result")) await handler({ toolName: "subagent" }, ctx);
				const asyncWidgets = widgets.filter((entry) => entry.key === "subagent-async");
				if (!asyncWidgets.some((entry) => entry.value !== undefined)) throw new Error("async widget was not rendered with FleetView enabled: " + JSON.stringify(asyncWidgets));
				for (const handler of handlers.get("session_shutdown")) await handler();
			`;
			const env = parentToolEnv();
			env.PI_CODING_AGENT_DIR = agentDir;
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env, stdio: "pipe" });
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("restores indexed active status after a management tool result", () => {
		const script = String.raw`
			import * as fs from "node:fs";
			import * as path from "node:path";
			import registerSubagentExtension from "./index.ts";
			import { updateActiveRunIndex } from "./src/runs/background/active-run-index.ts";
			import { DIRS } from "./src/shared/types.ts";
			const eventHandlers = new Map();
			const handlers = new Map();
			const events = { on(channel, handler) { eventHandlers.set(channel, handler); return () => {}; }, emit() {} };
			const widgets = [];
			const herdrCommands = [];
			process.env.HERDR_ENV = "1";
			process.env.HERDR_PANE_ID = "w1:p1";
			const fakePi = new Proxy({
				events,
				on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
				exec(command, args) { herdrCommands.push({ command, args }); return Promise.resolve({ code: 0, stdout: "", stderr: "", killed: false }); },
				registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
				sendMessage() {}, getSessionName() { return undefined; },
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			const runId = "management-refresh-" + crypto.randomUUID();
			const sessionId = "session-" + runId;
			const ctx = {
				cwd: process.cwd(), isIdle() { return false; }, hasUI: true,
				ui: { setWidget(key, value) { widgets.push({ key, value }); }, requestRender() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } },
				sessionManager: { getSessionId() { return sessionId; }, getSessionFile() { return null; }, getEntries() { return []; }, buildContextEntries() { return []; } },
				modelRegistry: { getAvailable() { return []; } },
			};
			const asyncDir = path.join(DIRS.async, runId);
			fs.rmSync(asyncDir, { recursive: true, force: true });
			registerSubagentExtension(fakePi);
			for (const handler of handlers.get("session_start")) await handler({}, ctx);
			widgets.length = 0;
			fs.mkdirSync(asyncDir, { recursive: true });
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
				runId, sessionId, mode: "workflow", state: "running",
				startedAt: Date.now(), lastUpdate: Date.now(), cwd: process.cwd(), pid: process.pid,
			}), "utf-8");
			updateActiveRunIndex(asyncDir, "running");
			for (const handler of handlers.get("tool_result")) await handler({ toolName: "subagent_status" }, ctx);
			const fleetWidgets = widgets.filter((entry) => entry.key === "subagent-fleet-status");
			if (!fleetWidgets.some((entry) => typeof entry.value === "function")) throw new Error("management result did not restore active fleet status: " + JSON.stringify(fleetWidgets));
			// The coordinator stays visible while contributing no subagent leaf.
			if (!herdrCommands.some(({ args }) => args.includes("summary=⏳ 0 subagents"))) throw new Error("management result did not restore Herdr status: " + JSON.stringify(herdrCommands));
			const herdrCommandCount = herdrCommands.length;
			for (const handler of handlers.get("tool_result")) await handler({ toolName: "subagent" }, ctx);
			if (herdrCommands.length !== herdrCommandCount) throw new Error("unchanged active jobs redundantly refreshed Herdr status: " + JSON.stringify(herdrCommands));
			for (const handler of handlers.get("session_shutdown")) await handler();
			fs.rmSync(asyncDir, { recursive: true, force: true });
		`;
		execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" });
	});

	it("registers pi-web liveness for the current session and releases it on shutdown", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			import { currentCompletionOwnerId } from "./src/shared/completion-owner.ts";
			const handlers = new Map();
			const listeners = new Map();
			const events = {
				on(channel, handler) {
					let set = listeners.get(channel);
					if (!set) listeners.set(channel, set = new Set());
					set.add(handler);
					return () => set.delete(handler);
				},
				emit(channel, payload) {
					for (const handler of [...(listeners.get(channel) ?? [])]) handler(payload);
				},
			};
			const pi = new Proxy({
				events,
				on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
				registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
				sendMessage(message) { if (message.customType === "subagent-notify") sent.push(message); }, getSessionName() { return undefined; },
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			const sent = [];
			const sessionId = "liveness-" + crypto.randomUUID();
			const sessionFile = "/tmp/" + sessionId + ".jsonl";
			let provider;
			let released = 0;
			const registryKey = Symbol.for("@agegr/pi-web/session-liveness/v1");
			globalThis[registryKey] = {
				version: 1,
				register(value) {
					provider = value;
					return () => { released += 1; };
				},
			};
			const ctx = {
				cwd: process.cwd(), isIdle() { return false; }, hasUI: false,
				ui: { setWidget() {}, requestRender() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } },
				sessionManager: { getSessionId() { return sessionId; }, getSessionFile() { return sessionFile; }, getEntries() { return []; }, buildContextEntries() { return []; } },
				modelRegistry: { getAvailable() { return []; } },
			};
			registerSubagentExtension(pi);
			for (const handler of handlers.get("session_start")) await handler({ reason: "startup" }, ctx);
			if (provider?.name !== "pi-subagents" || provider?.sessionId !== sessionId || provider?.sessionFile !== sessionFile) {
				throw new Error("liveness provider did not preserve exact session identity: " + JSON.stringify(provider));
			}
			if (provider.isActive()) throw new Error("idle runtime reported live work");
			const completionOwnerId = currentCompletionOwnerId();
			events.emit("subagent:async-started", { id: "run-1", sessionId: sessionFile, completionOwnerId, mode: "single", agent: "worker", asyncDir: "/tmp/" + sessionId + "-run" });
			if (!provider.isActive()) throw new Error("queued async work was not reported live");
			events.emit("subagent:async-complete", { id: "run-1", sessionId: sessionFile, completionOwnerId, success: true, summary: "done" });
			if (!provider.isActive()) throw new Error("pending completion delivery was not reported live");
			const deliveryDeadline = Date.now() + 2000;
			while (sent.length === 0 && Date.now() < deliveryDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
			if (!provider.isActive()) throw new Error("an accepted completion wake was reported idle before Pi started it");
			for (const handler of handlers.get("message_start")) handler({ message: { role: "custom", ...sent[0] } });
			while (provider.isActive() && Date.now() < deliveryDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
			if (provider.isActive()) throw new Error("retained terminal work was reported live after delivery");
			for (const handler of handlers.get("session_shutdown")) await handler({ reason: "quit" });
			if (released !== 1) throw new Error("liveness registration was not released exactly once: " + released);
			delete globalThis[registryKey];
		`;
		execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" });
	});

	it("keeps independent extension runtimes active in one process", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			import { currentCompletionOwnerId } from "./src/shared/completion-owner.ts";
			process.env.PI_SUBAGENT_PARENT_SESSION = "stale-legacy-root";
			const completionOwnerId = currentCompletionOwnerId();
			function createRuntime(sessionId) {
				const eventListeners = new Map();
				const eventDeliveries = new Map();
				const handlers = new Map();
				const events = {
					on(channel, handler) {
						let listeners = eventListeners.get(channel);
						if (!listeners) eventListeners.set(channel, listeners = new Set());
						listeners.add(handler);
						return () => listeners.delete(handler);
					},
					emit(channel, payload) {
						for (const handler of [...(eventListeners.get(channel) ?? [])]) {
							eventDeliveries.set(channel, (eventDeliveries.get(channel) ?? 0) + 1);
							handler(payload);
						}
					},
				};
				const pi = new Proxy({
					events,
					on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
					registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
					sendMessage() {}, getSessionName() { return undefined; },
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				const sessionManager = {
					getSessionId() { return sessionId; },
					getSessionFile() { return "/tmp/" + sessionId + ".jsonl"; },
					getEntries() { return []; },
					buildContextEntries() { return []; },
				};
				const ctx = {
					cwd: process.cwd(), isIdle() { return false; }, hasUI: false,
					ui: { setWidget() {}, requestRender() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } },
					sessionManager,
					modelRegistry: { getAvailable() { return []; } },
				};
				return { pi, events, eventDeliveries, handlers, ctx };
			}

			const first = createRuntime("independent-first");
			registerSubagentExtension(first.pi);
			for (const handler of first.handlers.get("session_start")) await handler({ reason: "startup" }, first.ctx);
			if (process.env.PI_SUBAGENT_PARENT_SESSION !== undefined) throw new Error("first root retained a legacy parent identity");
			first.events.emit("subagent:async-complete", {
				id: "independent-baseline", agent: "worker", success: true, summary: "Baseline",
				exitCode: 0, timestamp: Date.now(), sessionId: "independent-first", completionOwnerId,
			});
			const baselineDeliveries = first.eventDeliveries.get("subagent:async-complete") ?? 0;
			if (baselineDeliveries === 0) throw new Error("first runtime did not register async-complete listeners");
			const second = createRuntime("independent-second");
			registerSubagentExtension(second.pi);
			for (const handler of second.handlers.get("session_start")) await handler({ reason: "startup" }, second.ctx);
			if (process.env.PI_SUBAGENT_PARENT_SESSION !== undefined) throw new Error("second root published a parent identity");

			for (const handler of first.handlers.get("agent_end")) await handler({}, first.ctx);
			first.events.emit("subagent:async-complete", {
				id: "independent-completion", agent: "worker", success: true, summary: "Done",
				exitCode: 0, timestamp: Date.now(), sessionId: "independent-first", completionOwnerId,
			});
			if (first.eventDeliveries.get("subagent:async-complete") !== baselineDeliveries * 2) {
				throw new Error("first runtime no longer received async-complete after second registration");
			}

			for (const handler of first.handlers.get("session_shutdown")) await handler();
			if (process.env.PI_SUBAGENT_PARENT_SESSION !== undefined) {
				throw new Error("independent shutdown restored a root parent session identity");
			}
			for (const handler of second.handlers.get("agent_end")) await handler({}, second.ctx);
			second.events.emit("subagent:async-complete", {
				id: "independent-second-completion", agent: "reviewer", success: true, summary: "Done",
				exitCode: 0, timestamp: Date.now(), sessionId: "independent-second", completionOwnerId,
			});
			if ((second.eventDeliveries.get("subagent:async-complete") ?? 0) === 0) {
				throw new Error("first runtime shutdown removed the second runtime's event subscription");
			}
			for (const handler of second.handlers.get("session_shutdown")) await handler();
			if (process.env.PI_SUBAGENT_PARENT_SESSION !== undefined) {
				throw new Error("final shutdown left a root parent session identity active");
			}

			const reverseFirst = createRuntime("reverse-first");
			const reverseSecond = createRuntime("reverse-second");
			registerSubagentExtension(reverseFirst.pi);
			registerSubagentExtension(reverseSecond.pi);
			for (const handler of reverseFirst.handlers.get("session_start")) await handler({ reason: "startup" }, reverseFirst.ctx);
			for (const handler of reverseSecond.handlers.get("session_start")) await handler({ reason: "startup" }, reverseSecond.ctx);
			for (const handler of reverseSecond.handlers.get("session_shutdown")) await handler();
			if (process.env.PI_SUBAGENT_PARENT_SESSION !== undefined) throw new Error("reverse shutdown restored a root identity");
			for (const handler of reverseFirst.handlers.get("agent_end")) await handler({}, reverseFirst.ctx);
			reverseFirst.events.emit("subagent:async-complete", {
				id: "reverse-completion", agent: "worker", success: true, summary: "Done",
				exitCode: 0, timestamp: Date.now(), sessionId: "reverse-first", completionOwnerId,
			});
			if ((reverseFirst.eventDeliveries.get("subagent:async-complete") ?? 0) === 0) throw new Error("reverse shutdown removed the surviving runtime subscription");
			for (const handler of reverseFirst.handlers.get("session_shutdown")) await handler();
			if (process.env.PI_SUBAGENT_PARENT_SESSION !== undefined) throw new Error("reverse final shutdown restored a root identity");
		`;

		execFileSync(
			process.execPath,
			["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script],
			{ cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" },
		);
	});

	it("keeps slash snapshots until the last independent runtime shuts down", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			import { buildSlashInitialResult, getSlashRenderableSnapshot } from "./src/slash/slash-live-state.ts";
			function createRuntime(sessionId) {
				const handlers = new Map();
				const events = { on() { return () => {}; }, emit() {} };
				const pi = new Proxy({
					events,
					on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
					registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
					sendMessage() {}, getSessionName() { return undefined; },
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				const ctx = {
					cwd: process.cwd(), isIdle() { return false; }, hasUI: false,
					ui: { setWidget() {}, requestRender() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } },
					sessionManager: { getSessionId() { return sessionId; }, getSessionFile() { return null; }, getEntries() { return []; }, buildContextEntries() { return []; } },
					modelRegistry: { getAvailable() { return []; } },
				};
				return { pi, handlers, ctx };
			}

			const first = createRuntime("slash-first");
			const second = createRuntime("slash-second");
			registerSubagentExtension(first.pi);
			for (const handler of first.handlers.get("session_start")) await handler({ reason: "startup" }, first.ctx);
			registerSubagentExtension(second.pi);
			for (const handler of second.handlers.get("session_start")) await handler({ reason: "startup" }, second.ctx);
			const details = buildSlashInitialResult("slash-isolation", { agent: "worker", task: "Keep this snapshot" });
			const liveVersion = getSlashRenderableSnapshot(details).version;
			if (liveVersion <= 0) throw new Error("slash snapshot was not populated");

			for (const handler of first.handlers.get("session_shutdown")) await handler({ reason: "shutdown" });
			if (getSlashRenderableSnapshot(details).version !== liveVersion) {
				throw new Error("one runtime shutdown cleared another active runtime's slash snapshot");
			}
			for (const handler of second.handlers.get("session_shutdown")) await handler({ reason: "shutdown" });
			if (getSlashRenderableSnapshot(details).version !== 0) {
				throw new Error("last runtime shutdown did not clear slash snapshots");
			}
		`;

		execFileSync(
			process.execPath,
			["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script],
			{ cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" },
		);
	});

	it("disposes pending completion notifications on session shutdown", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-notify-shutdown-"));
		const configDir = path.join(agentDir, "extensions", "subagent");
		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ completionBatch: { enabled: true, debounceMs: 150 } }), "utf-8");
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			import { currentCompletionOwnerId } from "./src/shared/completion-owner.ts";
			process.env.PI_OFFLINE = "1";
			const completionOwnerId = currentCompletionOwnerId();
			const pendingTimers = new Map();
			const realSetTimeout = globalThis.setTimeout;
			const realClearTimeout = globalThis.clearTimeout;
			globalThis.setTimeout = (handler) => {
				const token = {};
				pendingTimers.set(token, handler);
				return token;
			};
			globalThis.clearTimeout = (token) => pendingTimers.delete(token);
			const eventListeners = new Map();
			const events = {
				on(channel, handler) {
					let listeners = eventListeners.get(channel);
					if (!listeners) eventListeners.set(channel, listeners = new Set());
					listeners.add(handler);
					return () => listeners.delete(handler);
				},
				emit(channel, payload) {
					for (const handler of [...(eventListeners.get(channel) ?? [])]) handler(payload);
				},
			};
			const handlers = new Map();
			const sent = [];
			const fakePi = new Proxy({
				events,
				on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
				registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
				sendMessage(message) { sent.push(message); }, getSessionName() { return undefined; },
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			const ctx = {
				cwd: process.cwd(), isIdle() { return false; }, hasUI: false,
				ui: { setWidget() {}, requestRender() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } },
				sessionManager: { getSessionId() { return "notify-shutdown-session"; }, getSessionFile() { return null; }, getEntries() { return []; }, buildContextEntries() { return []; } },
				modelRegistry: { getAvailable() { return []; } },
			};
			registerSubagentExtension(fakePi);
			for (const handler of handlers.get("session_start")) await handler({}, ctx);
			sent.length = 0;
			events.emit("subagent:async-complete", {
				id: "shutdown-held-completion", agent: "worker", success: true, summary: "Done",
				exitCode: 0, timestamp: Date.now(), sessionId: "notify-shutdown-session", completionOwnerId,
			});
			if (sent.length !== 0) throw new Error("completion was not queued before shutdown");
			const heldTimers = [...pendingTimers.values()];
			if (heldTimers.length === 0) throw new Error("completion did not schedule a timer");
			for (const handler of handlers.get("session_shutdown")) await handler();
			if (pendingTimers.size !== 0) throw new Error("shutdown left completion timers pending");
			for (const handler of heldTimers) handler();
			if (sent.length !== 0) throw new Error("stale completion sent after shutdown");
			globalThis.setTimeout = realSetTimeout;
			globalThis.clearTimeout = realClearTimeout;
		`;

		try {
			const env = parentToolEnv();
			env.PI_CODING_AGENT_DIR = agentDir;
			execFileSync(
				process.execPath,
				["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script],
				{ cwd: projectRoot, env, stdio: "pipe" },
			);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("disposes pending completion notifications during runtime reload cleanup", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-notify-reload-"));
		const configDir = path.join(agentDir, "extensions", "subagent");
		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ completionBatch: { enabled: true, debounceMs: 150 } }), "utf-8");
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			import { currentCompletionOwnerId } from "./src/shared/completion-owner.ts";
			process.env.PI_OFFLINE = "1";
			const completionOwnerId = currentCompletionOwnerId();
			const pendingTimers = new Map();
			const realSetTimeout = globalThis.setTimeout;
			const realClearTimeout = globalThis.clearTimeout;
			globalThis.setTimeout = (handler) => {
				const token = {};
				pendingTimers.set(token, handler);
				return token;
			};
			globalThis.clearTimeout = (token) => pendingTimers.delete(token);
			const eventListeners = new Map();
			const events = {
				on(channel, handler) {
					let listeners = eventListeners.get(channel);
					if (!listeners) eventListeners.set(channel, listeners = new Set());
					listeners.add(handler);
					return () => listeners.delete(handler);
				},
				emit(channel, payload) {
					for (const handler of [...(eventListeners.get(channel) ?? [])]) handler(payload);
				},
			};
			const sessionManager = {
				getSessionId() { return "notify-reload-session"; },
				getSessionFile() { return null; },
				getEntries() { return []; },
				buildContextEntries() { return []; },
			};
			function createRuntime() {
				const handlers = new Map();
				const sent = [];
				const pi = new Proxy({
					events,
					on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
					registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
					sendMessage(message) { sent.push(message); }, getSessionName() { return undefined; },
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				const ctx = {
					cwd: process.cwd(), isIdle() { return false; }, hasUI: false,
					ui: { setWidget() {}, requestRender() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } },
					sessionManager,
					modelRegistry: { getAvailable() { return []; } },
				};
				return { pi, events, handlers, sent, ctx };
			}

			const oldRuntime = createRuntime();
			registerSubagentExtension(oldRuntime.pi);
			for (const handler of oldRuntime.handlers.get("session_start")) await handler({ reason: "startup" }, oldRuntime.ctx);
			const oldListenerCount = eventListeners.get("subagent:async-complete")?.size ?? 0;
			if (oldListenerCount === 0) throw new Error("old runtime did not register async-complete listeners");
			oldRuntime.sent.length = 0;
			const timersBeforeOldCompletion = new Set(pendingTimers.keys());
			oldRuntime.events.emit("subagent:async-complete", {
				id: "reload-held-completion", agent: "worker", success: true, summary: "Old",
				exitCode: 0, timestamp: Date.now(), sessionId: "notify-reload-session", completionOwnerId,
			});
			if (oldRuntime.sent.length !== 0) throw new Error("old completion was not queued before reload");
			const oldCompletionTimers = [...pendingTimers.entries()].filter(([token]) => !timersBeforeOldCompletion.has(token));
			if (oldCompletionTimers.length === 0) throw new Error("old completion did not schedule a timer");

			const newRuntime = createRuntime();
			registerSubagentExtension(newRuntime.pi);
			for (const handler of newRuntime.handlers.get("session_start")) await handler({ reason: "reload" }, newRuntime.ctx);
			if (eventListeners.get("subagent:async-complete")?.size !== oldListenerCount) {
				throw new Error("replacement runtime did not restore its event subscriptions");
			}
			for (const [, handler] of oldCompletionTimers) handler();
			if (oldRuntime.sent.length !== 0) throw new Error("stale completion sent after runtime cleanup");
			for (const handler of oldRuntime.handlers.get("session_shutdown")) await handler({ reason: "reload" });
			if (eventListeners.get("subagent:async-complete")?.size !== oldListenerCount
				|| process.env.PI_SUBAGENT_PARENT_SESSION !== undefined) {
				throw new Error("stale shutdown changed the replacement runtime");
			}

			const timersBeforeNewCompletion = new Set(pendingTimers.keys());
			newRuntime.events.emit("subagent:async-complete", {
				id: "reload-new-completion", agent: "reviewer", success: true, summary: "New",
				exitCode: 0, timestamp: Date.now(), sessionId: "notify-reload-session", completionOwnerId,
			});
			const newCompletionTimers = [...pendingTimers.entries()].filter(([token]) => !timersBeforeNewCompletion.has(token));
			if (newCompletionTimers.length === 0) throw new Error("new completion did not schedule a timer");
			for (const [token, handler] of newCompletionTimers) {
				pendingTimers.delete(token);
				handler();
			}
			if (newRuntime.sent.length !== 1) throw new Error("new notifier was not active after reload cleanup");
			for (const handler of newRuntime.handlers.get("session_shutdown")) await handler({ reason: "shutdown" });
			globalThis.setTimeout = realSetTimeout;
			globalThis.clearTimeout = realClearTimeout;
		`;

		try {
			const env = parentToolEnv();
			env.PI_CODING_AGENT_DIR = agentDir;
			execFileSync(
				process.execPath,
				["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script],
				{ cwd: projectRoot, env, stdio: "pipe" },
			);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("ignores the current stale UI context during runtime reload cleanup", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-stale-ui-reload-"));
		const configDir = path.join(agentDir, "extensions", "subagent");
		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ asyncWidget: false, fleetView: false }), "utf-8");
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			const handlers = new Map();
			const events = { on() { return () => {}; }, emit() {} };
			const fakePi = new Proxy({
				events,
				on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
				registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
				sendMessage() {}, getSessionName() { return undefined; },
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			let stale = false;
			const ctx = {
				cwd: process.cwd(),
				isIdle() { return false; }, get hasUI() {
					if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
					return true;
				},
				ui: {
					setWidget() {}, requestRender() {}, setToolsExpanded() {}, getToolsExpanded() { return false; },
					theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } },
				},
				sessionManager: { getSessionId() { return "stale-ui-session"; }, getSessionFile() { return null; }, getEntries() { return []; }, buildContextEntries() { return []; } },
				modelRegistry: { getAvailable() { return []; } },
			};
			registerSubagentExtension(fakePi);
			for (const handler of handlers.get("session_start")) await handler({ reason: "startup" }, ctx);
			stale = true;
			for (const handler of handlers.get("session_shutdown")) await handler({ reason: "reload" });
		`;

		try {
			const env = parentToolEnv(agentDir);
			env.PI_CODING_AGENT_DIR = agentDir;
			execFileSync(
				process.execPath,
				["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script],
				{ cwd: projectRoot, env, stdio: "pipe" },
			);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	for (const leave of [false, true]) it(leave
		? "keeps a session's async results with it when the operator leaves the work there"
		: "delivers a replaced session's async results to the session that took the work", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-session-transition-"));
		const configDir = path.join(agentDir, "extensions", "subagent");
		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ completionBatch: { enabled: false } }), "utf-8");
		const script = String.raw`
			import fs from "node:fs";
			import path from "node:path";
			import registerSubagentExtension from "./index.ts";
			import { currentCompletionOwnerId } from "./src/shared/completion-owner.ts";
			import { writeAsyncResultFile } from "./src/runs/background/result-files.ts";
			import { updateActiveRunIndex } from "./src/runs/background/active-run-index.ts";
			import { DIRS } from "./src/shared/types.ts";
			const leave = ${leave};
			// Pi tears the old session's extension instance down and starts a new one on every session switch.
			const makePi = () => {
				const handlers = new Map();
				const listeners = new Map();
				const events = {
					on(channel, handler) { let set = listeners.get(channel); if (!set) listeners.set(channel, set = new Set()); set.add(handler); return () => set.delete(handler); },
					emit(channel, payload) { for (const handler of [...(listeners.get(channel) ?? [])]) handler(payload); },
				};
				const sent = [];
				const pi = new Proxy({
					events,
					on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
					registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
					sendMessage(message) { sent.push(message); }, getSessionName() { return undefined; },
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				registerSubagentExtension(pi);
				return { handlers, events, sent };
			};
			const emit = async (instance, name, event, ctx) => { for (const handler of instance.handlers.get(name) ?? []) await handler(event, ctx); };
			const sessions = path.join(process.env.PI_CODING_AGENT_DIR, "sessions");
			fs.mkdirSync(sessions, { recursive: true });
			const oldSession = path.join(sessions, "old.jsonl");
			const newSession = path.join(sessions, "new.jsonl");
			const foreignSession = path.join(sessions, "foreign.jsonl");
			fs.writeFileSync(oldSession, "");
			fs.writeFileSync(newSession, "");
			const ctxFor = (file) => ({ cwd: process.cwd(), isIdle() { return false; }, hasUI: false, ui: { setWidget() {}, requestRender() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } }, sessionManager: { getSessionId() { return path.basename(file); }, getSessionFile() { return file; }, getEntries() { return []; }, buildContextEntries() { return []; } }, modelRegistry: { getAvailable() { return []; } } });
			const owner = currentCompletionOwnerId();
			const stamp = Date.now();
			const writeResult = (name, sessionId) => {
				const id = "transition-" + name + "-" + stamp;
				writeAsyncResultFile(path.join(DIRS.results, id + ".json"), { id, agent: "worker", success: true, summary: name, timestamp: stamp, sessionId, completionOwnerId: owner });
				return id;
			};
			const delivered = (instance, id) => instance.sent.filter((message) => JSON.stringify(message).includes(id)).length;
			const waitFor = async (predicate) => { for (let i = 0; i < 100 && !predicate(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20)); };
			const first = makePi();
			await emit(first, "session_start", { reason: "startup" }, ctxFor(oldSession));
			const liveDir = path.join(DIRS.async, "transition-live-" + stamp);
			fs.mkdirSync(liveDir, { recursive: true });
			fs.writeFileSync(path.join(liveDir, "status.json"), JSON.stringify({ runId: path.basename(liveDir), mode: "single", state: "running", sessionId: oldSession, pid: process.pid, startedAt: stamp, lastUpdate: stamp, steps: [{ agent: "worker", status: "running" }] }));
			updateActiveRunIndex(liveDir, "running");
			const switchCtx = ctxFor(oldSession);
			let prompts = 0;
			switchCtx.hasUI = true;
			switchCtx.ui.select = async (_title, options) => { prompts += 1; return options[leave ? 2 : 1]; };
			switchCtx.ui.notify = (message) => { throw new Error(message); };
			for (const handler of first.handlers.get("session_before_switch") ?? []) {
				if ((await handler({ reason: "new" }, switchCtx))?.cancel) throw new Error("switch was cancelled");
			}
			if (prompts !== 1) throw new Error("running work must prompt once");
			await emit(first, "session_shutdown", { reason: "new", targetSessionFile: newSession });
			// Finished while the old session was shutting down and nobody owned delivery.
			const before = writeResult("before", oldSession);
			const foreign = writeResult("foreign", foreignSession);
			const second = makePi();
			const newCtx = ctxFor(newSession);
			await emit(second, "session_start", { reason: "new", previousSessionFile: oldSession }, newCtx);
			// Pi RPC rebinds after replacement and emits session_start again for the same runtime.
			await emit(second, "session_start", { reason: "new", previousSessionFile: oldSession }, newCtx);
			if (!leave) await waitFor(() => delivered(second, before) > 0);
			second.events.emit("subagent:async-complete", { id: "transition-after-" + stamp, agent: "worker", success: true, summary: "after", timestamp: stamp + 1, sessionId: oldSession, completionOwnerId: owner });
			second.events.emit("subagent:async-complete", { id: "transition-live-foreign-" + stamp, agent: "worker", success: true, summary: "foreign", timestamp: stamp + 2, sessionId: foreignSession, completionOwnerId: owner });
			await new Promise((resolve) => setTimeout(resolve, 200));
			const counts = { before: delivered(second, before), after: delivered(second, "transition-after-" + stamp), foreign: delivered(second, foreign), liveForeign: delivered(second, "transition-live-foreign-" + stamp), old: first.sent.length };
			await emit(second, "session_shutdown", { reason: "quit" });
			if (leave) {
				const reopened = makePi();
				await emit(reopened, "session_start", { reason: "startup" }, ctxFor(oldSession));
				await waitFor(() => delivered(reopened, before) > 0);
				if (delivered(reopened, before) !== 1) throw new Error("the original session did not get its saved result");
				await emit(reopened, "session_shutdown", { reason: "quit" });
			}
			fs.rmSync(liveDir, { recursive: true, force: true });
			fs.rmSync(path.join(DIRS.results, foreign + ".json"), { force: true });
			const expected = leave ? 0 : 1;
			if (JSON.stringify(counts) !== JSON.stringify({ before: expected, after: expected, foreign: 0, liveForeign: 0, old: 0 })) throw new Error("unexpected deliveries " + JSON.stringify(counts));
		`;

		try {
			const env = parentToolEnv();
			env.PI_CODING_AGENT_DIR = agentDir;
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env, stdio: "pipe" });
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("gives a session started in place of another control of that session's async runs", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-inherit-"));
		const script = String.raw`
			import fs from "node:fs";
			import path from "node:path";
			import { spawn } from "node:child_process";
			import registerSubagentExtension from "./index.ts";
			import { DIRS } from "./src/shared/types.ts";
			import { updateActiveRunIndex } from "./src/runs/background/active-run-index.ts";
			const fail = (message) => { throw new Error(message); };
			const makePi = () => {
				const handlers = new Map();
				const tools = new Map();
				const pi = new Proxy({
					events: { on() { return () => {}; }, emit() {} },
					on(channel, handler) { handlers.set(channel, [...(handlers.get(channel) ?? []), handler]); },
					registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
					sendMessage() {}, getSessionName() { return undefined; },
				}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
				registerSubagentExtension(pi);
				return { handlers, tools };
			};
			const emit = async (instance, name, event, ctx) => { for (const handler of instance.handlers.get(name) ?? []) await handler(event, ctx); };
			const sessions = path.join(process.env.PI_CODING_AGENT_DIR, "sessions");
			fs.mkdirSync(sessions, { recursive: true });
			const sessionFile = (name) => { const file = path.join(sessions, name + ".jsonl"); fs.writeFileSync(file, ""); return file; };
			const [a, b, foreign, fresh, childSession, x, y, z] = ["a", "b", "foreign", "fresh", "child", "x", "y", "z"].map(sessionFile);
			const ctxFor = (file) => ({ cwd: process.cwd(), isIdle() { return false; }, hasUI: false, ui: { setWidget() {}, requestRender() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } }, sessionManager: { getSessionId() { return path.basename(file); }, getSessionFile() { return file; }, getEntries() { return []; }, buildContextEntries() { return []; } }, modelRegistry: { getAvailable() { return []; } } });
			const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
			const keeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
			// pi-web's liveness registry: a session counts as busy while its provider says so.
			const liveness = new Map();
			globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")] = { version: 1, register(provider) { liveness.set(provider.sessionId, provider); return () => liveness.delete(provider.sessionId); } };
			const stamp = Date.now();
			const runs = [];
			const writeRun = (name, status) => {
				const runId = "inherit-" + name + "-" + stamp;
				fs.mkdirSync(path.join(DIRS.async, runId), { recursive: true });
				fs.writeFileSync(path.join(DIRS.async, runId, "status.json"), JSON.stringify({ runId, mode: "single", startedAt: stamp, lastUpdate: Date.now(), ...status }));
				runs.push(runId);
				return runId;
			};
			const live = writeRun("live", { sessionId: a, state: "running", pid: sleeper.pid, steps: [{ agent: "worker", status: "running" }] });
			const done = writeRun("done", { sessionId: a, state: "complete", steps: [{ agent: "worker", status: "complete", sessionFile: childSession }] });
			const otherLive = writeRun("foreign-live", { sessionId: foreign, state: "running", pid: sleeper.pid, steps: [{ agent: "worker", status: "running" }] });
			const otherDone = writeRun("foreign-done", { sessionId: foreign, state: "complete", steps: [{ agent: "worker", status: "complete", sessionFile: childSession }] });
			const kept = writeRun("kept", { sessionId: a, state: "running", pid: keeper.pid, steps: [{ agent: "worker", status: "running" }] });
			updateActiveRunIndex(path.join(DIRS.async, kept), "running");
			const chainDone = writeRun("chain-done", { sessionId: x, state: "complete", steps: [{ agent: "worker", status: "complete", sessionFile: childSession }] });
			// Registered tools throw on error results; both outcomes are compared as text.
			const call = async (tool, params, ctx) => {
				try {
					return (await tool.execute("inherit-test", params, new AbortController().signal, undefined, ctx)).content.map((part) => part.text ?? "").join("\n");
				} catch (error) {
					return error.message;
				}
			};
			const expect = (text, pattern, label) => { if (!pattern.test(text)) fail(label + ": " + text); };
			const notOwned = /only the session that launched this run can resume it/;
			try {
				const first = makePi();
				await emit(first, "session_start", { reason: "startup" }, ctxFor(a));
				await emit(first, "session_shutdown", { reason: "new" });
				const second = makePi();
				const ctxB = ctxFor(b);
				await emit(second, "session_start", { reason: "new", previousSessionFile: a }, ctxB);
				const subagent = (params) => call(second.tools.get("subagent"), params, ctxB);
				if (/No active run matched/.test(await call(second.tools.get("subagent"), { action: "wait", id: live, timeoutMs: 200 }, ctxB))) fail("the wait did not find the replaced session's run");
				expect(await subagent({ action: "steer", id: live, message: "check", index: 5 }), /Index 5 is out of range/, "steer");
				const inherited = await subagent({ action: "status", id: done });
				expect(inherited, /Owner: inherited from session '.*a\.jsonl' \(replaced in this process\)\./, "owner line");
				expect(inherited, new RegExp('Revive: subagent\\(\\{ action: "resume", id: "' + done), "revive hint");
				expect(await subagent({ action: "status", id: otherDone }), notOwned, "other session status");
				expect(await subagent({ action: "stop", id: otherLive }), /was not found in the active session/, "other session stop");
				expect(await subagent({ action: "stop", id: live }), /Stop requested for async run/, "stop");
				if (!liveness.get("b.jsonl")?.isActive()) fail("successor is not busy with the replaced session's running run");
				// pi-web reopens a forked-from session in the same process while its fork stays live.
				const reopened = makePi();
				const ctxA = ctxFor(a);
				await emit(reopened, "session_start", { reason: "startup" }, ctxA);
				expect(await call(reopened.tools.get("subagent"), { action: "status", id: done }, ctxA), new RegExp('Revive: subagent\\(\\{ action: "resume", id: "' + done), "reopened session owns its run");
				expect(await subagent({ action: "status", id: done }), notOwned, "successor gives up the reopened session's run");
				// The successor stops tracking the reopened session's running run on its next liveness sweep.
				for (let i = 0; i < 80 && liveness.get("b.jsonl")?.isActive(); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
				if (liveness.get("b.jsonl")?.isActive()) fail("successor still tracks " + kept + " after its session reopened");
				await emit(reopened, "session_shutdown", { reason: "quit" });
				await emit(second, "session_shutdown", { reason: "quit" });
				// x replaced by y, y by z; reopening y leaves x's runs with z alone.
				const px = makePi();
				await emit(px, "session_start", { reason: "startup" }, ctxFor(x));
				await emit(px, "session_shutdown", { reason: "new" });
				const py = makePi();
				await emit(py, "session_start", { reason: "new", previousSessionFile: x }, ctxFor(y));
				await emit(py, "session_shutdown", { reason: "new" });
				const pz = makePi();
				const ctxZ = ctxFor(z);
				await emit(pz, "session_start", { reason: "new", previousSessionFile: y }, ctxZ);
				const reopenedY = makePi();
				const ctxY = ctxFor(y);
				await emit(reopenedY, "session_start", { reason: "startup" }, ctxY);
				expect(await call(pz.tools.get("subagent"), { action: "status", id: chainDone }, ctxZ), new RegExp('Revive: subagent\\(\\{ action: "resume", id: "' + chainDone), "latest successor keeps the earliest session's run");
				expect(await call(reopenedY.tools.get("subagent"), { action: "status", id: chainDone }, ctxY), notOwned, "reopened middle session gives up what it had inherited");
				await emit(reopenedY, "session_shutdown", { reason: "quit" });
				await emit(pz, "session_shutdown", { reason: "quit" });
				const third = makePi();
				const ctxFresh = ctxFor(fresh);
				await emit(third, "session_start", { reason: "startup" }, ctxFresh);
				expect(await call(third.tools.get("subagent"), { action: "status", id: done }, ctxFresh), notOwned, "startup inherits nothing");
				await emit(third, "session_shutdown", { reason: "quit" });
			} finally {
				sleeper.kill();
				keeper.kill();
				for (const runId of runs) fs.rmSync(path.join(DIRS.async, runId), { recursive: true, force: true });
			}
		`;
		try {
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env: parentToolEnv(agentDir), stdio: "pipe" });
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("excludes view-only slash reports from model requests and marks other pi-subagents messages as automated, leaving system messages in place", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "slash-context-agent-"));
		const script = String.raw`
			import assert from "node:assert/strict";
			import { ExtensionRunner } from "@earendil-works/pi-coding-agent";
			import registerSubagentExtension from "./index.ts";
			const handlers = new Map();
			const commands = new Map();
			const renderers = new Map();
			const transcript = [];
			const fakePi = new Proxy({
				events: { on() { return () => {}; }, emit() {} },
				on(name, handler) {
					const registered = handlers.get(name) ?? [];
					registered.push(handler);
					handlers.set(name, registered);
				},
				registerCommand(name, spec) { commands.set(name, spec); },
				registerMessageRenderer(type, renderer) { renderers.set(type, renderer); },
				sendMessage(message) { transcript.push({ role: "custom", timestamp: 1, ...message }); },
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			registerSubagentExtension(fakePi);
			const ctx = {
				cwd: process.cwd(), hasUI: false,
				sessionManager: { getBranch() { return []; } },
			};
			await commands.get("subagent-cost").handler("", ctx);
			assert.equal(transcript.length, 1);
			const report = transcript[0];
			assert.equal(report.customType, "subagent-slash-text-result");
			assert.equal(report.display, true, "TUI and RPC retain the displayed message");
			const theme = { fg(_token, text) { return text; }, bg(_token, text) { return text; }, bold(text) { return text; } };
			assert.match(renderers.get(report.customType)(report, { expanded: true }, theme).render(120).join("\n"), /cost/i);
			const user = { role: "user", content: "Continue", timestamp: 2 };
			const workResult = { role: "custom", customType: "subagent-slash-result", content: "Worker finished", timestamp: 3 };
			const unrelated = { role: "custom", customType: "other-extension", content: "Keep this", timestamp: 4 };
			const assistant = { role: "assistant", content: [{ type: "text", text: "subagent-slash-text-result" }], timestamp: 5 };
			const historical = { role: "custom", customType: "subagent-slash-text-result", content: "Report stored before the update", display: true, timestamp: 0 };
			const notify = { role: "custom", customType: "subagent-notify", content: "Background task completed: **worker**\n\nParent action: review", display: true, details: { runs: [] }, timestamp: 6 };
			const image = { type: "image", data: "aGk=", mimeType: "image/png" };
			const partsNotice = { role: "custom", customType: "subagent-wait-subscription", content: [{ type: "text", text: "Run finished" }, image], display: true, timestamp: 7 };
			// A mid-conversation system message must stay where it is, or the cached prefix ends at the tools.
			const leading = { role: "system", content: "Base prompt", timestamp: 0 };
			const sectionUpdate = { role: "system", content: "", sections: { time: "Now: 10:00" }, timestamp: 5 };
			const messages = [leading, historical, report, user, workResult, unrelated, assistant, sectionUpdate, { ...report, content: "Second report" }, notify, partsNotice];
			const runner = new ExtensionRunner([{ path: "pi-subagents", handlers }], {}, process.cwd(), undefined, undefined);
			const modelContext = (input) => runner.emitContext(input);
			const open = (type) => '<pi_subagents_notice type="' + type + '" origin="automated message from the pi-subagents extension, not typed by the user">';
			const close = "</pi_subagents_notice>";
			const expected = [
				leading,
				{ ...historical, content: open("subagent-slash-text-result") + "\nReport stored before the update\n" + close },
				user,
				{ ...workResult, content: open("subagent-slash-result") + "\nWorker finished\n" + close },
				unrelated,
				assistant,
				sectionUpdate,
				{ ...notify, content: open("subagent-notify") + "\nBackground task completed: **worker**\n\nParent action: review\n" + close },
				{ ...partsNotice, content: [{ type: "text", text: open("subagent-wait-subscription") + "\n" }, { type: "text", text: "Run finished" }, image, { type: "text", text: "\n" + close }] },
			];
			assert.deepEqual(await modelContext(messages), expected);
			assert.equal(JSON.stringify(await modelContext(messages)), JSON.stringify(expected), "every request renders the same history bytes");
			assert.deepEqual(await modelContext([]), []);
			assert.deepEqual(await modelContext([user, unrelated, assistant]), [user, unrelated, assistant]);
		`;
		try {
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env: parentToolEnv(agentDir), stdio: "pipe" });
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("registers the main watchdog command and renderer in parent mode", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			const events = { on() { return () => {}; }, emit() {} };
			const commands = [];
			const renderers = [];
			const entryRenderers = [];
			const fakePi = new Proxy({
				events,
				registerTool() {},
				registerCommand(name) { commands.push(name); },
				registerShortcut() {},
				registerMessageRenderer(type) { renderers.push(type); },
				registerEntryRenderer(type) { entryRenderers.push(type); },
				sendMessage() {},
				getSessionName() { return undefined; },
			}, {
				get(target, prop) {
					if (prop in target) return target[prop];
					return () => undefined;
				},
			});
			registerSubagentExtension(fakePi);
			if (!commands.includes("subagents-watchdog")) throw new Error("watchdog command not registered: " + commands.join(", "));
			if (!renderers.includes("subagent_watchdog_warning")) throw new Error("watchdog renderer not registered: " + renderers.join(", "));
			if (!renderers.includes("subagent_supervisor_request")) throw new Error("supervisor request renderer not registered: " + renderers.join(", "));
			if (!entryRenderers.includes("subagent_supervisor_reply")) throw new Error("supervisor reply entry renderer not registered: " + entryRenderers.join(", "));
			if (!entryRenderers.includes("subagent_watchdog_warning")) throw new Error("watchdog entry renderer not registered: " + entryRenderers.join(", "));
		`;

		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				"./test/support/register-loader.mjs",
				"--input-type=module",
				"--eval",
				script,
			],
			{ cwd: projectRoot, env: parentToolEnv(), stdio: "pipe" },
		);
	});

	it("renders every message pi-subagents shows in main as a one-line [subagent] block", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			const events = { on() { return () => {}; }, emit() {} };
			const messageRenderers = [];
			const entryRenderers = [];
			const fakePi = new Proxy({
				events,
				registerTool() {},
				registerCommand() {},
				registerShortcut() {},
				registerMessageRenderer(type, renderer) { messageRenderers.push([type, renderer]); },
				registerEntryRenderer(type, renderer) { entryRenderers.push([type, renderer]); },
				sendMessage() {},
				getSessionName() { return undefined; },
			}, {
				get(target, prop) {
					if (prop in target) return target[prop];
					return () => undefined;
				},
			});
			registerSubagentExtension(fakePi);
			const theme = { fg: (_token, text) => text, bg: (_token, text) => text, bold: (text) => text };
			const shown = (component) => component.render(120).map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd()).filter((line) => line.trim());
			const blocks = { messages: [], entries: [] };
			for (const [type, renderer] of messageRenderers) {
				if (type.startsWith("subagent-slash")) continue;
				blocks.messages.push([type, shown(renderer({ role: "custom", customType: type, content: "Saved text", display: true, timestamp: 1 }, { expanded: false, outputPad: 1 }, theme))]);
			}
			for (const [type, renderer] of entryRenderers) blocks.entries.push([type, shown(renderer({ type: "custom", customType: type, data: undefined }, { expanded: false }, theme))]);
			console.log(JSON.stringify({ messageTypes: messageRenderers.map(([type]) => type).sort(), entryTypes: entryRenderers.map(([type]) => type).sort(), blocks }));
		`;

		const output = JSON.parse(execFileSync(
			process.execPath,
			["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script],
			{ cwd: projectRoot, env: parentToolEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		).trim().split("\n").at(-1)!) as { messageTypes: string[]; entryTypes: string[]; blocks: { messages: Array<[string, string[]]>; entries: Array<[string, string[]]> } };

		assert.deepEqual(output.messageTypes, [
			"subagent-auto-resume",
			"subagent-completion-unanswered",
			"subagent-completion-unhandled",
			"subagent-incremental-child-notify",
			"subagent-notify",
			"subagent-slash-result",
			"subagent-slash-text-result",
			"subagent-supervisor-blocked",
			"subagent-supervisor-unanswered",
			"subagent-wait-subscription",
			"subagent-workflow-result-write-failed",
			"subagent_control_notice",
			"subagent_steering_notice",
			"subagent_supervisor_request",
			"subagent_watchdog_clarification",
			"subagent_watchdog_warning",
		]);
		assert.deepEqual(output.entryTypes, ["subagent_supervisor_reply", "subagent_watchdog_warning"]);
		for (const [type, lines] of [...output.blocks.messages, ...output.blocks.entries]) {
			assert.equal(lines.length, 1, type);
			assert.match(lines[0]!, /^ \[subagent\] .+ \(click to expand\)$/, type);
		}
	});

	it("returns before registering anything in a child-hosting process", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			const calls = [];
			const fakePi = new Proxy({}, {
				get(_target, prop) {
					return (..._args) => {
						calls.push(String(prop));
						return undefined;
					};
				},
			});
			registerSubagentExtension(fakePi);
			if (calls.length > 0) {
				throw new Error("Unexpected child-mode registrations: " + calls.join(", "));
			}
		`;

		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				"./test/support/register-loader.mjs",
				"--input-type=module",
				"--eval",
				script,
			],
			{ cwd: projectRoot, env: { ...parentToolEnv(), [SUBAGENT_CHILD_ENV]: "1" }, stdio: "pipe" },
		);
	});

	it("returns before registering anything when the child host flag is set after import", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			import { SUBAGENT_CHILD_ENV } from "./src/runs/shared/child-runtime-config.ts";
			process.env[SUBAGENT_CHILD_ENV] = "1";
			const calls = [];
			const fakePi = new Proxy({}, {
				get(target, prop) {
					if (prop in target) return target[prop];
					return (..._args) => {
						calls.push(String(prop));
						return undefined;
					};
				},
			});
			registerSubagentExtension(fakePi);
			if (calls.length > 0) {
				throw new Error("Unexpected child-mode registrations: " + calls.join(", "));
			}
		`;

		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				"./test/support/register-loader.mjs",
				"--input-type=module",
				"--eval",
				script,
			],
			{ cwd: projectRoot, stdio: "pipe" },
		);
	});

	it("tells the user to restart Pi when the installed version changed after load", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-stale-load-"));
		for (const file of ["index.ts", "package.json", "src/runs/shared/herdr-pi-protocol.ts", "src/shared/package-version.ts"]) {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.copyFileSync(path.join(projectRoot, file), path.join(root, file));
		}
		const script = String.raw`
			import * as fs from "node:fs";
			import registerSubagentExtension from "./index.ts";
			registerSubagentExtension({});
			const manifest = JSON.parse(fs.readFileSync("package.json", "utf-8"));
			fs.writeFileSync("package.json", JSON.stringify({ ...manifest, version: "999.0.0" }));
			try { registerSubagentExtension({}); } catch (error) { console.log(error.message); }
		`;
		const output = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], {
			cwd: root,
			env: { ...parentToolEnv(), [SUBAGENT_CHILD_ENV]: "1" },
			encoding: "utf-8",
		});
		const loaded = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf-8")).version;
		assert.equal(output.trim(), `pi-subagents 999.0.0 is installed, but this Pi process still has ${loaded} loaded. Restart Pi to load the update; /reload cannot replace extension modules that Node has already loaded.`);
	});

	it("does not double-register the child-safe subagent tool when index and fanout-child both load", () => {
		const script = String.raw`
			import registerSubagentExtension from "./index.ts";
			import registerFanoutChildSubagentExtension from "./src/extension/fanout-child.ts";
			import { SUBAGENT_CHILD_ENV } from "./src/runs/shared/child-runtime-config.ts";
			process.env[SUBAGENT_CHILD_ENV] = "1";
			const childRuntime = { fanoutChild: true, depth: 1, fast: false };

			const registeredNames = new Set();
			const registrations = [];
			function makePi(source) {
				return {
					on() {},
					events: { on() { return () => {}; }, emit() {} },
					registerTool(tool) {
						if (registeredNames.has(tool.name)) {
							throw new Error("Tool " + tool.name + " conflicts with " + source);
						}
						registeredNames.add(tool.name);
						registrations.push({ source, name: tool.name });
					},
					getSessionName() { return undefined; },
				};
			}

			registerSubagentExtension(makePi("index.ts"));
			registerFanoutChildSubagentExtension(makePi("fanout-child.ts"), childRuntime);
			const expected = ["subagent", "subagent_agents", "subagent_status", "subagent_steer", "subagent_resume", "subagent_stop", "subagent_wait", "subagent_reply", "subagent_workflow"];
			if (JSON.stringify(registrations) !== JSON.stringify(expected.map((name) => ({ source: "fanout-child.ts", name })))) {
				throw new Error("expected only fanout-child.ts to register the nine subagent tools, got " + JSON.stringify(registrations));
			}
		`;

		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				"./test/support/register-loader.mjs",
				"--input-type=module",
				"--eval",
				script,
			],
			{ cwd: projectRoot, stdio: "pipe" },
		);
	});

	it("gives fanout children the nine tools, read-only management, and no way to reach mutating actions", () => {
		const script = String.raw`
			import assert from "node:assert/strict";
			import registerFanoutChildSubagentExtension from "./src/extension/fanout-child.ts";
			const tools = new Map();
			const fakePi = {
				on() {},
				events: { on() { return () => {}; }, emit() {} },
				registerTool(tool) { tools.set(tool.name, tool); },
				getSessionName() { return undefined; },
			};
			registerFanoutChildSubagentExtension(fakePi, { fanoutChild: true, depth: 1, fast: false });
			assert.deepEqual([...tools.keys()], ["subagent", "subagent_agents", "subagent_status", "subagent_steer", "subagent_resume", "subagent_stop", "subagent_wait", "subagent_reply", "subagent_workflow"]);
			const ctx = {
				cwd: process.cwd(),
				isIdle() { return false; }, hasUI: false,
				sessionManager: { getSessionId() { return "session-test"; }, getSessionFile() { return null; }, buildContextEntries() { return []; } },
				modelRegistry: { getAvailable() { return []; } },
			};
			const list = await tools.get("subagent_agents").execute("list-check", {}, new AbortController().signal, undefined, ctx);
			assert.notEqual(list.isError, true, JSON.stringify(list.content));
			// subagent_status reaches the child-safe executor, which scopes status to this child's own runs.
			await assert.rejects(tools.get("subagent_status").execute("status-check", {}, new AbortController().signal, undefined, ctx), /Child-safe subagent status requires an id when no foreground run is active/);
			// Agent edits, refinement and spawn-budget grants have no tool in a child, and the old action shape is refused.
			for (const action of ["create", "refine", "grant-spawn-budget"]) {
				assert.throws(() => tools.get("subagent").prepareArguments({ action }), (error) => error.message === "subagent: action was replaced by tools of its own: subagent_agents, subagent_status, subagent_steer, subagent_resume, subagent_stop, subagent_wait (not from scripts), subagent_reply.");
			}
		`;

		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				"./test/support/register-loader.mjs",
				"--input-type=module",
				"--eval",
				script,
			],
			{ cwd: projectRoot, stdio: "pipe" },
		);
	});
});
