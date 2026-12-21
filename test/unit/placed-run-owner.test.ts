import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { assertWindowsPrivateDir, createPlacedRuntimeDir, discoverPlacedBridgeManifest, readLocalManifestText, removePlacedRuntimeDir } from "../../src/runs/shared/placed-run-owner.ts";
import { localMachineAccess } from "../../src/runs/shared/local-machine-access.ts";
import type { PlacementCommandResult, PlacementMachineAccess } from "../../src/runs/shared/placement-host.ts";

const runtimeDir = process.platform === "win32" ? path.join(os.tmpdir(), "pi-subagents-herdr-run_aaaa", "manifest-run") : "/tmp/pi-subagents-herdr-run_aaaa/manifest-run";
const runId = "run_aaaaaaaaaaaa";
const manifest = { runId, socketPath: `${runtimeDir}/bridge.sock`, nativeSessionId: "native-1", packageVersion: "1.2.3", protocol: 1 };

function manifestAccess(read: () => Promise<PlacementCommandResult>): PlacementMachineAccess {
	return { shellCommand: (script) => script, run: () => ({ status: 1, stdout: "", stderr: "" }), runAsync: read, openSockets: () => { throw new Error("unused"); } };
}

describe("placed bridge manifest discovery", () => {
	it("gives up at a wall-clock deadline however long each poll takes", async () => {
		// Each empty poll takes 100 ms, like a read over SSH while the child still boots its extensions.
		const access = manifestAccess(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); return { status: 1, stdout: "", stderr: "" }; });
		const started = Date.now();
		await assert.rejects(
			() => discoverPlacedBridgeManifest(access, runId, runtimeDir, "The placed Pi never published its bridge manifest.", 120),
			/The placed Pi never published its bridge manifest\./u,
		);
		assert.ok(Date.now() - started < 2_000, "the deadline bounds the wait");
	});

	it("rejects a manifest that belongs to another run or escapes its runtime directory", async () => {
		for (const foreign of [{ ...manifest, runId: "run_bbbbbbbbbbbb" }, { ...manifest, socketPath: "/tmp/elsewhere/bridge.sock" }]) {
			// The Windows branch reads the runtime directory directly, so the manifest has to exist on disk there.
			if (process.platform === "win32") { fs.mkdirSync(runtimeDir, { recursive: true }); fs.writeFileSync(path.join(runtimeDir, "manifest.json"), JSON.stringify(foreign)); }
			try {
				await assert.rejects(() => discoverPlacedBridgeManifest(manifestAccess(async () => ({ status: 0, stdout: JSON.stringify(foreign), stderr: "" })), runId, runtimeDir), /identity is incomplete or outside its owned runtime directory/u);
			} finally { fs.rmSync(runtimeDir, { recursive: true, force: true }); if (process.platform === "win32") fs.rmSync(path.dirname(runtimeDir), { recursive: true, force: true }); }
		}
	});
});

describe("placed runtime directory removal", { skip: process.platform === "win32" }, () => {
	it("counts a directory the child already removed as removed, and still refuses a path it does not own", () => {
		const parent = fs.mkdtempSync(path.join(os.tmpdir(), "pi-placed-rm-"));
		try {
			const owned = path.join(parent, "pi-subagents-herdr-run-gone");
			fs.mkdirSync(owned);
			removePlacedRuntimeDir(localMachineAccess(), owned);
			assert.equal(fs.existsSync(owned), false);
			removePlacedRuntimeDir(localMachineAccess(), owned);
			assert.throws(() => removePlacedRuntimeDir(localMachineAccess(), path.join(parent, "other-dir")), /Could not remove the exact owned remote runtime directory/u);
		} finally { fs.rmSync(parent, { recursive: true, force: true }); }
	});
});

describe("windows manifest reads and runtime removal", { skip: process.platform !== "win32" }, () => {
	it("returns an empty string only when the manifest is missing and keeps other read errors", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-manifest-read-"));
		try {
			assert.equal(readLocalManifestText(dir), "");
			fs.mkdirSync(path.join(dir, "manifest.json"));
			assert.throws(() => readLocalManifestText(dir), /not a plain file|EISDIR|EPERM|ENOTDIR|EACCES/u);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});
	it("refuses to remove a run-private directory outside the temp directory", () => {
		const parent = fs.mkdtempSync(path.join(os.tmpdir(), "pi-manifest-rm-"));
		try {
			const outside = path.join(parent, "pi-subagents-herdr-elsewhere");
			fs.mkdirSync(outside);
			assert.throws(() => removePlacedRuntimeDir(localMachineAccess(), outside), /outside the temp directory/u);
			assert.equal(fs.existsSync(outside), true);
		} finally { fs.rmSync(parent, { recursive: true, force: true }); }
	});
	it("refuses a runtime directory whose ACL grants access to a broad principal", () => {
		assert.throws(() => assertWindowsPrivateDir("C:\\tmp\\x", () => "C:\\tmp\\x BUILTIN\\Users:(OI)(CI)(F)\n"), /users/u);
		assert.throws(() => assertWindowsPrivateDir("C:\\tmp\\x", () => "S-1-1-0:(F)\n"), /s-1-1-0/u);
		assert.doesNotThrow(() => assertWindowsPrivateDir("C:\\tmp\\x", () => "C:\\tmp\\x NT AUTHORITY\\SYSTEM:(F)\n                              BUILTIN\\Administrators:(F)\n                              BOYCE\\1:(F)\n"));
	});
	it("accepts the real %TEMP% runtime directory on this machine", async () => {
		const dir = await createPlacedRuntimeDir({} as never, "run-acl-0001");
		try { assert.equal(fs.existsSync(dir), true); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});
	it("ignores deny entries that restrict access instead of exposing the directory", () => {
		assert.doesNotThrow(() => assertWindowsPrivateDir("C:\\tmp\\x", () => "C:\\tmp\\x BUILTIN\\Users:(DENY)(WDAC)\n"));
	});
	it("removes the runtime directory when the ACL check fails", async () => {
		const savedPath = process.env.PATH;
		process.env.PATH = "";
		try { await assert.rejects(() => createPlacedRuntimeDir({} as never, "run-acl-fail"), /Could not read the ACL/u); } finally { process.env.PATH = savedPath; }
		assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("pi-subagents-herdr-run-acl-fail")), []);
	});
});
