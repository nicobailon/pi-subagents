import { execFile, spawnSync } from "node:child_process";
import * as path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type, type Static } from "typebox";

export const WATCHDOG_DIFF_TOOL_NAME = "watchdog_diff";
export const WATCHDOG_DIFF_MAX_CHARS = 24_000;
export const WATCHDOG_DIFF_UNAVAILABLE_BASELINE = "watchdog_diff unavailable: this cwd has no valid Git HEAD baseline. No diff can be shown; inspect files with independent read-only tools instead.";
const MAX_UNTRACKED_FILES = 50;

export interface WatchdogDiffBaseline {
	root: string;
	ref: string;
}

const WatchdogDiffParams = Type.Object({
	path: Type.Optional(Type.String({ description: "Restrict the diff to one file or directory, relative to the repo root." })),
	stat: Type.Optional(Type.Boolean({ description: "Return per-file change counts instead of the full diff." })),
}, { additionalProperties: false });

const ReviewerDiffParams = Type.Object({
	...WatchdogDiffParams.properties,
	range: Type.Optional(Type.String({ description: "Committed changes only: A..B compares tips; A...B compares their merge base to B. HEAD is pinned at reviewer launch." })),
}, { additionalProperties: false });

type ReviewerDiffParams = Static<typeof ReviewerDiffParams>;

function runGit(root: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	const result = spawnSync("git", ["-C", root, ...args], {
		env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
		encoding: "utf-8", maxBuffer: 16 * 1024 * 1024, windowsHide: true,
	});
	const tooLarge = (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS";
	return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: tooLarge ? "the output is over 16 MiB; call again with stat:true or a narrower path" : (result.stderr ?? "").trim() };
}

const BASELINE_ARGS = ["rev-parse", "--show-toplevel", "HEAD"];

function parseBaseline(stdout: string): WatchdogDiffBaseline | undefined {
	// HEAD is the last line; the repository path itself may contain newlines.
	const lines = stdout.trim().split(/\r?\n/);
	const ref = lines.pop();
	const root = lines.join("\n");
	return root && ref ? { root, ref } : undefined;
}

/** HEAD at reviewer launch, for tools that must be registered synchronously. */
export function captureWatchdogDiffBaseline(cwd: string): WatchdogDiffBaseline | undefined {
	const result = runGit(cwd, BASELINE_ARGS);
	return result.ok ? parseBaseline(result.stdout) : undefined;
}

/** HEAD at session start, so later child commits still show in the diff. Does not block the event loop. */
export function startWatchdogDiffBaselineCapture(cwd: string): Promise<WatchdogDiffBaseline | undefined> {
	return new Promise((resolve) => {
		// Node throws spawn errors such as EPERM synchronously instead of passing them to the callback.
		try {
			execFile("git", ["-C", cwd, ...BASELINE_ARGS], { encoding: "utf-8", windowsHide: true }, (error, stdout) => {
				resolve(error ? undefined : parseBaseline(stdout));
			});
		} catch {
			resolve(undefined);
		}
	});
}

function validatePath(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith("-")) throw new Error("watchdog_diff path must not start with '-'.");
	if (path.isAbsolute(trimmed)) throw new Error("watchdog_diff path must be relative to the repo root.");
	if (trimmed.split(/[\\/]/).includes("..")) throw new Error("watchdog_diff path must not contain '..'.");
	return trimmed;
}

function resolveRange(baseline: WatchdogDiffBaseline, range: string): string {
	const parts = range.split(/(\.{2,})/);
	if (parts.length !== 3 || (parts[1] !== ".." && parts[1] !== "...")) throw new Error("watchdog_diff range must be A..B or A...B.");
	function resolveCommit(ref: string): string {
		if (!ref || ref.startsWith("-") || /[:\s\0]/.test(ref)) throw new Error("Invalid watchdog_diff range endpoint.");
		const name = ref.split(/[~^]/, 1)[0]!;
		// Git also reaches the live HEAD through @{...} reflog/upstream syntax, other letter cases, and worktree-qualified HEADs.
		if (ref.includes("@{") || (name !== "HEAD" && /^(?:(?:main-worktree|worktrees\/[^/]+)\/)?head$/i.test(name))) {
			throw new Error(`watchdog_diff range endpoint '${ref}' is resolved from the live HEAD or a reflog. Use HEAD (pinned at reviewer launch) or a commit SHA; for a branch or tag, write its full name, refs/heads/<name> or refs/tags/<name>.`);
		}
		const pinned = name === "HEAD" || name === "@" ? `${baseline.ref}${ref.slice(name.length)}` : ref;
		const result = runGit(baseline.root, ["rev-parse", "--verify", "--end-of-options", `${pinned}^{commit}`]);
		if (!result.ok) throw new Error(`Cannot resolve commit: ${ref}`);
		return result.stdout.trim();
	}
	return `${resolveCommit(parts[0]!)}${parts[1]}${resolveCommit(parts[2]!)}`;
}

