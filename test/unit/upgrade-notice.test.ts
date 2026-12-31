import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { showUpgradeNotice } from "../../src/extension/upgrade-notice.ts";
import { withHerdrPaneAllocationLock } from "../../src/runs/shared/placement-host.ts";

const CHANGELOG = "## [Unreleased]\n\n### Highlights\n\n- Unreleased.\n\n## [0.3.0]\n\n### Highlights\n\n- Newest [highlight](https://example.com).\n\n### Fixed\n\n- Not a highlight.\n\n## [0.2.0]\n\n### Highlights\n\n- Middle highlight.\n\n## [0.1.0]\n\n### Highlights\n\n- Already seen.\n";

it("announces each upgrade's highlights once, only in a UI session", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-upgrade-notice-"));
	const changelog = path.join(dir, "CHANGELOG.md");
	fs.writeFileSync(changelog, CHANGELOG);
	const notices: string[] = [];
	const start = (version: string, hasUI = true) => showUpgradeNotice({ hasUI, ui: { notify: (message: string) => notices.push(message) } }, dir, changelog, version);
	try {
		await start("0.1.0", false);
		assert.equal(fs.existsSync(path.join(dir, "last-seen-version.json")), false);
		await start("0.1.0");
		await start("0.1.0");
		assert.deepEqual(notices, []);
		await start("0.3.0");
		await start("0.3.0");
		assert.deepEqual(notices, ["pi-subagents updated from 0.1.0 to 0.3.0\n- Newest highlight.\n- Middle highlight.\nChangelog: https://github.com/nicobailon/pi-subagents/blob/main/CHANGELOG.md"]);
		fs.writeFileSync(path.join(dir, "last-seen-version.json"), "{");
		await start("0.3.0");
		assert.deepEqual([notices.length, JSON.parse(fs.readFileSync(path.join(dir, "last-seen-version.json"), "utf-8"))], [1, { version: "0.3.0" }]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

it("skips stale contexts at session start and at notification time without hiding other errors", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-upgrade-notice-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const changelog = path.join(dir, "CHANGELOG.md");
	fs.writeFileSync(changelog, CHANGELOG);
	const stale = new Error("This extension ctx is stale after session replacement or reload.");
	const ui = { notify: () => assert.fail("unexpected notice") };
	await showUpgradeNotice({ get hasUI(): boolean { throw stale; }, ui }, dir, changelog, "0.1.0");
	assert.equal(fs.existsSync(path.join(dir, "last-seen-version.json")), false);

	await showUpgradeNotice({ hasUI: true, ui }, dir, changelog, "0.1.0");
	await showUpgradeNotice({ hasUI: true, get ui(): never { throw stale; } }, dir, changelog, "0.2.0");
	const failure = new Error("notification failed");
	await assert.rejects(showUpgradeNotice({
		hasUI: true, ui: { notify: () => { throw failure; } },
	}, dir, changelog, "0.3.0"), failure);
});

it("creates the state directory private on a fresh install, so a later Herdr placement lock can use it", { skip: process.platform === "win32" }, async (t) => {
	const previous = process.env.PI_CODING_AGENT_DIR, agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-upgrade-notice-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; fs.rmSync(agentDir, { recursive: true, force: true }); });
	await showUpgradeNotice({ hasUI: true, ui: { notify: () => assert.fail("a fresh install shows no notice") } });
	assert.equal(fs.statSync(path.join(agentDir, "pi-subagents")).mode & 0o777, 0o700);
	assert.equal(await withHerdrPaneAllocationLock("fresh-install", async () => "locked"), "locked");
});

it("starts quietly when the seen version cannot be recorded", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-upgrade-notice-"));
	const changelog = path.join(dir, "CHANGELOG.md");
	fs.writeFileSync(changelog, CHANGELOG);
	fs.writeFileSync(path.join(dir, "not-a-directory"), "");
	const notices: string[] = [];
	try {
		await showUpgradeNotice({ hasUI: true, ui: { notify: (message: string) => notices.push(message) } }, path.join(dir, "not-a-directory", "pi-subagents"), changelog, "0.3.0");
		assert.deepEqual(notices, []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
