import assert from "node:assert/strict";
import { spawn, type SpawnOptions } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { backgroundProcessOptions, windowsRunnerCommand } from "../../src/runs/shared/background-process-options.ts";

test("Windows background runners stay hidden without requesting a new console", () => {
	assert.deepEqual(backgroundProcessOptions("win32"), {
		detached: false,
		windowsHide: true,
	});
});

test("background runners remain detached on Unix", () => {
	assert.deepEqual(backgroundProcessOptions("linux"), {
		detached: true,
		windowsHide: true,
	});
});

test("the Windows runner command refuses a value cmd.exe cannot pass on intact", () => {
	for (const value of ["", "C:\\with \"quote\"\\node.exe", "C:\\dir\\", "line\nbreak"]) {
		assert.throws(() => windowsRunnerCommand(["node.exe", value], undefined, {}), /Cannot start the background runner through cmd\.exe/);
	}
	assert.throws(() => windowsRunnerCommand(["node.exe"], { stdoutPath: "C:\\logs\\", stderrPath: "C:\\logs\\err.log" }, {}), /Cannot start/);
});

const windowsOnly = { skip: process.platform !== "win32" ? "Windows process model" : undefined, timeout: 120_000 };
// A directory name with every character cmd.exe treats specially; Windows allows all of them in paths.
const NASTY_DIR = "dir %PATH% %% ^c & (p) !b! ; ,";

function fixtureDir(prefix: string): string {
	const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), NASTY_DIR);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

/** Starts argv the way async-execution.ts starts the runner on Windows. */
function spawnLikeRunner(argv: string[], logs?: { stdoutPath: string; stderrPath: string }, options: SpawnOptions = {}) {
	const windows = windowsRunnerCommand(argv, logs, process.env);
	return spawn(windows.command, windows.args, { ...backgroundProcessOptions(), stdio: "ignore", env: windows.env, windowsVerbatimArguments: true, ...options });
}

function closed(child: ReturnType<typeof spawn>): Promise<number | null> {
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code) => resolve(code));
	});
}

async function waitForFile(file: string, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fs.existsSync(file)) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return fs.existsSync(file);
}

test("cmd.exe hands the runner every argument, its exit code and its log files unchanged", windowsOnly, async () => {
	const dir = fixtureDir("pi-runner-args-");
	const script = path.join(dir, "echo args.mjs");
	fs.writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2))); process.stderr.write('to stderr'); process.exitCode = 7;\n");
	const logs = { stdoutPath: path.join(dir, "runner out.log"), stderrPath: path.join(dir, "runner err.log") };
	fs.writeFileSync(logs.stdoutPath, "earlier\n");
	const args = ["a b", "100%", "%PATH%", "%%", "^caret", "a&b", "x|y", "<in>", "(paren)", "!bang!", "semi;colon", "comma,", "C:\\dir\\file", "file:///C:/a%20b/c.mjs", "-flag=1"];

	assert.equal(await closed(spawnLikeRunner([process.execPath, script, ...args], logs)), 7);
	assert.equal(fs.readFileSync(logs.stdoutPath, "utf-8"), `earlier\n${JSON.stringify(args)}`);
	assert.equal(fs.readFileSync(logs.stderrPath, "utf-8"), "to stderr");
});

test("a runner started through cmd.exe outlives the process that started it", windowsOnly, async () => {
	const dir = fixtureDir("pi-runner-survives-");
	const child = path.join(dir, "child.mjs");
	fs.writeFileSync(child, "import fs from 'node:fs'; fs.writeFileSync(process.argv[2] + '.started', ''); setTimeout(() => fs.writeFileSync(process.argv[2], ''), 1500);\n");
	const wrappedMarker = path.join(dir, "wrapped");
	const directMarker = path.join(dir, "direct");
	const windows = windowsRunnerCommand([process.execPath, child, wrappedMarker], undefined, process.env);
	// The control starts the child the way 0.91.0 did; it must die with the parent, or this machine proves nothing.
	const spec = path.join(dir, "spec.json");
	fs.writeFileSync(spec, JSON.stringify({
		wrapped: { command: windows.command, args: windows.args, options: { ...backgroundProcessOptions(), stdio: "ignore", env: windows.env, windowsVerbatimArguments: true } },
		direct: { command: process.execPath, args: [child, directMarker], options: { ...backgroundProcessOptions(), stdio: "ignore" } },
		started: [`${wrappedMarker}.started`, `${directMarker}.started`],
	}));
	const parent = path.join(dir, "parent.mjs");
	fs.writeFileSync(parent, `
		import { spawn } from "node:child_process";
		import fs from "node:fs";
		const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf-8"));
		for (const name of ["wrapped", "direct"]) spawn(spec[name].command, spec[name].args, spec[name].options).unref();
		const timer = setInterval(() => { if (spec.started.every((file) => fs.existsSync(file))) { clearInterval(timer); process.exit(0); } }, 20);
	`);

	assert.equal(await closed(spawn(process.execPath, [parent, spec], { stdio: "ignore" })), 0);
	assert.equal(await waitForFile(wrappedMarker, 10_000), true, "the runner started through cmd.exe died with its parent");
	await new Promise((resolve) => setTimeout(resolve, 1000));
	assert.equal(fs.existsSync(directMarker), false, "the control outlived its parent, so this machine does not kill non-detached children");
});

