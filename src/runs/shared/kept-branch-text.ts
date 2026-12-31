import type { DeletedIgnoredFiles, ParallelHandoffReference } from "../../shared/types.ts";

export type KeptBranch = NonNullable<ParallelHandoffReference["keptBranches"]>[number];
export type DeletedIgnoredFilesEntry = NonNullable<ParallelHandoffReference["deletedIgnoredFiles"]>[number];

const KEPT_BRANCH_LINE = /^Kept branch (\S+) at ([0-9a-f]+): its commits are on no other branch\.$/;
// Names come from a child's worktree, so they are JSON-encoded: no name can end the line or the list early.
const DELETED_IGNORED_LINE = /^Cleanup deleted Git-ignored files with worktree ("(?:[^"\\]|\\.)*"): (\[.*\])(?: and (\d+) more)?\.$/;

/** Kept branches from a saved handoff reference, which is read back from disk. */
export function readKeptBranches(value: unknown): KeptBranch[] {
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is KeptBranch => typeof entry?.branch === "string" && typeof entry?.tip === "string");
}

export function formatKeptBranchLines(keptBranches: readonly KeptBranch[]): string[] {
	return keptBranches.map(({ branch, tip }) => `Kept branch ${branch} at ${tip.slice(0, 12)}: its commits are on no other branch.`);
}

/** Deleted ignored files from a saved handoff reference, which is read back from disk. */
export function readDeletedIgnoredFiles(value: unknown): DeletedIgnoredFilesEntry[] {
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is DeletedIgnoredFilesEntry => typeof entry?.worktree === "string"
		&& Array.isArray(entry.paths) && entry.paths.length > 0 && entry.paths.every((item: unknown) => typeof item === "string")
		&& (entry.more === undefined || (Number.isSafeInteger(entry.more) && entry.more > 0)));
}

export function formatIgnoredFileList(files: DeletedIgnoredFiles): string {
	return `${JSON.stringify(files.paths)}${files.more ? ` and ${files.more} more` : ""}`;
}

export function formatDeletedIgnoredFilesLines(entries: readonly DeletedIgnoredFilesEntry[]): string[] {
	return entries.map((entry) => `Cleanup deleted Git-ignored files with worktree ${JSON.stringify(entry.worktree)}: ${formatIgnoredFileList(entry)}.`);
}

/** The kept-branch and deleted-file lines follow the handoff line directly: `parseParallelHandoffLines` reads them back from there. */
export function formatParallelHandoffLines(handoffPath: string, reference: { keptBranches?: unknown; deletedIgnoredFiles?: unknown }): string[] {
	return [`Parallel handoff: ${handoffPath}`, ...formatKeptBranchLines(readKeptBranches(reference.keptBranches)), ...formatDeletedIgnoredFilesLines(readDeletedIgnoredFiles(reference.deletedIgnoredFiles))];
}

/** Reads the lines after the handoff line back into their facts. */
export function parseParallelHandoffLines(lines: string[]): { keptBranches: KeptBranch[]; deletedIgnoredFiles: DeletedIgnoredFilesEntry[] } {
	const keptBranches: KeptBranch[] = [];
	let index = 0;
	for (; index < lines.length; index++) {
		const match = lines[index]!.match(KEPT_BRANCH_LINE);
		if (!match) break;
		keptBranches.push({ branch: match[1]!, tip: match[2]! });
	}
	const deletedIgnoredFiles: DeletedIgnoredFilesEntry[] = [];
	for (; index < lines.length; index++) {
		const match = lines[index]!.match(DELETED_IGNORED_LINE);
		if (!match) break;
		let entry: unknown;
		try { entry = { worktree: JSON.parse(match[1]!), paths: JSON.parse(match[2]!), ...(match[3] ? { more: Number(match[3]) } : {}) }; }
		catch { break; }
		const [valid] = readDeletedIgnoredFiles([entry]);
		if (!valid) break;
		deletedIgnoredFiles.push(valid);
	}
	return { keptBranches, deletedIgnoredFiles };
}
