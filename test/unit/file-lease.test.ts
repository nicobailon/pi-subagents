import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { FileLeaseBusyError, tryLease, withFileLease } from "../../src/shared/file-lease.ts";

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