// Run inside a console program, it reports that program's own console: its window, if any, and every process attached.
const CONSOLE_PROBE = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class ConsoleProbe {
	[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
	[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
	[DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList(uint[] list, uint count);
}
'@
$list = New-Object 'uint32[]' 64
$count = [ConsoleProbe]::GetConsoleProcessList($list, 64)
$window = [ConsoleProbe]::GetConsoleWindow()
$processes = @(); if ($count -gt 0) { $processes = @($list[0..($count - 1)]) }
$visible = ($window -ne [IntPtr]::Zero) -and [ConsoleProbe]::IsWindowVisible($window)
@{ runner = [int]$env:PROBE_RUNNER_PID; probe = $PID; window = $window.ToInt64(); visible = $visible; processes = $processes } | ConvertTo-Json -Compress | Set-Content -LiteralPath $env:PROBE_OUT -Encoding ascii
`;

type ConsoleReport = { runner: number; probe: number; window: number; visible: boolean; processes: number[] };

/** Starts a runner whose console child, started the way Pi's pi.exec does (no windowsHide, piped output), reports its console. */
async function consoleOfRunnerChild(dir: string, label: string, start: (runner: string, probe: string, out: string) => ReturnType<typeof spawn>): Promise<ConsoleReport> {
	const probe = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-console-probe-")), "probe.ps1");
	fs.writeFileSync(probe, CONSOLE_PROBE);
	const runner = path.join(dir, `${label}-runner.mjs`);
	fs.writeFileSync(runner, `
		import { spawn } from "node:child_process";
		import fs from "node:fs";
		const [probe, out] = process.argv.slice(2);
		const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", probe], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PROBE_OUT: out, PROBE_RUNNER_PID: String(process.pid) } });
		let stderr = "";
		child.stdout.resume();
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		child.on("close", (code) => { if (code !== 0) fs.writeFileSync(out + ".err", "probe exit " + code + ": " + stderr); process.exit(0); });
	`);
	const out = path.join(dir, `${label}.json`);
	await closed(start(runner, probe, out));
	if (!fs.existsSync(out)) assert.fail(`the ${label} console probe wrote nothing: ${fs.existsSync(`${out}.err`) ? fs.readFileSync(`${out}.err`, "utf-8") : "no error output"}`);
	const report = JSON.parse(fs.readFileSync(out, "utf-8")) as ConsoleReport;
	report.processes = [report.processes].flat();
	return report;
}

test("console programs a runner starts without windowsHide share its hidden console instead of opening a window", windowsOnly, async () => {
	const dir = fixtureDir("pi-runner-console-");
	if (process.env.CI) {
		// The way #1711 flashed: a detached runner has no console, so its console child gets a new one, with a window.
		const control = await consoleOfRunnerChild(dir, "control", (runner, probe, out) => spawn(process.execPath, [runner, probe, out], { detached: true, windowsHide: true, stdio: "ignore" }));
		assert.ok(control.window !== 0 && !control.processes.includes(control.runner), `a detached runner's console child did not get a console window of its own, so this probe cannot tell the cases apart: ${JSON.stringify(control)}`);
	}
	const report = await consoleOfRunnerChild(dir, "runner", (runner, probe, out) => spawnLikeRunner([process.execPath, runner, probe, out]));
	assert.ok(report.window === 0 || !report.visible, `the console child has a visible console window: ${JSON.stringify(report)}`);
	assert.ok(report.processes.includes(report.runner), `the console child does not share the runner's console: ${JSON.stringify(report)}`);
});
