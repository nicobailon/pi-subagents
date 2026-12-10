import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type FauxResponseStep } from "@earendil-works/pi-ai";
import { createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession } from "@earendil-works/pi-coding-agent";
import { createMockPi, removeTempDir } from "../support/helpers.ts";

const script = (code: string) => fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
const toolResults = (messages: readonly unknown[]) => (messages as Array<{ role: string; toolName?: string; isError?: boolean; content?: Array<{ text?: string }> }>)
	.filter((message) => message.role === "toolResult")
	.map((message) => ({ tool: message.toolName, isError: message.isError === true, text: (message.content ?? []).map((part) => part.text ?? "").join("\n") }));

async function runCodemodeSession(responses: FauxResponseStep[], agents: Record<string, string>) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-codemode-"));
	const cwd = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.mkdirSync(cwd);
	for (const [name, content] of Object.entries(agents)) fs.writeFileSync(path.join(agentDir, "agents", `${name}.md`), content);
	const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		const { default: registerSubagentExtension } = await import(`../../index.ts?codemode-exposure=${Date.now()}`);
		const faux = fauxProvider({ provider: "codemode-exposure", models: [{ id: "local" }], tokensPerSecond: 100_000 });
		faux.setResponses(responses);
		const settingsManager = SettingsManager.inMemory({});
		const resourceLoader = new DefaultResourceLoader({
			cwd, agentDir, settingsManager,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			extensionFactories: [
				registerSubagentExtension,
				createCodemodeExtension({ models: false }),
				(pi) => {
					pi.registerProvider(faux.provider);
					pi.on("session_start", () => pi.setActiveTools([...pi.getActiveTools(), "codemode"]));
				},
			],
		});
		await resourceLoader.reload();
		const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.json"), allowModelNetwork: false });
		({ session } = await createAgentSession({
			cwd, agentDir, settingsManager, resourceLoader, modelRuntime,
			model: faux.getModel("local"), sessionManager: SessionManager.inMemory(cwd), noTools: "builtin",
		}));
		await session.bindExtensions({});
		await session.prompt("Delegate the probe.");
		return [...session.messages];
	} finally {
		if (session) {
			await (session.extensionRunner as { emit(event: unknown): Promise<void> }).emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
		if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
		// Windows keeps the runner's files locked briefly after the child exits.
		removeTempDir(root);
	}
}

test("a codemode script gets run ids as data from async launches, cannot call subagent_wait or subagent_launch, and is refused a foreground launch", { timeout: 60_000 }, async () => {
	const mockPi = createMockPi();
	mockPi.install();
	mockPi.onCall({ output: "probe done", delay: 2_000 });
	let declared: string[] = [];
	try {
		const messages = await runCodemodeSession([
			(context) => {
				declared = getCurrentTools(context.messages).map((tool) => tool.name);
				return script(`const launched = await tools.subagent({ agent: "foreground-probe", task: "Probe" });
const status = await tools.subagent_status({ id: launched.runIds[0] });
return JSON.stringify({ launched, status });`);
			},
			() => script(`const out = {};
try { await tools.subagent_wait({ all: true }); out.wait = "ran"; } catch (error) { out.wait = String(error.message); }
try { await tools.subagent({ agent: "foreground-probe", task: "Probe B", async: false }); out.foreground = "ran"; } catch (error) { out.foreground = String(error.message); }
try { await tools.subagent_workflow({}); out.replyBlock = "ran"; } catch (error) { out.replyBlock = String(error.message); }
out.found = (await searchTools("subagent", { limit: 50 })).map((tool) => tool.name);
try { await tools.subagent_launch({ workflowRunId: "forged", key: "sneak", agent: "foreground-probe", task: "Sneak" }); out.launch = "ran"; } catch (error) { out.launch = String(error.message); }
return JSON.stringify(out);`),
			() => script(`return JSON.stringify(await tools.subagent_workflow({ script: 'return await runs.run("one", { agent: "foreground-probe", task: "From a workflow", label: "Probe once" });' }));`),
			() => fauxAssistantMessage("Done."),
		], { "foreground-probe": "---\nname: foreground-probe\ndescription: Defaults to foreground\nasync: false\n---\nProbe.\n" });
		assert.ok(declared.includes("subagent") && declared.includes("subagent_wait") && declared.includes("codemode"), declared.join(", "));
		const output = (text: string) => { assert.match(text, /Output:\n\n/, text); return JSON.parse(text.split("Output:\n\n")[1]!); };
		const [first, second, third] = toolResults(messages);
		const { launched, status } = output(first!.text) as { launched: { runIds: string[]; background: boolean; text: string }; status: string };
		const id = launched.text.match(/Async: foreground-probe \[([0-9a-f-]+)\]/)?.[1];
		assert.ok(id, launched.text);
		assert.deepEqual(launched.runIds, [id], "the run id arrives as data, the same one the text names");
		assert.equal(launched.background, true);
		assert.match(status, new RegExp(`${id}`), "the id from runIds reaches subagent_status");
		const refused = output(second!.text) as Record<string, unknown>;
		assert.match(String(refused.wait), /subagent_wait/, "subagent_wait is model-only, so a script cannot call it");
		assert.notEqual(refused.wait, "ran");
		assert.match(String(refused.foreground), /^subagent launches from a codemode script must be async: omit async or pass async:true/);
		assert.equal(refused.replyBlock, "subagent_workflow reads a ```js block from the reply, which a codemode script has none of. Pass the script source as script, or a path as file.");
		assert.ok((refused.found as string[]).includes("subagent_launch"), JSON.stringify(refused.found));
		assert.match(String(refused.launch), /subagent_launch: only pi-subagents calls this tool.*a direct call is refused and starts nothing/);
		assert.doesNotMatch(JSON.stringify(refused), /options\.script|workflow: true|action:/, "refusals name the typed fields");
		const workflow = output(third!.text) as { runIds: string[]; background: boolean };
		assert.equal(workflow.runIds.length, 1, JSON.stringify(workflow));
		assert.equal(workflow.background, true);
		assert.notEqual(workflow.runIds[0], id);
		const prompts = fs.readdirSync(mockPi.dir).filter((name) => name.startsWith("call-")).map((name) => fs.readFileSync(path.join(mockPi.dir, name), "utf-8"));
		assert.ok(prompts.some((call) => call.includes("Probe")), "the async launch started its child");
		assert.ok(!prompts.some((call) => call.includes("Probe B") || call.includes("Sneak")), "the refused launches started nothing");
	} finally {
		mockPi.uninstall();
	}
});
