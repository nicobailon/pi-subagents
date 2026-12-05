import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { createDefaultChildSessionFactory, loadHostPiCodingAgent, type ChildSessionLaunch, type PiCodingAgentModule } from "../../src/runs/shared/child-session.ts";

// Opt-in, like builtin-mcp-readiness: the real host package owns the built-in llama.cpp extension.
it("native in-process child loads the model provider's built-in extension", {
	skip: !process.env.PI_SUBAGENTS_NATIVE_PI_ROOT && "Requires PI_SUBAGENTS_NATIVE_PI_ROOT and native-peer-loader.mjs",
	timeout: 60_000,
}, async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-llama-"));
	const agentDir = path.join(root, "agent");
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedLlamaBaseUrl = process.env.LLAMA_BASE_URL;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.LLAMA_BASE_URL = "http://127.0.0.1:9/v1";
	fs.mkdirSync(agentDir);
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
	// The child's offline refresh restores the model from this persisted catalog; the dead base URL
	// proves no request reaches a server.
	fs.writeFileSync(path.join(agentDir, "models-store.json"), JSON.stringify({
		"llama.cpp": {
			models: [{
				id: "test-fake-model", name: "Test Fake Model", api: "openai-completions", provider: "llama.cpp",
				baseUrl: "http://127.0.0.1:9/v1", reasoning: false, input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100, compat: {},
			}],
		},
	}));
	const host = await loadHostPiCodingAgent();
	const baseLaunch: ChildSessionLaunch = {
		cwd: root, storage: { kind: "memory" }, extensionPaths: [], ambientExtensions: false,
		hooks: [], noSkills: true, noContextFiles: true, tools: ["read"],
		model: "llama.cpp/test-fake-model",
		runtime: { fanoutChild: false, depth: 1, fast: false } as ChildSessionLaunch["runtime"],
	};
	try {
		await t.test("resolves the model from the persisted catalog and claims the provider", async () => {
			const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => host });
			try {
				const child = await factory.create({ ...baseLaunch, extensionPaths: ["builtin:llama.cpp"] });
				try {
					assert.equal(child.claimedProvider, "llama.cpp");
					assert.deepEqual(child.messages, []);
				} finally { await child.dispose(); }
			} finally { await factory.dispose(); }
		});
		await t.test("keeps failing without the built-in source, as before the fix", async () => {
			const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => host });
			try {
				await assert.rejects(factory.create({ ...baseLaunch, extensionPaths: [] }), /not found/i);
			} finally { await factory.dispose(); }
		});
		await t.test("rejects a built-in source the host package does not provide", async () => {
			const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => host });
			try {
				await assert.rejects(
					factory.create({ ...baseLaunch, extensionPaths: ["builtin:definitely-missing"] }),
					/does not provide built-in extension builtin:definitely-missing/,
				);
			} finally { await factory.dispose(); }
		});
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedLlamaBaseUrl === undefined) delete process.env.LLAMA_BASE_URL;
		else process.env.LLAMA_BASE_URL = savedLlamaBaseUrl;
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});
