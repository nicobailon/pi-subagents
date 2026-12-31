import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { captureWatchdogDiffBaseline, createWatchdogDiffTool, startWatchdogDiffBaselineCapture, WATCHDOG_DIFF_MAX_CHARS } from "../../src/watchdog/diff-tool.ts";

let repo = "";

function git(...args: string[]): string {
	return execFileSync("git", args, { cwd: repo, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
}

async function run(tool: ReturnType<typeof createWatchdogDiffTool>, params: Parameters<typeof tool.execute>[1] = {}): Promise<string> {
	const result = await tool.execute("call", params, undefined as never, undefined as never, undefined as never);
	return result.content.map((part) => (part as { text?: string }).text ?? "").join("\n");
}

describe("watchdog diff tool", () => {
	beforeEach(() => {
		repo = fs.mkdtempSync(path.join(os.tmpdir(), "watchdog-diff-"));
		git("init", "-q");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test User");
		fs.mkdirSync(path.join(repo, "src"), { recursive: true });
		fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n", "utf-8");
		fs.writeFileSync(path.join(repo, "README.md"), "readme\n", "utf-8");
		git("add", ".");
		git("commit", "-q", "-m", "base");
	});

	afterEach(() => {
		fs.rmSync(repo, { recursive: true, force: true });
	});

	it("captures the session baseline and reports no changes when clean", async () => {
		const baseline = await startWatchdogDiffBaselineCapture(path.join(repo, "src"));
		assert.ok(baseline);
		assert.equal(fs.realpathSync.native(baseline.root), fs.realpathSync.native(repo), "git expands Windows 8.3 short names; compare native real paths");
		assert.equal(baseline.ref, git("rev-parse", "HEAD").trim());
		assert.match(await run(createWatchdogDiffTool(baseline)), /^No changes since baseline/);
		assert.equal(await startWatchdogDiffBaselineCapture(os.tmpdir()), undefined);
		const empty = fs.mkdtempSync(path.join(os.tmpdir(), "watchdog-diff-empty-"));
		execFileSync("git", ["init", "-q"], { cwd: empty });
		assert.equal(await startWatchdogDiffBaselineCapture(empty), undefined, "a repo without commits has no baseline");
		fs.rmSync(empty, { recursive: true, force: true });
	});

	it("has no baseline when git cannot be spawned at all", async () => {
		// A NUL byte makes execFile throw synchronously, the same path as Windows spawn EPERM.
		assert.equal(await startWatchdogDiffBaselineCapture(`${repo}\0`), undefined);
	});

	it("shows tracked changes since the baseline, including later commits, and lists untracked paths", async () => {
		const baseline = captureWatchdogDiffBaseline(repo)!;
		fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 2;\n", "utf-8");
		git("commit", "-q", "-am", "child commit");
		fs.writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 1;\n", "utf-8");
		const tool = createWatchdogDiffTool(baseline);

		const full = await run(tool);
		assert.match(full, /-export const a = 1;/);
		assert.match(full, /\+export const a = 2;/);
		assert.match(full, /Untracked files \(use read to inspect\):\n src\/b\.ts/);
		assert.doesNotMatch(full, /export const b = 1;/);

		const stat = await run(tool, { stat: true });
		assert.match(stat, /src\/a\.ts \|/);
		assert.match(stat, /Untracked files \(use read to inspect\):\n src\/b\.ts/);

		const narrowed = await run(tool, { path: "README.md" });
		assert.doesNotMatch(narrowed, /a\.ts|b\.ts/);
	});

	it("shows staged and unstaged launch-HEAD changes while honestly excluding earlier commits", async () => {
		fs.writeFileSync(path.join(repo, "README.md"), "committed before reviewer launch\n", "utf-8");
		git("commit", "-q", "-am", "review target already committed");
		const baseline = captureWatchdogDiffBaseline(repo)!;
		const tool = createWatchdogDiffTool(baseline, "reviewer");

		const clean = await run(tool);
		assert.match(clean, /^No working-tree changes against reviewer-launch HEAD/);
		assert.match(clean, /Committed changes are not included\./);
		assert.doesNotMatch(clean, /committed before reviewer launch/);
		assert.ok("range" in tool.parameters.properties);

		fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 2;\n", "utf-8");
		git("add", "src/a.ts");
		fs.writeFileSync(path.join(repo, "README.md"), "unstaged after reviewer launch\n", "utf-8");
		fs.writeFileSync(path.join(repo, "untracked.txt"), "inspect with read\n", "utf-8");
		const changed = await run(tool);
		assert.match(changed, /\+export const a = 2;/, "staged changes are included");
		assert.match(changed, /\+unstaged after reviewer launch/, "unstaged changes are included");
		assert.match(changed, /Untracked files \(use read to inspect\):\n untracked\.txt/);
		assert.equal(git("rev-parse", "HEAD").trim(), baseline.ref, "inspection does not move HEAD");
		assert.equal(git("status", "--short"), " M README.md\nM  src/a.ts\n?? untracked.txt\n", "inspection preserves staged, unstaged, and untracked state");
	});

	it("fails closed when HEAD advances after reviewer launch", async () => {
		const baseline = captureWatchdogDiffBaseline(repo)!;
		const tool = createWatchdogDiffTool(baseline, "reviewer");
		fs.writeFileSync(path.join(repo, "README.md"), "committed after reviewer launch\n", "utf-8");
		git("commit", "-q", "-am", "advance HEAD");

		const result = await run(tool);
		assert.match(result, /^Reviewer-launch HEAD changed or is unavailable\./);
		assert.doesNotMatch(result, /committed after reviewer launch/);
	});

	it("compares tips or the merge base without mixing in working-tree changes", async () => {
		fs.writeFileSync(path.join(repo, "README.md"), "side change\n");
		git("commit", "-qam", "side");
		git("branch", "side");
		git("checkout", "-q", "--detach", "HEAD~1");
		fs.writeFileSync(path.join(repo, "src/a.ts"), "target \t\n");
		git("commit", "-qam", "target");
		const baseline = captureWatchdogDiffBaseline(repo)!;
		const tool = createWatchdogDiffTool(baseline, "reviewer");
		fs.writeFileSync(path.join(repo, "README.md"), "staged\n");
		git("add", "README.md");
		fs.writeFileSync(path.join(repo, "src/a.ts"), "unstaged\n");
		fs.writeFileSync(path.join(repo, "other.txt"), "untracked\n");
		const diff = await run(tool, { range: "side...HEAD" });
		assert.equal(diff.split("\n").slice(1).join("\n"), git("diff", "side...HEAD"));
		const stat = await run(tool, { range: "side..HEAD", path: "src", stat: true });
		assert.match(stat, /src\/a\.ts \|/);
		assert.doesNotMatch(stat, /README|other.txt|diff --git/);
		const range = "HEAD~1..HEAD";
		const before = await run(tool, { range });
		git("commit", "-qm", "later");
		assert.equal(await run(tool, { range }), before);
	});

	it("pins every HEAD spelling to reviewer-launch HEAD and refuses spellings Git resolves from the live HEAD or a reflog", async () => {
		const base = git("rev-parse", "HEAD").trim();
		fs.writeFileSync(path.join(repo, "README.md"), "reviewed\n");
		git("commit", "-qam", "reviewed");
		git("branch", "side");
		const baseline = captureWatchdogDiffBaseline(repo)!;
		const tool = createWatchdogDiffTool(baseline, "reviewer");
		fs.writeFileSync(path.join(repo, "README.md"), "another session\n");
		git("commit", "-qam", "another session");

		for (const head of ["HEAD", "@", "HEAD~0", "HEAD^0", "@~0", "HEAD^{}"]) {
			assert.equal((await run(tool, { range: `${base}..${head}` })).split("\n")[0], `Committed range: ${base}..${baseline.ref}`, head);
		}
		for (const head of ["HEAD@{0}", "@{0}", "@{-1}", "@{u}", "side@{0}", "head", "Head~0", "main-worktree/HEAD", "worktrees/x/head"]) {
			await assert.rejects(run(tool, { range: `${base}..${head}` }), /is resolved from the live HEAD or a reflog/, head);
		}

		// A branch or tag really called "head" is reached by its full ref name, as the refusal says.
		git("branch", "head", base);
		git("tag", "head", baseline.ref);
		await assert.rejects(run(tool, { range: `${base}..head` }), /for a branch or tag, write its full name, refs\/heads\/<name> or refs\/tags\/<name>/);
		assert.equal((await run(tool, { range: `${baseline.ref}..refs/heads/head` })).split("\n")[0], `Committed range: ${baseline.ref}..${base}`);
		assert.equal((await run(tool, { range: `${base}..refs/tags/head` })).split("\n")[0], `Committed range: ${base}..${baseline.ref}`);
	});

	it("rejects invalid or unresolved ranges and keeps the session watchdog baseline-only", async () => {
		const baseline = captureWatchdogDiffBaseline(repo)!;
		const tool = createWatchdogDiffTool(baseline, "reviewer");
		await assert.rejects(run(tool, { range: "HEAD..HEAD..HEAD" }), /range/);
		await assert.rejects(run(tool, { range: "--stat..HEAD" }), /endpoint/);
		await assert.rejects(run(tool, { range: "missing..HEAD" }), /Cannot resolve commit/);
		const watchdog = createWatchdogDiffTool(baseline);
		assert.ok(!("range" in watchdog.parameters.properties));
		await assert.rejects(run(watchdog, { range: "HEAD..HEAD" }), /Only reviewers/);
	});

	it("rejects traversal and option-like paths and bounds large diffs", async () => {
		fs.writeFileSync(path.join(repo, "huge.txt"), "0123456789abcde\n".repeat(1_100_000), "utf-8");
		git("add", "huge.txt");
		git("commit", "-q", "-m", "huge file");
		const reviewer = createWatchdogDiffTool(captureWatchdogDiffBaseline(repo)!, "reviewer");
		await assert.rejects(run(reviewer, { range: "HEAD~1..HEAD" }), /over 16 MiB; call again with stat:true or a narrower path/);
		assert.match(await run(reviewer, { range: "HEAD~1..HEAD", stat: true }), /huge\.txt/);

		const baseline = captureWatchdogDiffBaseline(repo)!;
		const tool = createWatchdogDiffTool(baseline);
		await assert.rejects(() => run(tool, { path: "../etc" }), /must not contain '\.\.'/);
		await assert.rejects(() => run(tool, { path: "-R" }), /must not start with '-'/);
		await assert.rejects(() => run(tool, { path: "/etc/hosts" }), /relative/);

		fs.writeFileSync(path.join(repo, "src", "a.ts"), `${"export const line = 1;\n".repeat(3_000)}`, "utf-8");
		const bounded = await run(tool);
		assert.ok(bounded.length <= WATCHDOG_DIFF_MAX_CHARS, `bounded output was ${bounded.length}`);
		assert.match(bounded, /characters omitted; call again with a narrower path/);

		for (let index = 0; index < 52; index++) fs.writeFileSync(path.join(repo, `untracked-${String(index).padStart(2, "0")}.txt`), "x", "utf-8");
		const inventory = await run(tool, { stat: true });
		assert.match(inventory, /\.\.\. 2 more untracked files/);
		assert.equal((inventory.match(/^ untracked-/gm) ?? []).length, 50);
	});
});
