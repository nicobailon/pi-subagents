import * as fs from "node:fs";
import * as path from "node:path";

export function backgroundProcessOptions(platform: NodeJS.Platform = process.platform): {
	detached: boolean;
	windowsHide: true;
} {
	return {
		detached: platform !== "win32",
		windowsHide: true,
	};
}

/** Each runner argument reaches cmd.exe through one of these variables; the runner removes them at startup. */
export const WINDOWS_RUNNER_ARG_ENV_PREFIX = "PI_SUBAGENTS_RUNNER_ARG_";

/** cmd.exe cannot start in a UNC folder, so it starts in a local one and the runner moves to the folder named here. */
export const WINDOWS_RUNNER_CWD_ENV = "PI_SUBAGENTS_RUNNER_CWD";

/** Run first in a runner process: moves to the UNC folder cmd.exe could not start the runner in. */
export function enterWindowsRunnerCwd(): void {
	const cwd = process.env[WINDOWS_RUNNER_CWD_ENV];
	if (cwd === undefined) return;
	delete process.env[WINDOWS_RUNNER_CWD_ENV];
	process.chdir(cwd);
}

/**
 * On Windows the background runner starts as a grandchild, under `cmd.exe /c`:
 * - Node puts every non-detached child in a job object that kills it when Pi exits, but lets that child's own
 *   children leave the job (libuv `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK`), so the runner outlives Pi.
 * - cmd.exe, spawned with `windowsHide` and no inherited handles, gets a console without a window, and the runner
 *   shares it. A detached runner would have no console at all, and every console program it or an extension started
 *   without `windowsHide` would open a visible window (#1711).
 * cmd.exe waits for the runner, so its exit code is the runner's. It also writes the runner's logs, because an
 * inherited log file handle would cost cmd.exe its hidden console. Each value goes in an environment variable and the
 * command line names only the variables: cmd.exe expands `%VAR%` once and parses no metacharacter inside quotes.
 */
export function windowsRunnerCommand(
	argv: readonly string[],
	logs: { stdoutPath: string; stderrPath: string } | undefined,
	env: NodeJS.ProcessEnv,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
	const values = [...argv, ...(logs ? [logs.stdoutPath, logs.stderrPath] : [])];
	for (const value of values) {
		// An empty variable leaves %VAR% unexpanded, a quote ends cmd.exe's quoting, and a trailing backslash escapes the
		// closing quote for the runner's own argument parser. Windows paths and file URLs contain none of these.
		if (!value || /["\r\n]/.test(value) || value.endsWith("\\")) throw new Error(`Cannot start the background runner through cmd.exe with the argument ${JSON.stringify(value)}.`);
	}
	const reference = (index: number) => `"%${WINDOWS_RUNNER_ARG_ENV_PREFIX}${index}%"`;
	const line = [
		...argv.map((_, index) => reference(index)),
		...(logs ? [`1>>${reference(argv.length)}`, `2>>${reference(argv.length + 1)}`] : []),
	].join(" ");
	return {
		command: process.env.ComSpec || "cmd.exe",
		// /d skips AutoRun commands, /v:off keeps `!` literal, and /s makes /c strip exactly the outer quotes.
		args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
		env: { ...env, ...Object.fromEntries(values.map((value, index) => [`${WINDOWS_RUNNER_ARG_ENV_PREFIX}${index}`, value])) },
	};
}

/**
 * Finds a Windows executable the way Node's spawn does (libuv `search_path`): a path as given, else the working
 * directory and then each PATH entry, adding `.com` or `.exe` to a name without an extension. cmd.exe reports a
 * program it cannot find only as exit code 1, so the runner's command is looked up before cmd.exe starts.
 */
export function findWindowsExecutable(command: string, env: NodeJS.ProcessEnv, cwd: string): string | undefined {
	const names = path.extname(command) ? [command] : [`${command}.com`, `${command}.exe`];
	const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
	const dirs = path.isAbsolute(command) || /[\\/]/.test(command)
		? [cwd]
		: [cwd, ...(pathKey ? env[pathKey] ?? "" : "").split(";").map((dir) => dir.replaceAll("\"", "")).filter(Boolean)];
	for (const dir of dirs) {
		for (const name of names) {
			const candidate = path.resolve(dir, name);
			if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
		}
	}
	return undefined;
}
