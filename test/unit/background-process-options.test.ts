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

// Polls for visible top-level windows owned by any descendant of the pid written to rootFile, until doneFile exists.
// A console window reports the console program attached to it as its owner.
const WINDOW_WATCHER = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class WindowWatch {
	delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
	[DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
	[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
	[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
	[DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
	[DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
	[DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
	[DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
	[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
	struct Entry { public uint size; public uint usage; public uint pid; public IntPtr heap; public uint module; public uint threads; public uint parent; public int priority; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string exe; }
	public static readonly HashSet<uint> Tree = new HashSet<uint>();
	public static readonly HashSet<string> Seen = new HashSet<string>();
	public static void Scan() {
		var parents = new Dictionary<uint, uint>();
		IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
		var entry = new Entry(); entry.size = (uint)Marshal.SizeOf(typeof(Entry));
		for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry)) parents[entry.pid] = entry.parent;
		CloseHandle(snapshot);
		for (bool grew = true; grew; ) { grew = false; foreach (var pair in parents) if (!Tree.Contains(pair.Key) && Tree.Contains(pair.Value)) { Tree.Add(pair.Key); grew = true; } }
		EnumWindows((hwnd, lParam) => {
			uint owner; GetWindowThreadProcessId(hwnd, out owner);
			if (IsWindowVisible(hwnd) && Tree.Contains(owner)) { var name = new StringBuilder(256); GetClassName(hwnd, name, 256); Seen.Add(owner + " " + name); }
			return true;
		}, IntPtr.Zero);
	}
}
'@
[Console]::Out.WriteLine('READY'); [Console]::Out.Flush()
while (-not (Test-Path -LiteralPath $env:WATCH_ROOT)) { Start-Sleep -Milliseconds 5 }
[void][WindowWatch]::Tree.Add([uint32](Get-Content -LiteralPath $env:WATCH_ROOT))
while (-not (Test-Path -LiteralPath $env:WATCH_DONE)) { [WindowWatch]::Scan(); Start-Sleep -Milliseconds 10 }
[WindowWatch]::Scan()
foreach ($window in [WindowWatch]::Seen) { [Console]::Out.WriteLine('WINDOW ' + $window) }
`;

/** Runs start() while the watcher looks for windows in its process tree; start() resolves once the tree is done. */
async function visibleWindows(dir: string, label: string, start: () => { pid?: number; done: Promise<unknown> }): Promise<string[]> {
	const root = path.join(dir, `${label}.root`);
	const done = path.join(dir, `${label}.done`);
	const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-window-watch-")), "watch.ps1");
	fs.writeFileSync(script, WINDOW_WATCHER);
	const watcher = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, WATCH_ROOT: root, WATCH_DONE: done } });
	let stdout = "";
	let stderr = "";
	watcher.stdout!.on("data", (chunk) => { stdout += chunk; });
	watcher.stderr!.on("data", (chunk) => { stderr += chunk; });
	const watcherClosed = closed(watcher);
	while (!stdout.includes("READY")) {
		if (watcher.exitCode !== null) assert.fail(`window watcher failed: ${stderr}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	const tree = start();
	assert.ok(tree.pid);
	fs.writeFileSync(root, String(tree.pid));
	await tree.done;
	fs.writeFileSync(done, "");
	assert.equal(await watcherClosed, 0, stderr);
	return stdout.split(/\r?\n/).filter((line) => line.startsWith("WINDOW "));
}

test("console programs a runner starts without windowsHide open no visible window", windowsOnly, async () => {
	const dir = fixtureDir("pi-runner-windows-");
	// Starts a console program the way Pi's pi.exec does: no windowsHide, piped output.
	const runner = path.join(dir, "runner.mjs");
	fs.writeFileSync(runner, `
		import { spawn } from "node:child_process";
		const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2500)"], { stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.resume(); child.stderr.resume();
		child.on("close", () => process.exit(0));
	`);
	if (process.env.CI) {
		// The way #1711 flashed: a detached runner has no console, so its console child gets a new, visible one.
		const flashed = await visibleWindows(dir, "control", () => {
			const proc = spawn(process.execPath, [runner], { detached: true, windowsHide: true, stdio: "ignore" });
			return { pid: proc.pid, done: closed(proc) };
		});
		assert.notDeepEqual(flashed, [], "the watcher saw no window from a detached runner's console child, so it cannot prove there is none");
	}
	const windows = await visibleWindows(dir, "runner", () => {
		const proc = spawnLikeRunner([process.execPath, runner]);
		return { pid: proc.pid, done: closed(proc) };
	});
	assert.deepEqual(windows, []);
});