function bound(text: string): string {
	if (text.length <= WATCHDOG_DIFF_MAX_CHARS) return text;
	const marker = `\n\n[... ${text.length - WATCHDOG_DIFF_MAX_CHARS} characters omitted; call again with a narrower path ...]`;
	return `${text.slice(0, WATCHDOG_DIFF_MAX_CHARS - marker.length)}${marker}`;
}

/** In a shared cwd, changes already pending when the session started also appear. */
export function createWatchdogDiffTool(
	baseline: WatchdogDiffBaseline | undefined,
	mode: "watchdog" | "reviewer" = "watchdog",
): AgentTool<typeof WatchdogDiffParams | typeof ReviewerDiffParams, { chars: number }> {
	const reviewer = mode === "reviewer";
	return {
		name: WATCHDOG_DIFF_TOOL_NAME,
		label: "Watchdog diff",
		description: !baseline
			? "Report that a Git HEAD diff baseline is unavailable in this cwd. No diff is generated."
			: reviewer
			? "Show the current staged and unstaged working-tree delta against reviewer-launch HEAD, plus untracked file paths, including edits by other sessions in this checkout. Pass range for committed changes instead. Optional path narrows it; stat:true returns per-file counts only."
			: "Show the repository diff since the review baseline, plus untracked file paths, including edits by other sessions in this checkout. Optional path narrows it; stat:true returns per-file counts only.",
		parameters: reviewer ? ReviewerDiffParams : WatchdogDiffParams,
		executionMode: "sequential",
		async execute(_toolCallId, params: ReviewerDiffParams) {
			if (!baseline) {
				return { content: [{ type: "text", text: WATCHDOG_DIFF_UNAVAILABLE_BASELINE }], details: { chars: WATCHDOG_DIFF_UNAVAILABLE_BASELINE.length } };
			}
			const pathFilter = validatePath(params.path);
			if (params.range !== undefined && !reviewer) throw new Error("Only reviewers can specify a diff range.");
			const range = params.range === undefined ? undefined : resolveRange(baseline, params.range);
			const diff = runGit(baseline.root, [
				"diff", "--no-color", "--no-ext-diff",
				...(params.stat ? ["--stat"] : []),
				range ?? baseline.ref, "--", ...(pathFilter ? [pathFilter] : []),
			]);
			if (!diff.ok) throw new Error(`git diff failed: ${diff.stderr || "unknown error"}`);
			if (range) {
				const text = bound(`Committed range: ${range}\n${diff.stdout || "No changes in this range."}`);
				return { content: [{ type: "text", text }], details: { chars: text.length } };
			}
			const untrackedResult = runGit(baseline.root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...(pathFilter ? [pathFilter] : [])]);
			if (reviewer) {
				const currentHead = runGit(baseline.root, ["rev-parse", "HEAD"]);
				if (!currentHead.ok || currentHead.stdout.trim() !== baseline.ref) {
					const text = "Reviewer-launch HEAD changed or is unavailable. Relaunch the reviewer for working-tree changes or specify a committed range.";
					return { content: [{ type: "text", text }], details: { chars: text.length } };
				}
			}
			const untracked = untrackedResult.ok ? untrackedResult.stdout.split("\0").filter(Boolean) : [];
			const sections = [diff.stdout.replace(/\n$/, "")];
			if (untracked.length) {
				const shown = untracked.slice(0, MAX_UNTRACKED_FILES);
				sections.push(["Untracked files (use read to inspect):", ...shown.map((file) => ` ${file}`)].join("\n"));
				if (untracked.length > shown.length) sections.push(`... ${untracked.length - shown.length} more untracked files`);
			}
			const text = bound(sections.filter(Boolean).join("\n\n")) || (reviewer
				? `No working-tree changes against reviewer-launch HEAD ${baseline.ref.slice(0, 12)}. Committed changes are not included.`
				: `No changes since baseline ${baseline.ref.slice(0, 12)}.`);
			return { content: [{ type: "text", text }], details: { chars: text.length } };
		},
	};
}
