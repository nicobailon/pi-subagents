import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { buildInProcessChildLaunch, inheritedChildRuntime } from "../../src/runs/shared/child-launch.ts";
import { createDefaultChildSessionFactory, type ChildSessionLaunch, type PiCodingAgentModule } from "../../src/runs/shared/child-session.ts";

let dir = "";
let agentDir = "";
let project = "";
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

function writeFile(filePath: string, content: string): string {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content);
	return fs.realpathSync(filePath);
}

function writeSettings(settingsPath: string, requiredExtensions: string[]): void {
	writeFile(settingsPath, JSON.stringify({ subagents: { requiredExtensions } }));
}

function launchInput(cwd: string, projectTrusted = true) {
	return { parentSessionId: "required-setting", sessionEnabled: false, inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false, cwd, projectTrusted, childAgentName: "worker", childIndex: 0, host: "parent" as const };
}

/** Creates the child with real Pi extension loading and returns the loaded paths, or the creation error. */
async function loadChild(session: ChildSessionLaunch): Promise<string[]> {
	let loaded: string[] = [];
	// SAFETY: real Pi resource loading stops at createAgentSession; no other SDK members are used.
	const pi = {
		ModelRuntime: { create: async () => ({ refresh: async () => {} }) }, SettingsManager, DefaultResourceLoader,
		SessionManager: { inMemory: () => ({}) },
		createAgentSession: async ({ resourceLoader }: { resourceLoader: DefaultResourceLoader }) => {
			loaded = resourceLoader.getExtensions().extensions.map(({ resolvedPath }) => fs.existsSync(resolvedPath) ? fs.realpathSync(resolvedPath) : resolvedPath);
			throw new Error("reached session creation");
		},
	} as PiCodingAgentModule;
	const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi });
	try {
		await assert.rejects(() => factory.create(session), /reached session creation/);
	} finally {
		await factory.dispose();
	}
	return loaded;
}

beforeEach(() => {
	dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-required-setting-")));
	agentDir = path.join(dir, "agent");
	project = path.join(dir, "project");
	fs.mkdirSync(agentDir);
	fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("subagents.requiredExtensions", () => {
	it("loads the entry in a foreground child whose agent sets its own subagentOnlyExtensions and extensions: []", async () => {
		const guard = writeFile(path.join(dir, "guard.mjs"), "export default () => {};\n");
		const own = writeFile(path.join(dir, "own-tool.mjs"), "export default () => {};\n");
		writeSettings(path.join(agentDir, "settings.json"), [guard]);
		const launch = buildInProcessChildLaunch({ ...launchInput(project), extensions: [], subagentOnlyExtensions: [own] });
		assert.deepEqual(launch.launchResolvedExtensions.required, ["subagents.requiredExtensions.guard"]);
		const loaded = await loadChild(launch.session);
		assert.ok(loaded.includes(guard), `guard not loaded: ${loaded.join(", ")}`);
		assert.ok(loaded.includes(own), `own extension not loaded: ${loaded.join(", ")}`);
	});

	it("unions user and trusted-project entries and ignores an untrusted project's entries", () => {
		const userGuard = writeFile(path.join(dir, "user-guard.mjs"), "export default () => {};\n");
		const projectGuard = writeFile(path.join(project, "tools", "project-guard.mjs"), "export default () => {};\n");
		writeSettings(path.join(agentDir, "settings.json"), [userGuard]);
		writeSettings(path.join(project, ".pi", "settings.json"), [projectGuard, userGuard]);
		const trusted = buildInProcessChildLaunch({ ...launchInput(project), extensions: [] });
		assert.deepEqual(trusted.launchResolvedExtensions.required, ["subagents.requiredExtensions.user-guard", "subagents.requiredExtensions.project-guard"]);
		assert.deepEqual(trusted.session.extensionPaths.slice(-2), [userGuard, projectGuard]);
		const untrusted = buildInProcessChildLaunch({ ...launchInput(project, false), extensions: [] });
		assert.deepEqual(untrusted.launchResolvedExtensions.required, ["subagents.requiredExtensions.user-guard"]);
		assert.equal(untrusted.session.extensionPaths.includes(projectGuard), false);
	});

	it("keeps a project entry in a nested child launched with a different cwd", () => {
		const projectGuard = writeFile(path.join(project, "tools", "project-guard.mjs"), "export default () => {};\n");
		writeSettings(path.join(project, ".pi", "settings.json"), [projectGuard]);
		const elsewhere = path.join(dir, "elsewhere");
		fs.mkdirSync(elsewhere);
		const parent = buildInProcessChildLaunch({ ...launchInput(project), allowNestedSubagents: true });
		const nested = buildInProcessChildLaunch({ ...launchInput(elsewhere), parentSessionId: "nested-child", extensions: [], inherited: inheritedChildRuntime(parent.config) });
		assert.deepEqual(nested.launchResolvedExtensions.required, ["subagents.requiredExtensions.project-guard"]);
		assert.equal(nested.session.extensionPaths.at(-1), projectGuard);
	});

	it("rejects the launch when an entry is missing or fails to load", async () => {
		const userSettings = path.join(agentDir, "settings.json");
		writeSettings(userSettings, [path.join(dir, "missing-guard.mjs")]);
		assert.throws(
			() => buildInProcessChildLaunch({ ...launchInput(project), extensions: [] }),
			(error: Error) => error.message.includes(`Subagent settings in '${userSettings}' have invalid 'requiredExtensions'`) && error.message.includes("missing-guard.mjs' is not an existing extension file"),
		);
		const broken = writeFile(path.join(dir, "broken-guard.mjs"), "throw new Error('guard broke');\n");
		writeSettings(userSettings, [broken]);
		const launch = buildInProcessChildLaunch({ ...launchInput(project), extensions: [] });
		const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => ({ ModelRuntime: { create: async () => ({ refresh: async () => {} }) }, SettingsManager, DefaultResourceLoader, SessionManager: { inMemory: () => ({}) }, createAgentSession: async () => { throw new Error("reached session creation"); } }) as unknown as PiCodingAgentModule });
		try {
			await assert.rejects(() => factory.create(launch.session), /Required child extension failed to load: .*broken-guard\.mjs.*guard broke/);
		} finally {
			await factory.dispose();
		}
	});
});
