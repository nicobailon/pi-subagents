import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS, runFileSystemOperationWithRetry, waitForFileSystemRetry } from "./file-system-retry.ts";

type Owner = { token: string; pid: number; hostname: string; processStart?: string };

function startIdentity(pid: number): string | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
		return raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
	} catch { return undefined; }
}

function readOwner(lockPath: string): Owner | undefined {
	try {
		const owner = JSON.parse(fs.readFileSync(path.join(lockPath, "owner.json"), "utf-8"));
		if ((typeof owner.token !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(owner.token)) || typeof owner.hostname !== "string" || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return undefined;
		return owner;
	} catch { return undefined; }
}

function deadOwner(owner: Owner): boolean {
	if (owner.hostname !== os.hostname()) return false;
	try { process.kill(owner.pid, 0); }
	catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
	const current = startIdentity(owner.pid);
	return owner.processStart !== undefined && current !== undefined && owner.processStart !== current;
}

// A lease reaches lockPath only as a renamed candidate that already holds its owner.json, so a
// process killed while taking it leaves garbage beside the lock, never an ownerless lock at it.
function placeLease(lockPath: string, owner: Owner): boolean {
	const candidate = `${lockPath}.candidate-${owner.token}`;
	fs.mkdirSync(candidate, { mode: 0o700 });
	try {
		fs.writeFileSync(path.join(candidate, "owner.json"), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
		try {
			fs.renameSync(candidate, lockPath);
			return true;
		} catch (error) {
			// Another call's lease reached the path first, and may already be released again: a rename onto a
			// nonempty directory fails with ENOTEMPTY or EEXIST, or on Windows with EPERM, EACCES or EBUSY.
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOTEMPTY" || code === "EEXIST" || code === "EPERM" || code === "EACCES" || code === "EBUSY" || fs.existsSync(lockPath)) return false;
			throw error;
		}
	} finally {
		fs.rmSync(candidate, { recursive: true, force: true });
	}
}

/**
 * Unknown owners and live processes are never evicted merely because a lock is old. This code never
 * leaves an ownerless lock: taking and releasing a lease each finish with one rename.
 */
export function tryLease(lockPath: string): (() => void) | undefined {
	const owner: Owner = { token: randomUUID(), pid: process.pid, hostname: os.hostname(), processStart: startIdentity(process.pid) };
	// Check first: on POSIX a rename silently replaces an empty directory, the ownerless lock an
	// older version can leave when it is killed, and an unknown owner is never evicted.
	if (!fs.existsSync(lockPath) && placeLease(lockPath, owner)) {
		return () => {
			if (readOwner(lockPath)?.token !== owner.token) return;
			// Move the lease aside before deleting it, so a crash inside the delete leaves no ownerless lock.
			// Windows refuses to rename a directory while another process reads its owner.json; that clears in moments.
			const released = `${lockPath}.released-${owner.token}`;
			runFileSystemOperationWithRetry(() => fs.renameSync(lockPath, released), { retryDelaysMs: process.platform === "win32" ? DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS : [] });
			fs.rmSync(released, { recursive: true });
		};
	}
	const previous = readOwner(lockPath);
	if (!previous || !deadOwner(previous)) return undefined;
	// The owner may have released and exited after the read, and another call taken the path.
	// A dead owner cannot release, so a lease that still names it now stays put until it is retired.
	if (readOwner(lockPath)?.token !== previous.token) return undefined;
	// Retain the nonempty old directory as a fence: a delayed reclaimer of
	// this token cannot rename a replacement lease over that destination.
	const retired = `${lockPath}.retired-${previous.token}`;
	try { fs.renameSync(lockPath, retired); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" || readOwner(retired)?.token === previous.token) return undefined;
		throw error;
	}
	if (readOwner(retired)?.token !== previous.token) throw new Error(`Retired lock owner changed during recovery: ${lockPath}`);
	return tryLease(lockPath);
}

/** Another live owner held the lease for the whole wait. */
export class FileLeaseBusyError extends Error {}

/**
 * Hold a lease beside `filePath` for a short synchronous update, waiting at most `waitMs` for another owner.
 * The wait blocks the calling thread; `waitMs: 0` makes one attempt and never waits.
 */
export function withFileLease<T>(filePath: string, action: () => T, waitMs = 200): T {
	const requested = path.resolve(filePath);
	const absolute = path.join(fs.realpathSync.native(path.dirname(requested)), path.basename(requested));
	const lockPath = `${absolute}.write-lock`;
	const deadline = performance.now() + waitMs;
	let release = tryLease(lockPath);
	while (!release) {
		const remaining = deadline - performance.now();
		if (remaining <= 0) throw new FileLeaseBusyError(`Timed out waiting for another process to finish updating ${absolute}.`);
		waitForFileSystemRetry(Math.min(10, remaining));
		release = tryLease(lockPath);
	}
	try { return action(); } finally { release(); }
}
