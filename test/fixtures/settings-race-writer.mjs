// One side of a two-process settings race. "first" pauses inside its save until "second"
// tries to take the watched lock (or the test releases it); "second" retries a lock timeout.
// The watched lock is pi-subagents' own lease by default, or Pi core's `settings.json.lock`.
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

const [project, target, barriers, role, operation, watchedLock = "write-lock"] = process.argv.slice(2);
const wait = (...files) => {
	const deadline = Date.now() + 10_000;
	while (!files.some((file) => fs.existsSync(file))) {
		if (Date.now() > deadline) throw new Error(`Barrier ${files.join(" or ")} expired`);
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
	}
};
const writeFileSync = fs.writeFileSync;
const existsSync = fs.existsSync;
const mkdirSync = fs.mkdirSync;
let paused = false;
// Agent overrides save through a temp file beside the target; Profile and Watchdog write the target directly.
const name = path.basename(target);
const isSave = (file) => typeof file === "string" && (path.basename(file) === name || path.basename(file).startsWith(`.${name}.`));
fs.writeFileSync = function (file, ...args) {
	if (role === "first" && !paused && isSave(file)) {
		paused = true;
		process.send({ type: "paused" });
		// The marker is a synchronous file, so release does not depend on IPC delivery.
		wait(path.join(barriers, "release"), path.join(barriers, "second.attempted"));
	}
	return writeFileSync.call(fs, file, ...args);
};
let attempted = false;
const attempt = () => {
	attempted = true;
	writeFileSync.call(fs, path.join(barriers, "second.attempted"), "");
	process.send({ type: "lock-attempt" });
};
// The lease's first step is checking whether its lock directory exists.
fs.existsSync = function (dir, ...args) {
	// Compare names: the lease resolves the directory natively, which can differ in form on Windows.
	if (role === "second" && !attempted && watchedLock === "write-lock" && path.basename(String(dir)) === `${name}.write-lock`) attempt();
	return existsSync.call(fs, dir, ...args);
};
// Pi core's lock is taken by creating its directory. Only a refused attempt counts: a second writer that never
// meets the first one's lock finishes first, so the test then releases the first writer's stale save.
fs.mkdirSync = function (dir, ...args) {
	try {
		return mkdirSync.call(fs, dir, ...args);
	} catch (error) {
		if (role === "second" && !attempted && watchedLock === "lock" && error.code === "EEXIST" && path.basename(String(dir)) === `${name}.lock`) attempt();
		throw error;
	}
};
syncBuiltinESMExports();
const agents = await import("../../src/agents/agents.ts");
const watchdog = await import("../../src/watchdog/settings.ts");
const profiles = await import("../../src/profiles/profiles.ts");
const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
process.send({ type: "ready" });
wait(path.join(barriers, `${role}.start`));
const run = async () => {
	if (operation === "save") agents.saveBuiltinAgentOverride(project, role, "project", { disabled: true });
	else if (operation === "watchdog") watchdog.writeUserWatchdogEnabled(true);
	else if (operation === "profile") profiles.applySubagentProfile("race");
	else if (operation === "pi") {
		// Pi core's own save of one setting, through the SettingsManager every Pi window uses.
		const pi = SettingsManager.create(project, path.join(project, ".pi"));
		pi.setDefaultThinkingLevel("high");
		await pi.flush();
		const error = pi.drainErrors()[0]?.error;
		if (error) throw error;
	} else throw new Error(`Unknown operation ${operation}`);
};
// A slow runner can outlast the 200 ms lock wait; retrying still proves the second save waited.
for (let attempt = 1; ; attempt++) {
	try { await run(); break; }
	catch (error) { if (attempt >= 20 || !/Timed out waiting for another process|Lock file is already being held/.test(String(error))) throw error; }
}
process.disconnect();
