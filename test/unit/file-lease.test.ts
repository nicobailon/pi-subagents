import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { FileLeaseBusyError, tryLease, withFileLease } from "../../src/shared/file-lease.ts";

const moduleUrl = new URL("../../src/shared/file-lease.ts", import.meta.url).href;

// A child process takes the lease (and runs `then`), and dies inside the fs call `patch` replaces, as a killed Pi would.
function killedInside(lockPath: string, patch: string, then = ""): void {
	const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
		import fs from 'node:fs';
		import path from 'node:path';
		import { syncBuiltinESMExports } from 'node:module';
		${patch}
		syncBuiltinESMExports();
		const { tryLease } = await import(${JSON.stringify(moduleUrl)});
		const release = tryLease(process.argv[1]);
		${then}
		process.exit(release ? 82 : 83);
	`, lockPath], { encoding: "utf-8", timeout: 30_000 });
	assert.equal(child.status, 81, child.error?.message || child.stderr);
}

it("withFileLease waits a bounded time for a live owner, then updates once it is released", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-file-lease-"));
	const file = path.join(fs.realpathSync(dir), "history.json");
	const release = tryLease(`${file}.write-lock`);
	assert.ok(release);
	assert.throws(() => withFileLease(file, () => "never", 30), /Timed out waiting for another process to finish updating/);
	release();
	assert.equal(withFileLease(file, () => "updated", 30), "updated");
	assert.equal(fs.existsSync(`${file}.write-lock`), false);
});

it("withFileLease with no wait makes one attempt and reports a busy lease as FileLeaseBusyError", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-file-lease-"));
	const file = path.join(fs.realpathSync(dir), "history.json");
	const release = tryLease(`${file}.write-lock`);
	assert.ok(release);
	assert.throws(() => withFileLease(file, () => "never", 0), (error) => error instanceof FileLeaseBusyError && /Timed out waiting/.test(error.message));
	release();
	assert.equal(withFileLease(file, () => "updated", 0), "updated");
});

it("a reclaimer whose read owner released and exited before its pid check leaves the next owner's lease alone", () => {
	const lockPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-file-lease-")), "settings.json.write-lock");
	const releaseA = tryLease(lockPath)!;
	const kill = process.kill;
	let releaseC: (() => void) | undefined;
	process.kill = ((pid: number, signal?: string | number) => {
		if (signal !== 0 || releaseC) return kill.call(process, pid, signal);
		releaseA(); // A releases and exits while R is between reading owner.json and checking A's pid
		releaseC = tryLease(lockPath);
		throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
	}) as typeof process.kill;
	try { assert.equal(tryLease(lockPath), undefined); } finally { process.kill = kill; }
	assert.ok(releaseC);
	assert.ok(fs.existsSync(path.join(lockPath, "owner.json")));
	releaseC();
	assert.equal(fs.existsSync(lockPath), false);
});

it("a process killed while taking the lease leaves it free for the next caller", () => {
	const lockPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-file-lease-")), "settings.json.write-lock");
	killedInside(lockPath, `const write = fs.writeFileSync; fs.writeFileSync = (file, ...args) => { if (String(file).endsWith('owner.json')) process.exit(81); return write(file, ...args); };`);
	const release = tryLease(lockPath);
	assert.ok(release, "the next caller gets the lease");
	release();
});

it("a process killed while releasing the lease leaves it free for the next caller", () => {
	const lockPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-file-lease-")), "settings.json.write-lock");
	// The recursive delete has removed owner.json and not yet the directory.
	killedInside(lockPath, `const rm = fs.rmSync; fs.rmSync = (target, options) => { if (options?.recursive && !options.force) { fs.unlinkSync(path.join(String(target), 'owner.json')); process.exit(81); } return rm(target, options); };`, "release();");
	const release = tryLease(lockPath);
	assert.ok(release, "the next caller gets the lease");
	release();
});

it("a call that loses the lock to a holder who releases right after still waits and gets the lease", () => {
	const file = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-file-lease-"))), "settings.json");
	const nodeFs = createRequire(import.meta.url)("node:fs") as typeof fs;
	const rename = nodeFs.renameSync;
	let armed = true;
	nodeFs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
		if (!armed || !String(from).includes(".candidate-")) return rename(from, to);
		armed = false;
		// Another caller takes the lease just before this rename and releases it just after the rename fails.
		const releaseOther = tryLease(`${file}.write-lock`)!;
		try { return rename(from, to); } finally { releaseOther(); }
	}) as typeof fs.renameSync;
	syncBuiltinESMExports();
	try { assert.equal(withFileLease(file, () => "updated", 200), "updated"); }
	finally { nodeFs.renameSync = rename; syncBuiltinESMExports(); }
	assert.equal(armed, false);
});
