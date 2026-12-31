// A child process that asks its supervisor once with the real contact_supervisor tool and prints the outcome.
// Once `<control>/deadline` appears, its clock jumps past the ask deadline. Each time it tries to remove its request
// file, it writes `<control>/removed`, so a test can hold the parent until the child has reached that step.
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { registerNativeSupervisorClient } from "../../src/intercom/native-supervisor-channel.ts";

const [channelDir, runId, owner, control] = process.argv.slice(2) as [string, string, string, string];
const requests = path.join(channelDir, "requests");
for (const name of ["rmSync", "unlinkSync"] as const) {
	const real = fsDefault[name] as (target: fs.PathLike, ...rest: unknown[]) => void;
	(fsDefault as unknown as Record<string, unknown>)[name] = (target: fs.PathLike, ...rest: unknown[]) => {
		try {
			return real(target, ...rest);
		} finally {
			// Not the request's own temporary file, which writing it removes.
			if (path.dirname(String(target)) === requests && !path.basename(String(target)).startsWith(".")) fs.writeFileSync(path.join(control, "removed"), "");
		}
	};
}
syncBuiltinESMExports();
const now = Date.now;
const jump = setInterval(() => {
	if (!fs.existsSync(path.join(control, "deadline"))) return;
	clearInterval(jump);
	Date.now = () => now() + 11 * 60_000;
}, 5);
const tools = new Map<string, { execute(id: string, params: unknown): Promise<{ content: Array<{ text?: string }> }> }>();
registerNativeSupervisorClient({
	getAllTools: () => [],
	registerTool: (tool: { name: string; execute(id: string, params: unknown): Promise<{ content: Array<{ text?: string }> }> }) => tools.set(tool.name, tool),
} as never, { channelDir, runId, agent: "worker", childIndex: 0, orchestratorSessionId: owner });
const outcome = await tools.get("contact_supervisor")!.execute("ask", { reason: "need_decision", message: "Option A or B?" })
	.then((result) => ({ reply: result.content[0]?.text }), (error: Error) => ({ error: error.message }));
process.stdout.write(JSON.stringify(outcome));
process.exit(0);
