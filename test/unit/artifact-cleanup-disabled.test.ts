import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { it } from "node:test";
import { cleanupAllArtifactDirs } from "../../src/shared/artifacts.ts";

for (const cleanupDays of [0, -1]) {
	it(`cleanupDays=${cleanupDays} skips filesystem probes, scans and writes`, (t) => {
		const methods = ["existsSync", "readdirSync", "statSync", "lstatSync", "readFileSync", "writeFileSync", "unlinkSync", "rmSync"] as const;
		const calls: string[] = [];
		try {
			for (const method of methods) {
				t.mock.method(fs, method, () => {
					calls.push(method);
					throw new Error(`Disabled cleanup accessed fs.${method}`);
				});
			}
			syncBuiltinESMExports();
			cleanupAllArtifactDirs(cleanupDays);
			assert.deepEqual(calls, []);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});
}
