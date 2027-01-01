// A child process that asks its supervisor once with the real contact_supervisor tool and prints the outcome.
// Once `<control>/deadline` appears, its clock jumps past the ask deadline. After it has tried to link its timeout
// into the reply file, it writes `<control>/linked`, so a test can hold the parent until the child has taken that step.
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { registerNativeSupervisorClient } from "../../src/intercom/native-supervisor-channel.ts";

const [channelDir, runId, owner, control] = process.argv.slice(2) as [string, string, string, string];
const replies = path.join(channelDir, "replies");
const link = fsDefault.linkSync;
fsDefault.linkSync = (existing: fs.PathLike, target: fs.PathLike) => {
	try {
		return link(existing, target);
	} finally {
		if (path.dirname(String(target)) === replies) fs.writeFileSync(path.join(control, "linked"), "");
	}
};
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
