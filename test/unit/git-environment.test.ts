import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { captureStagedIndexBaseline, evaluateAcceptance, resolveEffectiveAcceptance } from "../../src/runs/shared/acceptance.ts";
import { omitGitRoutingEnv } from "../../src/runs/shared/git-environment.ts";
import { collectTrackedMutationEvidence, snapshotTrackedMutations } from "../../src/runs/shared/mutation-evidence.ts";
import { computeWatchdogRepoChangeSignature } from "../../src/watchdog/change-signature.ts";
import { captureWatchdogDiffBaseline, createWatchdogDiffTool, startWatchdogDiffBaselineCapture } from "../../src/watchdog/diff-tool.ts";
import { executeWorkflowHostCommand } from "../../src/workflows/host-command.ts";

const GIT_ROUTING_ENV = {
	GIT_ALTERNATE_OBJECT_DIRECTORIES: "/repo/objects",
	GIT_COMMON_DIR: "/repo/common",
	GIT_CONFIG: "/repo/config",
	GIT_CONFIG_COUNT: "1",
	GIT_CONFIG_KEY_0: "core.worktree",
	GIT_CONFIG_PARAMETERS: "'core.worktree=/repo'",
	GIT_CONFIG_VALUE_0: "/repo",
	GIT_DIR: "/repo/.git",
	GIT_GRAFT_FILE: "/repo/grafts",
	GIT_IMPLICIT_WORK_TREE: "1",
	GIT_INDEX_FILE: "/repo/index",
	GIT_NAMESPACE: "tenant",
	GIT_NO_REPLACE_OBJECTS: "1",
	GIT_OBJECT_DIRECTORY: "/repo/object-dir",
	GIT_PREFIX: "src/",
	GIT_REPLACE_REF_BASE: "refs/replace/",
	GIT_SHALLOW_FILE: "/repo/shallow",
	GIT_WORK_TREE: "/repo",
};

describe("omitGitRoutingEnv", () => {
	it("removes inherited repository routing and keeps unrelated values", () => {
		assert.deepEqual(omitGitRoutingEnv({ ...GIT_ROUTING_ENV, KEEP_ME: "yes" }), { KEEP_ME: "yes" });
	});

	it("removes every indexed Git config entry", () => {
		assert.deepEqual(omitGitRoutingEnv({ GIT_CONFIG_KEY_17: "user.name", GIT_CONFIG_VALUE_17: "Test", KEEP_ME: "yes" }), { KEEP_ME: "yes" });
	});

	it("matches names case-insensitively, as Windows and Git for Windows do", () => {
		assert.deepEqual(omitGitRoutingEnv({ git_dir: "/repo/.git", Git_Work_Tree: "/repo", git_config_key_0: "core.bare", KEEP_ME: "yes" }), { KEEP_ME: "yes" });
	});
});

