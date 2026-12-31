import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { discoverAgents, mergeBuiltinAgentOverride } from "../../src/agents/agents.ts";

let root = "";
let home = "";
let project = "";
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalPiCodingAgentDir = process.env.PI_CODING_AGENT_DIR;

function write(filePath: string, content: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content, "utf-8");
}

const userSettingsPath = () => path.join(home, ".pi", "agent", "settings.json");
const projectSettingsPath = () => path.join(project, ".pi", "settings.json");
const writeSettings = (filePath: string, subagents: unknown) => write(filePath, JSON.stringify({ subagents }));

// Launched from a subdirectory, so the launch cwd is not the settings directory.
const agent = (name: string, preferredProvider?: string) =>
	discoverAgents(path.join(project, "src"), "both", preferredProvider).agents.find((entry) => entry.name === name);

describe("extension paths declared in settings", () => {
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi subagents settings "));
		home = path.join(root, "home dir");
		project = path.join(root, "my project");
		fs.mkdirSync(path.join(project, "src"), { recursive: true });
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		delete process.env.PI_CODING_AGENT_DIR;
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		if (originalUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = originalUserProfile;
		if (originalPiCodingAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalPiCodingAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("resolves ./ and ../ override paths against the settings file that declares them", () => {
		writeSettings(userSettingsPath(), { agentOverrides: { scout: { extensions: ["./my tools/a.ts"], subagentOnlyExtensions: ["../b.ts"] } } });
		writeSettings(projectSettingsPath(), { agentOverrides: { reviewer: { extensions: ["../c.ts"], subagentOnlyExtensions: ["./child tools/d.js"] } } });
		// A same-named file under the launch directory must not be picked.
		write(path.join(project, "src", "child tools", "d.js"), "");

		assert.deepEqual(agent("scout")?.extensions, [path.join(home, ".pi", "agent", "my tools", "a.ts")]);
		assert.deepEqual(agent("scout")?.subagentOnlyExtensions, [path.join(home, ".pi", "b.ts")]);
		assert.deepEqual(agent("reviewer")?.extensions, [path.join(project, "c.ts")]);
		assert.deepEqual(agent("reviewer")?.subagentOnlyExtensions, [path.join(project, ".pi", "child tools", "d.js")]);
	});

	it("leaves absolute, home, bare, package and URL entries as written", () => {
		const entries = [path.join(root, "abs dir", "e.ts"), "~/f.ts", "bare.ts", "npm:pi-pkg@1.2.3", "git:github.com/o/r", "https://github.com/o/r"];
		writeSettings(projectSettingsPath(), { agentOverrides: { reviewer: { extensions: entries, subagentOnlyExtensions: entries } } });

		assert.deepEqual(agent("reviewer")?.extensions, entries);
		assert.deepEqual(agent("reviewer")?.subagentOnlyExtensions, entries);
	});

	it("resolves provider-scoped override paths", () => {
		writeSettings(projectSettingsPath(), { agentOverridesByProvider: { anthropic: { reviewer: { subagentOnlyExtensions: ["./g.ts"] } } } });

		assert.deepEqual(agent("reviewer", "anthropic")?.subagentOnlyExtensions, [path.join(project, ".pi", "g.ts")]);
	});

	it("resolves default lists against the settings file that declares each one", () => {
		writeSettings(userSettingsPath(), { defaultExtensions: ["./user ext.ts", "npm:pi-pkg"] });
		writeSettings(projectSettingsPath(), { defaultSubagentOnlyExtensions: ["../project-child.ts"] });

		assert.deepEqual(agent("scout")?.extensions, [path.join(home, ".pi", "agent", "user ext.ts"), "npm:pi-pkg"]);
		assert.deepEqual(agent("scout")?.subagentOnlyExtensions, [path.join(project, "project-child.ts")]);
	});

	it("keeps the written spelling in the file when an override is updated", () => {
		writeSettings(projectSettingsPath(), { agentOverrides: { reviewer: { subagentOnlyExtensions: ["./h.ts"] } } });

		mergeBuiltinAgentOverride(project, "reviewer", "project", { disabled: false });

		const saved = JSON.parse(fs.readFileSync(projectSettingsPath(), "utf-8"));
		assert.deepEqual(saved.subagents.agentOverrides.reviewer.subagentOnlyExtensions, ["./h.ts"]);
	});
});
