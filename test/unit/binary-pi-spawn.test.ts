import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { resolveStandalonePiExecutable } from "../../src/runs/shared/pi-spawn.ts";

for (const [argv1, execPath] of [
	["/$bunfs/root/pi-native", "/opt/standalone/pi-native"],
	["B:/~BUN/root/pi-native.exe", "C:\\Program Files\\pi\\pi-native.exe"],
	["B:\\~BUN\\root\\pi-native.exe", "C:\\Program Files\\pi\\pi-native.exe"],
]) describe(`compiled background host detection: ${argv1}`, () => {
	const host = { execPath, argv1, bunVersion: "1.4.2", env: {} };

	it("uses the actual image even when renamed", () => {
		assert.equal(resolveStandalonePiExecutable(host), host.execPath);
	});

	it("honors a nonempty override, otherwise retaining the actual image", () => {
		assert.equal(resolveStandalonePiExecutable({ ...host, env: { PI_SUBAGENT_PI_BINARY: " /custom/pi " } }), "/custom/pi");
		assert.equal(resolveStandalonePiExecutable({ ...host, env: { PI_SUBAGENT_PI_BINARY: " " } }), host.execPath);
	});

	it("does not treat an ordinary Bun script or Node as a compiled host", () => {
		for (const entry of ["", "/work/script.ts", "B:/work/script.ts", "/$bunfs-other/pi", "B:/~BUN-other/pi.exe", "C:/~BUN/root/pi.exe", "/work/B:/~BUN/pi.exe"]) {
			assert.equal(resolveStandalonePiExecutable({ ...host, argv1: entry }), undefined, entry);
		}
		assert.equal(resolveStandalonePiExecutable({ ...host, bunVersion: "" }), undefined);
	});
});

describe("pi-rust background host detection", () => {
	const hostSdk = { PI_RUST_VERSION: "0.12.45", getPackageDir: () => "/opt/pi-rust" };
	const host = { hostSdk, platform: "linux", execPath: "/usr/bin/node", env: {}, isExecutable: () => true } as const;

	for (const [platform, dir, binary] of [
		["linux", "/opt/pi-rust", "/opt/pi-rust/pi"],
		["darwin", "/Applications/Pi Rust", "/Applications/Pi Rust/pi"],
		["win32", "C:\\Program Files\\Pi Rust", "C:\\Program Files\\Pi Rust\\pi.exe"],
	] as const) {
		it(`uses the Pi image in the package directory on ${platform}, not the extension runtime`, () => {
			assert.equal(resolveStandalonePiExecutable({
				...host, platform, hostSdk: { ...hostSdk, getPackageDir: () => dir },
				isExecutable: (file) => file === binary,
			}), binary);
		});
	}

	it("preserves Bun image and explicit binary precedence", () => {
		const bun = { ...host, bunVersion: "1.4.2", argv1: "/$bunfs/root/pi-native", execPath: "/opt/pi-native" };
		assert.equal(resolveStandalonePiExecutable(bun), bun.execPath);
		assert.equal(resolveStandalonePiExecutable({ ...host, env: { PI_SUBAGENT_PI_BINARY: " /custom/pi " } }), "/custom/pi");
	});

	it("does not probe standard Pi or accept an override alone as a standalone signal", () => {
		let probes = 0;
		for (const PI_RUST_VERSION of [undefined, null, "", "  ", 1, true]) {
			assert.equal(resolveStandalonePiExecutable({
				...host, env: { PI_SUBAGENT_PI_BINARY: "/custom/pi" },
				hostSdk: { PI_RUST_VERSION, getPackageDir() { probes++; return "/opt/pi"; } },
			}), undefined);
		}
		assert.equal(probes, 0);
	});

	it("does not launch a directory or a non-executable file named pi", (t) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rust-bin-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const deps = { hostSdk: { ...hostSdk, getPackageDir: () => dir }, env: {} };
		const binary = path.join(dir, process.platform === "win32" ? "pi.exe" : "pi");
		fs.mkdirSync(binary);
		assert.equal(resolveStandalonePiExecutable(deps), undefined);
		if (process.platform !== "win32") {
			fs.rmdirSync(binary);
			fs.writeFileSync(binary, "", { mode: 0o644 });
			assert.equal(resolveStandalonePiExecutable(deps), undefined);
		}
	});

	it("rejects missing, malformed or inaccessible package directories and binaries", () => {
		for (const dir of [undefined, null, "", "  ", 1, "relative"]) {
			assert.equal(resolveStandalonePiExecutable({ ...host, hostSdk: { ...hostSdk, getPackageDir: () => dir } }), undefined);
		}
		assert.equal(resolveStandalonePiExecutable({ ...host, hostSdk: { PI_RUST_VERSION: "1" } }), undefined);
		assert.equal(resolveStandalonePiExecutable({ ...host, hostSdk: { ...hostSdk, getPackageDir() { throw new Error("unavailable"); } } }), undefined);
		assert.equal(resolveStandalonePiExecutable({ ...host, isExecutable: () => false }), undefined);
		assert.equal(resolveStandalonePiExecutable({ ...host, isExecutable() { throw new Error("denied"); } }), undefined);
	});
});
