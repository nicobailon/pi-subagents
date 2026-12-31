import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { findConfiguredProjectRoot, resolveAgentName, resolveDiscoveredAgent, type AgentConfig, type AgentDiscoveryDiagnostic } from "../../src/agents/agents.ts";

function makeAgent(name: string, localName?: string, source: AgentConfig["source"] = "project"): AgentConfig {
	return {
		name,
		localName,
		description: `${name} agent`,
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		systemPrompt: "Inspect",
		source,
		filePath: path.join(".pi", "agents", `${name}.md`),
	};
}

function makeDiagnostic(name: string, source: AgentConfig["source"], extra: Partial<AgentDiscoveryDiagnostic> = {}): AgentDiscoveryDiagnostic {
	return { source, name, filePath: path.join(".pi", "agents", `${name}.md`), error: `Agent '${name}' has invalid runner.type`, ...extra };
}

describe("resolveAgentName", () => {
	it("prefers an exact canonical name over a packaged local name", () => {
		const plain = makeAgent("scout");
		const packaged = makeAgent("code-analysis.scout", "scout");

		assert.equal(resolveAgentName("scout", [plain, packaged]).agent, plain);
		assert.equal(resolveAgentName("code-analysis.scout", [plain, packaged]).agent, packaged);
	});

	it("uses a unique packaged local name when no canonical name exists", () => {
		const packaged = makeAgent("code-analysis.scout", "scout");

		assert.equal(resolveAgentName("scout", [packaged]).agent, packaged);
	});

	it("rejects a local name shared by multiple packaged agents", () => {
		const result = resolveAgentName("scout", [
			makeAgent("code-analysis.scout", "scout"),
			makeAgent("repository.scout", "scout"),
		]);

		assert.match(result.error ?? "", /Ambiguous local agent name 'scout': code-analysis\.scout, repository\.scout/);
	});
});

describe("resolveDiscoveredAgent", () => {
	it("surfaces a higher-priority blocking diagnostic instead of a lower-priority fallback", () => {
		const fallback = makeAgent("reviewer", undefined, "builtin");
		const diagnostic = makeDiagnostic("reviewer", "project");
		const resolved = resolveDiscoveredAgent("reviewer", { agents: [fallback], agentDiagnostics: [diagnostic] });

		assert.deepEqual(resolved, { diagnostic, error: `Agent 'reviewer' has invalid configuration: ${diagnostic.error}` });
	});

	it("keeps a valid higher-priority agent over a lower-priority same-name diagnostic", () => {
		const agent = makeAgent("reviewer", undefined, "project");
		const resolved = resolveDiscoveredAgent("reviewer", {
			agents: [agent],
			agentDiagnostics: [makeDiagnostic("reviewer", "user")],
		});

		assert.equal(resolved.agent, agent);
		assert.equal(resolved.diagnostic, undefined);
	});

	it("ignores an unrelated higher-priority diagnostic", () => {
		const agent = makeAgent("reviewer", undefined, "user");
		const resolved = resolveDiscoveredAgent("reviewer", {
			agents: [agent],
			agentDiagnostics: [makeDiagnostic("broken", "project")],
		});

		assert.equal(resolved.agent, agent);
		assert.equal(resolved.diagnostic, undefined);
	});

	it("matches packaged diagnostics by runtime name without blocking an un-packaged local name", () => {
		const diagnostic = makeDiagnostic("reviewer", "project", { runtimeName: "acme.reviewer", packageSpecified: true });
		const packagedFallback = makeAgent("acme.reviewer", "reviewer", "package");
		assert.equal(resolveDiscoveredAgent("acme.reviewer", { agents: [packagedFallback], agentDiagnostics: [diagnostic] }).diagnostic, diagnostic);

		const plain = makeAgent("reviewer", undefined, "user");
		const resolved = resolveDiscoveredAgent("reviewer", { agents: [plain], agentDiagnostics: [diagnostic] });
		assert.equal(resolved.agent, plain);
		assert.equal(resolved.diagnostic, undefined);
	});

	it("compares diagnostics against every candidate of an ambiguous name", () => {
		const blocking = makeDiagnostic("dup", "project");
		assert.equal(resolveDiscoveredAgent("dup", {
			agents: [makeAgent("dup-a", "dup", "user"), makeAgent("dup-b", "dup", "user")],
			agentDiagnostics: [blocking],
		}).diagnostic, blocking);

		const lower = makeDiagnostic("dup", "user");
		assert.deepEqual(resolveDiscoveredAgent("dup", {
			agents: [
				{ ...makeAgent("dup-a"), aliases: ["dup"] },
				{ ...makeAgent("dup-b"), aliases: ["dup"] },
			],
			agentDiagnostics: [lower],
		}), { error: "Ambiguous agent alias 'dup': dup-a, dup-b" });
	});
});

describe("findConfiguredProjectRoot", () => {
	it("does not reinterpret user config reached through a home alias as project config", () => {
		const previousHome = process.env.HOME;
		const previousUserProfile = process.env.USERPROFILE;
		const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-home-"));
		const isolatedHome = path.join(isolatedRoot, "home");
		const homeAlias = path.join(isolatedRoot, "home-alias");

		try {
			fs.mkdirSync(isolatedHome);
			fs.symlinkSync(isolatedHome, homeAlias, process.platform === "win32" ? "junction" : "dir");
			process.env.HOME = isolatedHome;
			process.env.USERPROFILE = isolatedHome;
			const nested = fs.mkdtempSync(path.join(homeAlias, "agent-project-"));
			fs.mkdirSync(path.join(isolatedHome, ".pi"));

			assert.equal(findConfiguredProjectRoot(nested), null);

			fs.mkdirSync(path.join(nested, ".pi"));
			assert.equal(findConfiguredProjectRoot(nested), nested);
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			if (previousUserProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = previousUserProfile;
			fs.rmSync(isolatedRoot, { recursive: true, force: true });
		}
	});
});
