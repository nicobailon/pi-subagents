import assert from "node:assert/strict";
import { fork } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { writeUserWatchdogEnabled } from "../../src/watchdog/settings.ts";

const fixture = fileURLToPath(new URL("../fixtures/settings-race-writer.mjs", import.meta.url));

function writer(root: string, project: string, target: string, role: string, operation: string, agentDir: string, watchedLock: string) {
	// Each process gets its own temp root: settings coordination must not depend on sharing one.
	const tempRoot = fs.mkdtempSync(path.join(root, `temp-${role}-`));
	const child = fork(fixture, [project, target, root, role, operation, watchedLock], {
		execArgv: ["--experimental-strip-types"],
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENTS_TEMP_ROOT: tempRoot },
		stdio: ["ignore", "ignore", "pipe", "ipc"],
	});
	let stderr = "";
	child.stderr!.on("data", (data) => { stderr += data; });
	const seen = new Set<string>();
	const listeners: Array<() => void> = [];
	child.on("message", (message: { type: string }) => {
		seen.add(message.type);
		for (const listener of listeners) listener();
	});
	const done = new Promise<void>((resolve, reject) => {
		child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(stderr || `${role} writer exited ${code}`)));
	});
	const message = (type: string) => new Promise<void>((resolve) => {
		const check = () => { if (seen.has(type)) resolve(); };
		listeners.push(check);
		check();
	});
	return { child, done, message };
}

/** Pause the first writer mid-save, start the second, and release the first once the second reaches the watched lock or finishes. */
async function race(options: { first: string; second: string; fileAlias?: "second" | "both"; watchedLock?: "write-lock" | "lock" }): Promise<any> {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "settings-race-")));
	const project = path.join(root, "project");
	const config = path.join(project, ".pi");
	fs.mkdirSync(path.join(config, "profiles", "pi-subagents"), { recursive: true });
	fs.writeFileSync(path.join(config, "profiles", "pi-subagents", "race.json"), JSON.stringify({ subagents: { agentOverrides: { reviewer: { model: "example/profile" } } } }));
	const target = path.join(config, "settings.json");
	fs.writeFileSync(target, JSON.stringify({ unrelated: true }));
	let secondProject = project;
	let firstProject = project;
	if (options.fileAlias) {
		secondProject = path.join(root, "alias");
		fs.mkdirSync(path.join(secondProject, ".pi"), { recursive: true });
		fs.symlinkSync(target, path.join(secondProject, ".pi", "settings.json"));
		if (options.fileAlias === "both") firstProject = secondProject;
	}
	const watchedLock = options.watchedLock ?? "write-lock";
	const first = writer(root, firstProject, target, "first", options.first, config, watchedLock);
	const second = writer(root, secondProject, target, "second", options.second, config, watchedLock);
	const timeout = setTimeout(() => { first.child.kill("SIGKILL"); second.child.kill("SIGKILL"); }, 20_000);
	try {
		await Promise.all([first.message("ready"), second.message("ready")]);
		fs.writeFileSync(path.join(root, "first.start"), "");
		await first.message("paused");
		fs.writeFileSync(path.join(root, "second.start"), "");
		await Promise.race([second.message("lock-attempt"), second.done]);
		fs.writeFileSync(path.join(root, "release"), "");
		await Promise.all([first.done, second.done]);
		assert.equal(fs.existsSync(`${target}.write-lock`), false);
		assert.equal(fs.existsSync(`${target}.lock`), false);
		if (options.fileAlias) {
			assert.equal(fs.lstatSync(path.join(secondProject, ".pi", "settings.json")).isSymbolicLink(), true);
			assert.equal(fs.existsSync(path.join(secondProject, ".pi", "settings.json.lock")), false);
		}
		return JSON.parse(fs.readFileSync(target, "utf-8"));
	} finally {
		clearTimeout(timeout);
		fs.rmSync(root, { recursive: true, force: true });
	}
}

it("keeps agent overrides saved by two processes at once", async () => {
	const saved = await race({ first: "save", second: "save" });
	assert.equal(saved.unrelated, true);
	assert.equal(saved.subagents.agentOverrides.first.disabled, true);
	assert.equal(saved.subagents.agentOverrides.second.disabled, true);
});

