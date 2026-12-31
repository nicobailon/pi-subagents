import { spawnSync } from "node:child_process";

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

/**
 * Environment for Git calls that inspect `cwd`. Drops the inherited routing values when Git
 * finds a repository from `cwd` without them, so a child's checkout is read instead of the one
 * they name. Keeps them otherwise: a checkout whose `.git` names an unreachable path is only
 * reachable through them.
 */
export function gitEnvForCwd(cwd: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	if (!Object.keys(env).some(isGitRoutingVariable)) return env;
	const filtered = omitGitRoutingEnv(env);
	const probe = spawnSync("git", ["-C", cwd, "rev-parse", "--git-dir"], { env: filtered, stdio: "ignore", windowsHide: true });
	return probe.status === 0 ? filtered : env;
}
