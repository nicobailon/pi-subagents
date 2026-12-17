import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runSubagent, type SubagentRunConfig } from "../../src/runs/background/subagent-runner.ts";
import { createFakeChildSessions } from "../support/fake-child-session.ts";

let previousAgentDir: string | undefined;
let agentDir: string;

beforeEach(() => {
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-observed-model-agent-"));
	fs.chmodSync(agentDir, 0o700);
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});

function baseConfig(root: string, id: string, steps: SubagentRunConfig["steps"]): SubagentRunConfig {
	const asyncDir = path.join(root, `${id}-async`);
	fs.mkdirSync(asyncDir, { recursive: true });
	return {
		id,
		steps,
		resultPath: path.join(root, `${id}-result.json`),
		cwd: root,
		asyncDir,
		sessionId: `session-${id}`,
		artifactConfig: { enabled: false },
		share: false,
		placeholder: "{previous}",
	};
}

type StepModels = { model?: string; launchModel?: string; resolvedModel?: { provider: string; model: string } };

function stepModels(config: SubagentRunConfig): StepModels[] {
	const status = JSON.parse(fs.readFileSync(path.join(config.asyncDir!, "status.json"), "utf-8")) as { steps: StepModels[] };
	return status.steps.map(({ model, launchModel, resolvedModel }) => ({ model, launchModel, resolvedModel }));
}

function assistantReply(provider: string, model: string, thinkingLevel?: string): unknown {
	return { type: "message_end", message: { role: "assistant", thinkingLevel, content: [{ type: "text", text: "done" }], provider, model, stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } };
}

describe("async step reports the observed child model", () => {
	it("publishes the model the assistant actually ran on, not the launch model", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-observed-model-switch-"));
		const queue = path.join(root, "queue");
		fs.mkdirSync(queue, { recursive: true });
		fs.writeFileSync(path.join(queue, "default-response.json"), JSON.stringify({
			output: "done on the rerouted model",
			reportedModel: "openai-codex/gpt-6-sol",
		}));
		const fake = createFakeChildSessions(() => queue);
		const config = baseConfig(root, "observed-switch", [
			{ agent: "qwen_worker", task: "do the work", model: "llama-swap/qwen3.5:9b" },
		]);
		try {
			await runSubagent(config, fake.factory);
			assert.equal(fake.sessions.length, 1, "the child session must launch");
			const models = stepModels(config);
			assert.deepEqual(
				models,
				[{ model: "openai-codex/gpt-6-sol", launchModel: "llama-swap/qwen3.5:9b", resolvedModel: undefined }],
				"the step must report the observed model and keep the launch model for revival",
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports the latest reply's thinking without pinning an automatic level for revival", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-observed-thinking-"));
		try {
			fs.writeFileSync(path.join(root, "default-response.json"), JSON.stringify({ jsonl: [
				assistantReply("provider", "physical", "low"),
				assistantReply("provider", "physical", "xhigh"),
			] }));
			const config = baseConfig(root, "observed-thinking", [
				{ agent: "worker", task: "route", model: "router/auto", inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false },
			]);
			await runSubagent(config, createFakeChildSessions(() => root).factory);
			const [step] = JSON.parse(fs.readFileSync(path.join(config.asyncDir!, "status.json"), "utf-8")).steps;
			assert.equal(step.model, "provider/physical");
			assert.equal(step.thinking, "xhigh");
			assert.equal(step.launchThinking, null);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps the launch model when the child reports the same model", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-observed-model-same-"));
		const queue = path.join(root, "queue");
		fs.mkdirSync(queue, { recursive: true });
		fs.writeFileSync(path.join(queue, "default-response.json"), JSON.stringify({
			output: "done on the launch model",
			reportedModel: "llama-swap/qwen3.5:9b",
		}));
		const fake = createFakeChildSessions(() => queue);
		const config = baseConfig(root, "observed-same", [
			{ agent: "qwen_worker", task: "do the work", model: "llama-swap/qwen3.5:9b" },
		]);
		try {
			await runSubagent(config, fake.factory);
			const models = stepModels(config);
			assert.deepEqual(models, [{ model: "llama-swap/qwen3.5:9b", launchModel: undefined, resolvedModel: undefined }], "a stable model must be reported unchanged; a reply without a provider records no resolved model");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("records the provider and model of the child's own reply, not the requested model or a forked parent's records", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-observed-model-resolved-"));
		const queue = path.join(root, "queue");
		fs.mkdirSync(queue, { recursive: true });
		fs.writeFileSync(path.join(queue, "default-response.json"), JSON.stringify({ jsonl: [assistantReply("openai-codex", "gpt-6-sol")] }));
		const sessionFile = path.join(root, "fork.jsonl");
		fs.writeFileSync(sessionFile, [
			{ type: "session", id: "parent", cwd: root, timestamp: new Date(0).toISOString() },
			{ type: "message", id: "m1", message: { role: "assistant", content: [{ type: "text", text: "parent" }], provider: "anthropic", model: "claude-parent" } },
		].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
		const fake = createFakeChildSessions(() => queue);
		const config = baseConfig(root, "observed-resolved", [
			{ agent: "worker", task: "do the work", model: "llama-swap/qwen3.5:9b", context: "fork", sessionFile },
		]);
		try {
			await runSubagent(config, fake.factory);
			assert.deepEqual(stepModels(config)[0]?.resolvedModel, { provider: "openai-codex", model: "gpt-6-sol" });
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
