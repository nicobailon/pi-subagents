import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { resolveSubagentWorktreeSetupSettings } from "../../src/agents/agents.ts";

let tempHome = "";
let tempProject = "";
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalPiCodingAgentDir = process.env.PI_CODING_AGENT_DIR;

function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function writeUserSettings(settings: unknown): void {
	writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), settings);
}

function writeProjectSettings(settings: unknown): void {
	writeJson(path.join(tempProject, ".pi", "settings.json"), settings);
}

describe("subagents.worktreeSetupHook settings", () => {
	beforeEach(() => {
		tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-worktree-settings-home-"));
		tempProject = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-worktree-settings-project-"));
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
		delete process.env.PI_CODING_AGENT_DIR;
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		if (originalUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = originalUserProfile;
		if (originalPiCodingAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalPiCodingAgentDir;
		fs.rmSync(tempHome, { recursive: true, force: true });
		fs.rmSync(tempProject, { recursive: true, force: true });
	});

	it("returns nothing when no settings file sets the hook", () => {
		assert.deepEqual(resolveSubagentWorktreeSetupSettings(tempProject, "both", true), {});
	});

	it("reads the hook and timeout from user settings", () => {
		writeUserSettings({ subagents: { worktreeSetupHook: "./scripts/setup-worktree.mjs", worktreeSetupHookTimeoutMs: 45000 } });
		assert.deepEqual(resolveSubagentWorktreeSetupSettings(tempProject, "both", true), {
			worktreeSetupHook: "./scripts/setup-worktree.mjs",
			worktreeSetupHookTimeoutMs: 45000,
		});
	});

	it("prefers project settings over user settings", () => {
		writeUserSettings({ subagents: { worktreeSetupHook: "./user-hook.mjs", worktreeSetupHookTimeoutMs: 45000 } });
		writeProjectSettings({ subagents: { worktreeSetupHook: ".pi/worktree-setup.py", worktreeSetupHookTimeoutMs: 15000 } });
		assert.deepEqual(resolveSubagentWorktreeSetupSettings(tempProject, "both", true), {
			worktreeSetupHook: ".pi/worktree-setup.py",
			worktreeSetupHookTimeoutMs: 15000,
			worktreeSetupHookFromProject: true,
		});
	});

	it("resolves the hook and timeout independently", () => {
		writeUserSettings({ subagents: { worktreeSetupHookTimeoutMs: 45000 } });
		writeProjectSettings({ subagents: { worktreeSetupHook: ".pi/worktree-setup.py" } });
		assert.deepEqual(resolveSubagentWorktreeSetupSettings(tempProject, "both", true), {
			worktreeSetupHook: ".pi/worktree-setup.py",
			worktreeSetupHookTimeoutMs: 45000,
			worktreeSetupHookFromProject: true,
		});
	});

	it("ignores an untrusted project's hook", () => {
		writeUserSettings({ subagents: { worktreeSetupHook: "./user-hook.mjs" } });
		writeProjectSettings({ subagents: { worktreeSetupHook: ".pi/worktree-setup.py" } });
		assert.deepEqual(resolveSubagentWorktreeSetupSettings(tempProject, "both", false), {
			worktreeSetupHook: "./user-hook.mjs",
		});
	});

	it("reads only the settings the agent scope reads, like agent discovery", () => {
		writeUserSettings({ subagents: { worktreeSetupHook: "./user-hook.mjs" } });
		writeProjectSettings({ subagents: { worktreeSetupHook: ".pi/worktree-setup.py" } });
		assert.deepEqual(resolveSubagentWorktreeSetupSettings(tempProject, "user", true), { worktreeSetupHook: "./user-hook.mjs" });
		assert.deepEqual(resolveSubagentWorktreeSetupSettings(tempProject, "project", true), { worktreeSetupHook: ".pi/worktree-setup.py", worktreeSetupHookFromProject: true });
	});

	it("reports a settings file that cannot be parsed instead of using the next source's hook", () => {
		writeUserSettings({ subagents: { worktreeSetupHook: "./user-hook.mjs" } });
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		fs.writeFileSync(path.join(tempProject, ".pi", "settings.json"), "{ not json", "utf-8");
		assert.throws(() => resolveSubagentWorktreeSetupSettings(tempProject, "both", true), /Failed to parse settings file/);
	});

	it("reports an unreadable settings file instead of ignoring it", () => {
		fs.mkdirSync(path.join(tempProject, ".pi", "settings.json"), { recursive: true });
		assert.throws(() => resolveSubagentWorktreeSetupSettings(tempProject, "both", true), /Failed to read settings file/);
	});

	it("rejects invalid values in settings", () => {
		writeUserSettings({ subagents: { worktreeSetupHook: "  " } });
		assert.throws(() => resolveSubagentWorktreeSetupSettings(tempProject, "both", true), /invalid 'worktreeSetupHook'; expected a non-empty string/);
		writeUserSettings({ subagents: { worktreeSetupHookTimeoutMs: 0 } });
		assert.throws(() => resolveSubagentWorktreeSetupSettings(tempProject, "both", true), /invalid 'worktreeSetupHookTimeoutMs'; expected a positive integer/);
		writeUserSettings({ subagents: { worktreeSetupHookTimeoutMs: 1.5 } });
		assert.throws(() => resolveSubagentWorktreeSetupSettings(tempProject, "both", true), /invalid 'worktreeSetupHookTimeoutMs'; expected a positive integer/);
	});
});
