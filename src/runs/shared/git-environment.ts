import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const GIT_ROUTING_VARIABLES = new Set([
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_CONFIG",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_PARAMETERS",
	"GIT_DIR",
	"GIT_GRAFT_FILE",
	"GIT_IMPLICIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_NAMESPACE",
	"GIT_NO_REPLACE_OBJECTS",
	"GIT_OBJECT_DIRECTORY",
	"GIT_PREFIX",
	"GIT_REPLACE_REF_BASE",
	"GIT_SHALLOW_FILE",
	"GIT_WORK_TREE",
]);

function isGitRoutingVariable(name: string): boolean {
	// Windows environment names are case-insensitive, and Git for Windows reads them that way.
	const upper = name.toUpperCase();
	return GIT_ROUTING_VARIABLES.has(upper) || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(upper);
}

/** Remove inherited values that can route Git commands away from the child cwd. */
export function omitGitRoutingEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([name]) => !isGitRoutingVariable(name)));
}

function locateCheckout(cwd: string, env: NodeJS.ProcessEnv): { gitDir: string; root: string } | undefined {
	const result = spawnSync("git", ["-C", cwd, "rev-parse", "--absolute-git-dir", "--show-toplevel"], { env, encoding: "utf-8", windowsHide: true });
	const [gitDir, root] = result.status === 0 ? result.stdout.split(/\r?\n/) : [];
	// Windows can spell one folder two ways (8.3 and long names); these are compared.
	return gitDir && root ? { gitDir: fs.realpathSync.native(gitDir), root: fs.realpathSync.native(root) } : undefined;
}

/**
 * Environment for Git calls that inspect `cwd`. Drops the inherited routing values when `cwd` has
 * a checkout of its own, so a child's checkout is read instead of the one they name. Keeps them
 * when Git finds, without them:
 * - nothing: a checkout whose `.git` names an unreachable path is only reachable through them;
 * - the same checkout: a Git hook's GIT_INDEX_FILE names the index being committed;
 * - a repository around the checkout they name, such as one in the home directory.
 */
export function gitEnvForCwd(cwd: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	if (!Object.keys(env).some(isGitRoutingVariable)) return env;
	const filtered = omitGitRoutingEnv(env);
	const own = locateCheckout(cwd, filtered);
	if (!own) return env;
	const inherited = locateCheckout(cwd, env);
	if (!inherited) return filtered;
	const inner = path.relative(own.root, inherited.root);
	const surrounds = inner !== "" && inner !== ".." && !inner.startsWith(`..${path.sep}`) && !path.isAbsolute(inner);
	return (own.gitDir === inherited.gitDir && own.root === inherited.root) || surrounds ? env : filtered;
}
