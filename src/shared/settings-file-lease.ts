import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { createAtomicJsonWriter } from "./atomic-json.ts";
import { FileLeaseBusyError, withFileLease } from "./file-lease.ts";
import { waitForFileSystemRetry } from "./file-system-retry.ts";
import { isRecord } from "./is-record.ts";

// Pi core's SettingsManager locks settings.json with proper-lockfile's lockSync(path, { realpath: false }): it creates the
// directory `<path>.lock` and treats one whose mtime is older than 10 s as left by a killed holder.
const PI_SETTINGS_LOCK_STALE_MS = 10_000;
const PI_SETTINGS_LOCK_WAIT_MS = 200;

export function readSettingsFileStrict(filePath: string): Record<string, unknown> {
	if (!fs.existsSync(filePath)) return {};
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf-8");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to read settings file '${filePath}': ${message}`, { cause: error });
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to parse settings file '${filePath}': ${message}`, { cause: error });
	}
	if (!isRecord(parsed)) throw new Error(`Settings file '${filePath}' must contain a JSON object.`);
	return parsed;
}

/** Physical file a settings path writes to, following file and directory links (including a dangling file link). */
export function resolveSettingsWriteTarget(filePath: string): string {
	let targetPath = filePath;
	for (;;) {
		try {
			return fs.realpathSync.native(targetPath);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			// A trailing separator requires a directory; it cannot name a new settings file.
			if (targetPath.endsWith("/") || targetPath.endsWith(path.sep)) throw error;
		}

		// A missing target is allowed only when its physical parent already exists.
		const parentPath = fs.realpathSync.native(path.dirname(targetPath));
		const unresolvedPath = path.join(parentPath, path.basename(targetPath));
		let linkText: string;
		try {
			linkText = fs.readlinkSync(unresolvedPath);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			return unresolvedPath;
		}
		// Keep link text intact so the filesystem follows directory links before "..".
		targetPath = path.isAbsolute(linkText) ? linkText : `${parentPath}${path.sep}${linkText}`;
	}
}

function tryPiSettingsLock(lockPath: string): boolean {
	try {
		fs.mkdirSync(lockPath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	let mtimeMs: number;
	try {
		mtimeMs = fs.statSync(lockPath).mtimeMs;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	if (mtimeMs >= Date.now() - PI_SETTINGS_LOCK_STALE_MS) return false;
	fs.rmSync(lockPath, { recursive: true, force: true });
	try {
		fs.mkdirSync(lockPath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

function withPiSettingsLock<T>(lockPath: string, action: () => T): T {
	const deadline = performance.now() + PI_SETTINGS_LOCK_WAIT_MS;
	while (!tryPiSettingsLock(lockPath)) {
		const remaining = deadline - performance.now();
		if (remaining <= 0) throw new FileLeaseBusyError(`Timed out waiting for another process to finish updating ${lockPath.slice(0, -".lock".length)}.`);
		waitForFileSystemRetry(Math.min(10, remaining));
	}
	try {
		return action();
	} finally {
		fs.rmSync(lockPath, { recursive: true, force: true });
	}
}

/**
 * Hold the physical settings file's lease, and Pi core's settings lock, for a whole read-modify-write.
 * Pi locks the path it was given without following a final symlink, so a linked settings file is locked both at the
 * link, where a Pi given that path locks it, and at its physical target.
 */
export function withSettingsFileLease<T>(filePath: string, action: () => T): T {
	const requested = path.resolve(filePath);
	fs.mkdirSync(path.dirname(requested), { recursive: true });
	const target = resolveSettingsWriteTarget(requested);
	// Compare entries, not spellings: a case-insensitive disk gives one file several names. A symlink is a different
	// entry from the file it resolves to, so its two locks are never one folder; any other path takes one lock.
	const lockPaths = [`${requested}.lock`, ...(isSymlink(requested) ? [`${target}.lock`] : [])];
	return withFileLease(target, () => lockPaths.reduceRight<() => T>((inner, lockPath) => () => withPiSettingsLock(lockPath, inner), action)());
}

function isSymlink(filePath: string): boolean {
	try {
		return fs.lstatSync(filePath).isSymbolicLink();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** Replace the settings file's physical target in one rename, so a reader never sees it empty or half written. */
export function writeSettingsFile(filePath: string, settings: Record<string, unknown>): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const targetPath = resolveSettingsWriteTarget(filePath);
	let existingMode: number | undefined;
	try {
		existingMode = fs.statSync(targetPath).mode & 0o7777;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	if (existingMode !== undefined) fs.accessSync(targetPath, fs.constants.W_OK);

	const tempMode = existingMode === undefined ? undefined : existingMode | 0o200;
	// Reuse the atomic temp/rename path while retaining settings' newline and existing mode.
	const writeAtomicSettings = createAtomicJsonWriter({
		mode: tempMode,
		fs: {
			mkdirSync: fs.mkdirSync,
			writeFileSync: (tempPath, data, options) => {
				return fs.writeFileSync(tempPath, `${data}\n`, options);
			},
			renameSync: (sourcePath, destinationPath) => {
				if (existingMode !== undefined) fs.chmodSync(sourcePath, existingMode);
				fs.renameSync(sourcePath, destinationPath);
			},
			rmSync: fs.rmSync,
		},
	});
	writeAtomicSettings(targetPath, settings);
}
