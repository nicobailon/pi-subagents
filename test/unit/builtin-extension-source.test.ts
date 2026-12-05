import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { builtinExtensionName, isBuiltinExtensionSource, resolveHostBuiltinExtensionEntries } from "../../src/runs/shared/child-session.ts";
import { PI_CODING_AGENT_PACKAGE_ROOT_ENV } from "../../src/shared/utils.ts";

/** A fake installed pi package root whose built-in extensions index exports the given entries. */
function fakePiPackageRoot(entries: string): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fake-host-"));
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.0", exports: { ".": "./index.js" } }));
	fs.writeFileSync(path.join(root, "index.js"), "export {};\n");
	fs.mkdirSync(path.join(root, "extensions"));
	fs.writeFileSync(path.join(root, "extensions", "index.js"), `export const builtInExtensions = ${entries};\n`);
	return root;
}

function withFakeHostRoot(entries: string, body: (root: string) => Promise<void> | void): Promise<void> {
	const previous = process.env[PI_CODING_AGENT_PACKAGE_ROOT_ENV];
	const root = fakePiPackageRoot(entries);
	return (async () => {
		process.env[PI_CODING_AGENT_PACKAGE_ROOT_ENV] = root;
		try {
			await body(root);
		} finally {
			if (previous === undefined) delete process.env[PI_CODING_AGENT_PACKAGE_ROOT_ENV];
			else process.env[PI_CODING_AGENT_PACKAGE_ROOT_ENV] = previous;
			fs.rmSync(root, { recursive: true, force: true });
		}
	})();
}

describe("builtin extension sources", () => {
	it("recognizes only builtin:<name> sources", () => {
		assert.equal(isBuiltinExtensionSource("builtin:llama.cpp"), true);
		assert.equal(isBuiltinExtensionSource("builtin:mcp"), true);
		assert.equal(isBuiltinExtensionSource("builtin:llama.cpp/../x"), false);
		assert.equal(isBuiltinExtensionSource("builtin:llama.cpp extra"), false);
		assert.equal(isBuiltinExtensionSource("builtin:9llama.cpp"), false);
		assert.equal(isBuiltinExtensionSource("llama.cpp"), false);
		assert.equal(isBuiltinExtensionSource("/path/to/extension.ts"), false);
	});

	it("extracts the built-in name", () => {
		assert.equal(builtinExtensionName("builtin:llama.cpp"), "llama.cpp");
		assert.equal(builtinExtensionName("llama.cpp"), undefined);
	});

	it("resolves the host package's built-in factories by name", () => withFakeHostRoot(
		"[{ name: 'llama.cpp', builtin: true, factory: () => {} }, { name: 'mcp', builtin: true, replaceable: true, factory: () => {} }, { name: 'inline-only', factory: () => {} }]",
		async () => {
			const entries = await resolveHostBuiltinExtensionEntries(["llama.cpp", "mcp"]);
			assert.deepEqual(entries.map((entry) => entry.name), ["llama.cpp", "mcp"]);
			for (const entry of entries) assert.equal(entry.builtin, true);
			assert.equal(typeof entries[0].factory, "function");
			assert.equal(entries[1].replaceable, true);
		},
	));

	it("resolves a source a second time from the per-entry cache", () => withFakeHostRoot(
		"[{ name: 'llama.cpp', builtin: true, factory: () => {} }]",
		async () => {
			const first = await resolveHostBuiltinExtensionEntries(["llama.cpp"]);
			const second = await resolveHostBuiltinExtensionEntries(["llama.cpp"]);
			assert.equal(second[0].factory, first[0].factory);
		},
	));

	it("rejects a name the host package does not provide, naming the built-ins it has", () => withFakeHostRoot(
		"[{ name: 'llama.cpp', builtin: true, factory: () => {} }]",
		async () => {
			await assert.rejects(
				resolveHostBuiltinExtensionEntries(["missing"]),
				/host package at .* does not provide built-in extension builtin:missing; known built-ins: llama\.cpp/,
			);
		},
	));

	it("rejects an index that lacks the builtInExtensions array", () => withFakeHostRoot(
		"[{ name: 'llama.cpp', builtin: true, factory: () => {} }]",
		async (root) => {
			fs.writeFileSync(path.join(root, "extensions", "index.js"), "export const builtInExtensions = {};\n");
			await assert.rejects(
				resolveHostBuiltinExtensionEntries(["llama.cpp"]),
				/does not export a builtInExtensions array/,
			);
		},
	));

	it("deduplicates requested names and returns no entries for an empty request", async () => {
		assert.deepEqual(await resolveHostBuiltinExtensionEntries([]), []);
	});
});