it("keeps a watchdog change made while another process applies a profile", async () => {
	const saved = await race({ first: "watchdog", second: "profile" });
	assert.equal(saved.subagents.watchdog.enabled, true);
	assert.equal(saved.subagents.agentOverrides.reviewer.model, "example/profile");
});

it("coordinates a settings file reached through a symlink", { skip: process.platform === "win32" }, async () => {
	const saved = await race({ first: "save", second: "save", fileAlias: "second" });
	assert.deepEqual(Object.keys(saved.subagents.agentOverrides).sort(), ["first", "second"]);
});

it("keeps an agent override saved while Pi core is saving its own setting", async () => {
	const saved = await race({ first: "pi", second: "save", watchedLock: "lock" });
	assert.equal(saved.unrelated, true);
	assert.equal(saved.defaultThinkingLevel, "high");
	assert.equal(saved.subagents.agentOverrides.second.disabled, true);
});

it("keeps Pi core's save made while a watchdog change is being written", async () => {
	const saved = await race({ first: "watchdog", second: "pi", watchedLock: "lock" });
	assert.equal(saved.unrelated, true);
	assert.equal(saved.defaultThinkingLevel, "high");
	assert.equal(saved.subagents.watchdog.enabled, true);
});

it("keeps an agent override saved while Pi core saves the same symlinked settings file", { skip: process.platform === "win32" }, async () => {
	const saved = await race({ first: "pi", second: "save", fileAlias: "both", watchedLock: "lock" });
	assert.equal(saved.defaultThinkingLevel, "high");
	assert.equal(saved.subagents.agentOverrides.second.disabled, true);
});

it("keeps an agent override saved through a symlink while Pi core saves the file it points to", { skip: process.platform === "win32" }, async () => {
	const saved = await race({ first: "pi", second: "save", fileAlias: "second", watchedLock: "lock" });
	assert.equal(saved.defaultThinkingLevel, "high");
	assert.equal(saved.subagents.agentOverrides.second.disabled, true);
});

it("waits out Pi core's live settings lock and takes over one a killed process left behind", () => {
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "settings-pi-lock-"));
	const settingsPath = path.join(agentDir, "settings.json");
	const lock = `${settingsPath}.lock`;
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		fs.writeFileSync(settingsPath, JSON.stringify({ unrelated: true }));
		fs.mkdirSync(lock);
		assert.throws(() => writeUserWatchdogEnabled(true), /Timed out waiting for another process to finish updating/);
		assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, "utf-8")), { unrelated: true });

		const killedAt = new Date(Date.now() - 60_000);
		fs.utimesSync(lock, killedAt, killedAt);
		writeUserWatchdogEnabled(true);
		assert.equal(JSON.parse(fs.readFileSync(settingsPath, "utf-8")).subagents.watchdog.enabled, true);
		assert.equal(fs.existsSync(lock), false);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

it("saves a settings file whose stored name differs in letter case from the path asked for", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "settings-case-"));
	fs.mkdirSync(path.join(root, "Agent"));
	fs.writeFileSync(path.join(root, "Agent", "Settings.json"), JSON.stringify({ unrelated: true }));
	const agentDir = path.join(root, "agent");
	// On a case-insensitive disk (the macOS and Windows default) both spellings name one file; elsewhere they are two files.
	const caseInsensitive = fs.existsSync(path.join(agentDir, "settings.json"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		writeUserWatchdogEnabled(true);
		const saved = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"));
		assert.equal(saved.subagents.watchdog.enabled, true);
		if (caseInsensitive) {
			assert.equal(saved.unrelated, true);
			assert.deepEqual(fs.readdirSync(path.join(root, "Agent")), ["Settings.json"]);
		} else {
			assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "Agent", "Settings.json"), "utf-8")), { unrelated: true });
		}
		assert.deepEqual(fs.readdirSync(agentDir).filter((name) => name.endsWith(".lock")), []);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(root, { recursive: true, force: true });
	}
});
