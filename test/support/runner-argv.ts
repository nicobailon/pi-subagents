import { WINDOWS_RUNNER_ARG_ENV_PREFIX } from "../../src/runs/shared/background-process-options.ts";

/** The runner argv of a captured spawn: on Windows cmd.exe gets it, then two log files, in variables (windowsRunnerCommand). */
export function runnerArgv(command: string, args: string[], env: Record<string, string | undefined>): string[] {
	if (process.platform !== "win32") return [command, ...args];
	const values: string[] = [];
	for (let index = 0; env[`${WINDOWS_RUNNER_ARG_ENV_PREFIX}${index}`] !== undefined; index++) values.push(env[`${WINDOWS_RUNNER_ARG_ENV_PREFIX}${index}`]!);
	return values.slice(0, -2);
}
