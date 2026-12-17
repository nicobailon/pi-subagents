import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import type { McpServerDefinition } from "../../src/runs/shared/mcp-config-sources.ts";

// The resolver captures the generic `~/.config/mcp/mcp.json` and import paths
// from the home directory when its module loads, and it resolves servers and the
// metadata cache through the Pi agent directory. Isolate the home environment
// before importing it, so a direct `node --test` run without the repository test
// preload neither reads a developer's real MCP config nor touches a real agent
// directory.
const managedEnv = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR"] as const;
const previousEnv: Record<string, string | undefined> = {};
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-resolution-"));
const homeDir = path.join(tempRoot, "home");
const agentDir = path.join(homeDir, ".pi", "agent");
const projectDir = path.join(tempRoot, "project");
for (const name of managedEnv) previousEnv[name] = process.env[name];
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;
process.env.PI_CODING_AGENT_DIR = agentDir;
assert.equal(os.homedir(), homeDir, "test isolation must redirect the home directory before the resolver loads");

const { computeMcpServerHash, resolveMcpDirectToolResolution } = await import("../../src/runs/shared/mcp-direct-tool-allowlist.ts");
const { getAgentDir, getProjectConfigDir } = await import("../../src/shared/utils.ts");
const { resolvePiLaunchToolPlan } = await import("../../src/runs/shared/child-tool-plan.ts");

const SELECTORS = ["codegraph/codegraph_explore", "codegraph/codegraph_node", "codegraph/codegraph_status"];
const SELECTED_NAMES = ["codegraph_explore", "codegraph_node", "codegraph_status"];
const CURRENT_DEFINITION: McpServerDefinition = {
	command: "npx",
	args: ["-y", "@colbymchenry/codegraph@1.6.0", "serve", "--mcp"],
	env: { CODEGRAPH_MCP_TOOLS: "explore,node,status" },
};

function writeServerConfig(configPath: string, definition: McpServerDefinition): void {
	fs.mkdirSync(path.dirname(configPath), { recursive: true });
	fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { codegraph: definition } }, null, 2), "utf-8");
}

function writeMetadataCache(definition: McpServerDefinition, entry: Record<string, unknown> = {}): void {
	const cachePath = path.join(getAgentDir(), "mcp-cache.json");
	fs.mkdirSync(path.dirname(cachePath), { recursive: true });
	fs.writeFileSync(cachePath, JSON.stringify({
		version: 1,
		servers: {
			codegraph: {
				configHash: computeMcpServerHash(definition),
				tools: SELECTED_NAMES.map((name) => ({ name })),
				cachedAt: Date.now(),
				...entry,
			},
		},
	}), "utf-8");
}

