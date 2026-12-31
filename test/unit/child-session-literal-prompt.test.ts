import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { fauxAssistantMessage, fauxProvider, type Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildInProcessChildLaunch } from "../../src/runs/shared/child-launch.ts";
import { createDefaultChildSessionFactory } from "../../src/runs/shared/child-session.ts";

describe("in-process child prompt", () => {
	let root: string;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

	before(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-child-literal-prompt-"));
		process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	});

	after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("sends a message that starts with a command name to the model instead of running the command", async () => {
		const faux = fauxProvider({ provider: "probe", models: [{ id: "local" }], tokensPerSecond: 100_000 });
		const sent: Message[][] = [];
		faux.setResponses([(context) => { sent.push(structuredClone(context.messages)); return fauxAssistantMessage("done"); }]);
		const commandArgs: string[] = [];
		const { session } = buildInProcessChildLaunch({
			host: "parent", cwd: root, childAgentName: "worker", childIndex: 0, sessionEnabled: false,
			model: "probe/local", systemPrompt: "Role instructions.", systemPromptMode: "append",
			inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false,
		});
		const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: () => import("@earendil-works/pi-coding-agent") });
		const probe = (pi: ExtensionAPI) => {
			pi.registerProvider(faux.provider as never);
			pi.registerCommand("review", { description: "Probe command", handler: async (args) => { commandArgs.push(args); } });
		};
		const child = await factory.create({ ...session, hooks: [...session.hooks, { name: "probe", factory: probe }] });
		try {
			await child.prompt("/review the diff again");
		} finally {
			await child.dispose();
			await factory.dispose();
		}

		assert.deepEqual(commandArgs, [], "the child's review command did not run");
		assert.equal(sent.length, 1, "one model turn started");
		const user = sent[0]!.filter((message) => message.role === "user").at(-1);
		assert.deepEqual(user?.content, [{ type: "text", text: "/review the diff again" }]);
	});
});