describe("Git evidence when Pi inherits GIT_DIR for its own checkout", () => {
	let root = "";
	let parent = "";
	let child = "";
	let previous: NodeJS.ProcessEnv = process.env;
	const cleanGit = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], {
		cwd,
		encoding: "utf-8",
		env: omitGitRoutingEnv(previous),
		stdio: ["ignore", "pipe", "ignore"],
	}).trim();
	const samePath = (actual: string | undefined, expected: string): void => {
		assert.ok(actual);
		assert.equal(fs.realpathSync.native(actual), fs.realpathSync.native(expected));
	};
	const noStagedFilesCheck = async (cwd: string): Promise<string | undefined> => {
		const acceptance = resolveEffectiveAcceptance({ agentName: "worker", task: "edit", explicit: { level: "checked", evidence: ["no-staged-files"] } });
		const output = ["done", "```acceptance-report", JSON.stringify({ criteriaSatisfied: [], noStagedFiles: true }), "```"].join("\n");
		const ledger = await evaluateAcceptance({ acceptance, output, cwd });
		return ledger.runtimeChecks.find((check) => check.id === "no-staged-files")?.status;
	};

	beforeEach(() => {
		previous = process.env;
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-git-evidence-")));
		parent = path.join(root, "parent");
		child = path.join(root, "child");
		const gitDir = path.join(root, "parent.git");
		cleanGit(root, "init", "-q", `--separate-git-dir=${gitDir}`, parent);
		fs.writeFileSync(path.join(parent, "a.txt"), "base\n");
		cleanGit(parent, "add", "a.txt");
		cleanGit(parent, "commit", "-q", "-m", "base");
		cleanGit(parent, "worktree", "add", "-q", "-b", "child", child);
		// As in a container: the parent's `.git` names a path Pi cannot see, so only GIT_DIR reaches it.
		// Removed first, because Git for Windows hides the file and Node cannot overwrite a hidden one.
		fs.rmSync(path.join(parent, ".git"));
		fs.writeFileSync(path.join(parent, ".git"), `gitdir: ${path.join(root, "missing")}\n`);
		process.env = { ...previous, GIT_DIR: gitDir, GIT_WORK_TREE: parent };
		fs.writeFileSync(path.join(parent, "b.txt"), "parent staged\n");
		execFileSync("git", ["add", "b.txt"], { cwd: parent, stdio: "ignore" });
		fs.writeFileSync(path.join(child, "a.txt"), "child edit\n");
	});

	afterEach(() => {
		process.env = previous;
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("reads the child's own checkout when its cwd is a different checkout", async () => {
		assert.equal(captureStagedIndexBaseline(child), cleanGit(child, "rev-parse", "HEAD^{tree}"));
		assert.equal(await noStagedFilesCheck(child), "passed");

		const snapshot = snapshotTrackedMutations(child);
		assert.deepEqual(snapshot.dirtyFiles, ["a.txt"]);
		fs.writeFileSync(path.join(child, "a.txt"), "child edit again\n");
		assert.deepEqual((await collectTrackedMutationEvidence(snapshot)).changedFiles, ["a.txt"]);

		const baseline = await startWatchdogDiffBaselineCapture(child);
		samePath(baseline?.root, child);
		samePath(captureWatchdogDiffBaseline(child)?.root, child);
		const diff = await createWatchdogDiffTool(baseline).execute("call", { stat: true }, undefined as never, undefined as never, undefined as never);
		assert.match(diff.content.map((part) => (part as { text?: string }).text ?? "").join("\n"), /a\.txt/);

		const signature = computeWatchdogRepoChangeSignature(child);
		samePath(signature?.root, child);
		assert.deepEqual(signature?.changedPaths, ["a.txt"]);
	});

	it("reruns host verification after the child changes a tracked file in its own checkout", async () => {
		const acceptance = resolveEffectiveAcceptance({
			agentName: "worker",
			task: "run gate",
			explicit: { level: "verified", verify: [{ id: "gate", command: `${process.execPath} -e "0"` }] },
			agentContract: { version: 1 },
		});
		const evaluate = () => evaluateAcceptance({ acceptance, output: "done", cwd: child, reportOptional: true, artifactsDir: path.join(root, "artifacts"), runId: "gitenv" });
		assert.equal((await evaluate()).verifyRuns[0]?.memoized, false);
		assert.equal((await evaluate()).verifyRuns[0]?.memoized, true);
		fs.writeFileSync(path.join(child, "a.txt"), "child edit again\n");
		assert.equal((await evaluate()).verifyRuns[0]?.memoized, false);
	});

	it("runs a host verification command against the child's checkout, unless the command sets Git's variables itself", async () => {
		const run = async (env?: Record<string, string>) => {
			const acceptance = resolveEffectiveAcceptance({
				agentName: "worker",
				task: "run gate",
				explicit: { level: "verified", verify: [{ id: "gate", command: "git rev-parse --show-toplevel", ...(env ? { env } : {}) }] },
				agentContract: { version: 1 },
			});
			return (await evaluateAcceptance({ acceptance, output: "done", cwd: child, reportOptional: true })).verifyRuns[0]?.stdout?.trim();
		};
		samePath(await run(), child);
		samePath(await run({ GIT_DIR: process.env.GIT_DIR!, GIT_WORK_TREE: parent }), parent);
	});

	it("runs a workflow's host command against the checkout in its cwd", async () => {
		const result = await executeWorkflowHostCommand({
			key: "root",
			params: { kind: "command", command: "git rev-parse --show-toplevel", timeoutMs: 10_000 },
			cwd: child,
			defaultOutputPath: path.join(root, "host.log"),
			signal: new AbortController().signal,
		});
		samePath(result.stdout.trim(), child);
	});

	it("keeps reading the inherited checkout when only GIT_DIR reaches it", async () => {
		assert.equal(captureStagedIndexBaseline(parent), execFileSync("git", ["write-tree"], { cwd: parent, encoding: "utf-8" }).trim());
		assert.equal(await noStagedFilesCheck(parent), "failed");
		assert.deepEqual(snapshotTrackedMutations(parent).dirtyFiles, ["b.txt"]);
		samePath((await startWatchdogDiffBaselineCapture(parent))?.root, parent);
		samePath(captureWatchdogDiffBaseline(parent)?.root, parent);
		const signature = computeWatchdogRepoChangeSignature(parent);
		samePath(signature?.root, parent);
		assert.deepEqual(signature?.changedPaths, ["b.txt"]);
	});

	it("does not read a repository around the inherited checkout, such as one in the home directory", async () => {
		fs.rmSync(path.join(parent, ".git"));
		cleanGit(root, "init", "-q");
		assert.equal(await noStagedFilesCheck(parent), "failed");
		assert.deepEqual(snapshotTrackedMutations(parent).dirtyFiles, ["b.txt"]);
		samePath(captureWatchdogDiffBaseline(parent)?.root, parent);
		samePath(captureWatchdogDiffBaseline(child)?.root, child);
	});

	it("reads the child's checkout when only GIT_WORK_TREE is inherited, which maps its repository onto Pi's folder", () => {
		process.env = { ...omitGitRoutingEnv(previous), GIT_WORK_TREE: parent };
		samePath(captureWatchdogDiffBaseline(child)?.root, child);
		assert.deepEqual(snapshotTrackedMutations(child).dirtyFiles, ["a.txt"]);
	});

	it("keeps the index a Git hook passes for the same checkout", () => {
		const index = path.join(root, "commit-index");
		fs.copyFileSync(cleanGit(child, "rev-parse", "--path-format=absolute", "--git-path", "index"), index);
		process.env = { ...omitGitRoutingEnv(previous), GIT_INDEX_FILE: index };
		execFileSync("git", ["add", "a.txt"], { cwd: child, stdio: "ignore" });
		const committing = execFileSync("git", ["write-tree"], { cwd: child, encoding: "utf-8" }).trim();
		assert.notEqual(committing, cleanGit(child, "write-tree"));
		assert.equal(captureStagedIndexBaseline(child), committing);
	});
});