after(() => {
	for (const name of managedEnv) {
		const value = previousEnv[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("MCP direct-tool resolution config sources", () => {
	beforeEach(() => {
		assert.equal(getAgentDir(), agentDir, "test isolation must redirect the Pi agent directory");
		fs.rmSync(projectDir, { recursive: true, force: true });
		fs.mkdirSync(projectDir, { recursive: true });
		for (const name of ["mcp.json", "mcp-adapter.json", "mcp-cache.json"]) {
			fs.rmSync(path.join(agentDir, name), { force: true });
		}
	});

	it("resolves direct tools declared in the Pi-global mcp-adapter.json, including a server whose directTools is \"search\"", () => {
		for (const definition of [CURRENT_DEFINITION, { ...CURRENT_DEFINITION, directTools: "search" } as McpServerDefinition]) {
			writeServerConfig(path.join(agentDir, "mcp-adapter.json"), definition);
			writeMetadataCache(definition);
			const resolution = resolveMcpDirectToolResolution(SELECTORS, projectDir);
			assert.deepEqual(resolution.selections.map((selection) => selection.name), SELECTED_NAMES);
			assert.deepEqual(resolution.unresolvedSelectors, []);
		}
	});

	it("computes config hashes identical to pi-mcp-adapter 3.1.0 for stdio servers", () => {
		// Values reproduced from pi-mcp-adapter 3.1.0's real cache; drift breaks stdio direct-tool resolution.
		assert.equal(computeMcpServerHash(CURRENT_DEFINITION), "d2b80559f0b1c85ccc625a4c7f875f64e0defc60648f56d2a51cbe5dfa3d967e");
		assert.equal(computeMcpServerHash({ ...CURRENT_DEFINITION, inheritEnv: false }), "345b359732aa3ece7fdf8b98b9927809243685846c2b375e98a312a80e89e333");
	});

	it("computes config hashes identical to pi-mcp-adapter 7.0.1 for servers with openUi: false", () => {
		// Values computed by pi-mcp-adapter 7.0.1's computeServerHash; only openUi: false joins the identity.
		const definition: McpServerDefinition = { url: "http://localhost/mcp", auth: "oauth" };
		const withoutOpenUi = "6f7f3deed30790a48b18787aae9e43e9fb30719992b62e112cb7254fbf541069";
		assert.equal(computeMcpServerHash(definition), withoutOpenUi);
		assert.equal(computeMcpServerHash({ ...definition, openUi: true }), withoutOpenUi);
		assert.equal(computeMcpServerHash({ ...definition, openUi: false }), "8a3a121af2bde03e92d5d8d4151819e5bb5d9d0bc50e67315f46847d6fc3c0c5");
	});

	it("expands ${NAME:-default} like pi-mcp-adapter when hashing", () => {
		// Values computed by pi-mcp-adapter's computeServerHash with the same environment.
		const names = ["PI_SUBAGENTS_TEST_SET", "PI_SUBAGENTS_TEST_EMPTY", "PI_SUBAGENTS_TEST_UNSET"] as const;
		process.env.PI_SUBAGENTS_TEST_SET = "set-value";
		process.env.PI_SUBAGENTS_TEST_EMPTY = "";
		delete process.env.PI_SUBAGENTS_TEST_UNSET;
		try {
			assert.equal(computeMcpServerHash({ command: "node", env: { E: "${PI_SUBAGENTS_TEST_UNSET:-fallback}" } }), "63b3dd0b3af2e0d992f09b9ad3b5dc664e5a5b2be637efb7fd2ac5b049df1800");
			assert.equal(computeMcpServerHash({ command: "node", env: { E: "${PI_SUBAGENTS_TEST_SET:-fallback}" } }), "e0ba06cbb914582d09692eb5567676e0440e89d49771feee60d203819bb2f75a");
			assert.equal(computeMcpServerHash({ command: "node", env: { E: "${PI_SUBAGENTS_TEST_EMPTY:-fallback}" } }), "8d90759297b01c9017f3b000df7efb7b7fea6eb3137bab3d90c14059fc147fc3");
			assert.equal(computeMcpServerHash({ url: "http://localhost/mcp", headers: { A: "${PI_SUBAGENTS_TEST_UNSET:-token}" } }), "dfe2954daf368fe0b2d99c360398ee02573a8ad8ba802540322ef4f9393e41b2");
			assert.equal(computeMcpServerHash({ url: "${PI_SUBAGENTS_TEST_UNSET:-http://localhost:3000}/mcp" }), "8f950f5b7a4a5627a3facf5775dc18519ff6f66642e245f0f4c0285adaab8a4d");
		} finally {
			for (const name of names) delete process.env[name];
		}
	});

	it("keeps cached tools without an age limit, like pi-mcp-adapter 5.0.0 and later, until the config changes", () => {
		writeServerConfig(path.join(agentDir, "mcp-adapter.json"), CURRENT_DEFINITION);
		const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
		const resolvedNames = (entry: Record<string, unknown>) => {
			writeMetadataCache(CURRENT_DEFINITION, entry);
			return resolveMcpDirectToolResolution(SELECTORS, projectDir).selections.map((selection) => selection.name);
		};

		assert.deepEqual(resolvedNames({ cachedAt: eightDaysAgo }), SELECTED_NAMES);
		assert.deepEqual(resolvedNames({ cachedAt: eightDaysAgo, configHash: "stale" }), []);
	});

	it("skips disabled server and tool selectors while resolving enabled servers", () => {
		writeServerConfig(path.join(agentDir, "mcp-adapter.json"), CURRENT_DEFINITION);
		writeServerConfig(path.join(getProjectConfigDir(projectDir), "mcp-adapter.json"), { disabled: true });
		writeMetadataCache(CURRENT_DEFINITION);

		const resolution = resolveMcpDirectToolResolution(["codegraph", "codegraph/codegraph_explore", "missing"], projectDir);
		assert.deepEqual(resolution.selections, []);
		assert.deepEqual(resolution.unresolvedSelectors, ["missing"]);

		const mixed = resolveMcpDirectToolResolution(["disabled", "disabled/search", ...SELECTORS], projectDir, undefined, {
			mcpServers: { disabled: { disabled: true }, codegraph: CURRENT_DEFINITION },
		});
		assert.deepEqual(mixed.selections.map((selection) => selection.name), SELECTED_NAMES);
		assert.deepEqual(mixed.unresolvedSelectors, []);
	});

	it("does not grant default tools when every selected MCP server is disabled", () => {
		writeServerConfig(path.join(getProjectConfigDir(projectDir), "mcp-adapter.json"), { disabled: true });
		const plan = resolvePiLaunchToolPlan({ mcpDirectTools: ["codegraph"], cwd: projectDir });
		assert.equal(plan.explicitToolAllowlist, true);
		assert.deepEqual(plan.effectiveToolAllowlist, []);
		assert.deepEqual(plan.requiredChildTools, []);
	});

	it("keeps a lower-priority disabled flag unless explicitly enabled", () => {
		writeServerConfig(path.join(agentDir, "mcp-adapter.json"), { ...CURRENT_DEFINITION, disabled: true });
		writeServerConfig(path.join(getProjectConfigDir(projectDir), "mcp-adapter.json"), { args: CURRENT_DEFINITION.args });
		writeMetadataCache(CURRENT_DEFINITION);
		assert.deepEqual(resolveMcpDirectToolResolution(SELECTORS, projectDir), { selections: [], unresolvedSelectors: [] });

		writeServerConfig(path.join(getProjectConfigDir(projectDir), "mcp-adapter.json"), { disabled: false });
		const enabled = resolveMcpDirectToolResolution(SELECTORS, projectDir);
		assert.deepEqual(enabled.selections.map((selection) => selection.name), SELECTED_NAMES);
		assert.deepEqual(enabled.unresolvedSelectors, []);
	});

	it("skips disabled selectors without a cache but still requires metadata for enabled selectors", () => {
		const config = { mcpServers: { disabled: { disabled: true }, codegraph: CURRENT_DEFINITION, enabled: { disabled: false } } };
		assert.deepEqual(resolveMcpDirectToolResolution(["disabled", "disabled/search"], projectDir, undefined, config), {
			selections: [], unresolvedSelectors: [],
		});
		assert.deepEqual(resolveMcpDirectToolResolution(["disabled", "codegraph", "enabled", "missing"], projectDir, undefined, config).unresolvedSelectors,
			["codegraph", "enabled", "missing"]);
	});

	it("ignores Pi's own mcp.json files, which the adapter no longer reads", () => {
		writeServerConfig(path.join(agentDir, "mcp.json"), CURRENT_DEFINITION);
		writeServerConfig(path.join(getProjectConfigDir(projectDir), "mcp.json"), CURRENT_DEFINITION);
		writeMetadataCache(CURRENT_DEFINITION);

		const resolution = resolveMcpDirectToolResolution(SELECTORS, projectDir);

		assert.deepEqual(resolution.selections, []);
		assert.deepEqual(resolution.unresolvedSelectors, SELECTORS);
	});

	it("resolves direct tools declared in the project mcp-adapter.json", () => {
		writeServerConfig(path.join(getProjectConfigDir(projectDir), "mcp-adapter.json"), CURRENT_DEFINITION);
		writeMetadataCache(CURRENT_DEFINITION);

		const resolution = resolveMcpDirectToolResolution(SELECTORS, projectDir);

		assert.deepEqual(resolution.selections.map((selection) => selection.name), SELECTED_NAMES);
		assert.deepEqual(resolution.unresolvedSelectors, []);
	});
});
