import { flattenSubagentToolOptions } from "../../src/extension/subagent-options.ts";
import { registerFronts, type Front, type FrontDeps } from "../../src/extension/typed-tools.ts";

export type RecordedExecute = (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: object) => Promise<{ content: Array<{ text: string }> }>;

/**
 * `fronts` registered on a stand-in Pi; each request they send the executor is recorded instead of run.
 * `fromScript` marks the next call with that id as a codemode script's nested call.
 */
export function frontsWithRecorder(fronts: readonly Front[], flatten: FrontDeps["flatten"] = (params) => flattenSubagentToolOptions(params)) {
	const tools = new Map<string, RecordedExecute & { prepare?: (args: unknown) => unknown }>();
	const handlers: Array<(event: Record<string, unknown>) => void> = [];
	const requests: unknown[] = [];
	const pi = {
		getActiveTools: () => [...tools.keys()],
		on: (_event: string, handler: (event: Record<string, unknown>) => void) => handlers.push(handler),
		registerTool: (tool: { name: string; execute: RecordedExecute; prepareArguments?: (args: unknown) => unknown }) => tools.set(tool.name, Object.assign(tool.execute, { prepare: tool.prepareArguments })),
	};
	registerFronts(pi as never, fronts, {
		flatten,
		run: async (_id, request) => { requests.push(request); return { content: [{ type: "text", text: "ok" }], details: { mode: "management", results: [] } }; },
	});
	const fromScript = (name: string, id: string) => { for (const handler of handlers) handler({ toolName: name, toolCallId: id, parentToolCallId: "codemode-call" }); };
	return { tools, requests, fromScript };
}
