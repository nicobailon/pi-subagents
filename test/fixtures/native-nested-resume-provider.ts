import * as fs from "node:fs";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Deterministic provider for the native retained-resume routing regression.
 *
 * The orchestrator ("reviewer") behaves by conversation stage:
 * - First launch: plain final answer FIRST_DONE.
 * - Resumed run: the first turn after the resume message emits a real
 *   `subagent({ agent: "persona", task: ..., async: true })` tool call; after the
 *   launch receipt it returns RESUMED_DONE.
 * The worker ("persona") blocks on a release file named by
 * PI_SUBAGENTS_NATIVE_RESUME_RELEASE before answering PERSONA_DONE, so the test can
 * observe the descendant while it is still live.
 */
const RESUME_MESSAGE = "Continue and launch the worker";

export default function (pi: ExtensionAPI) {
	pi.registerProvider("nested-resume-fixture", {
		baseUrl: "http://unused.invalid", apiKey: "fixture", api: "openai-completions",
		models: ["reviewer", "persona"].map((id) => ({ id, name: id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 2048 })),
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			void (async () => {
				const output: AssistantMessage = {
					role: "assistant", api: model.api, provider: model.provider, model: model.id,
					content: [], stopReason: "stop", timestamp: Date.now(),
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				};
				try {
					const textOf = (message: { content: Array<{ type: string; text?: string }> }) => message.content.map((part) => part.text ?? "").join("\n");
					const failed = context.messages.filter((message) => message.role === "toolResult").find((message) => message.isError);
					if (failed) throw new Error(`Native fixture tool failed: ${textOf(failed)}`);
					const call = (name: string, args: ToolCall["arguments"]) => ({ type: "toolCall" as const, id: `${name}_${Date.now() % 1_000_000}`, name, arguments: args });
					if (model.id === "persona") {
						const release = process.env.PI_SUBAGENTS_NATIVE_RESUME_RELEASE;
						if (!release) throw new Error("Persona release path env was not set");
						// Hold the descendant live until the test has asserted on the live projection.
						const deadline = Date.now() + 120_000;
						while (!fs.existsSync(release)) {
							options?.signal?.throwIfAborted();
							if (Date.now() > deadline) throw new Error("Persona release file never appeared");
							await new Promise((resolve) => setTimeout(resolve, 20));
						}
						output.content = [{ type: "text", text: "PERSONA_DONE" }];
					} else {
						const transcript = context.messages.map((message) => JSON.stringify(message.content)).join("\n");
						if (!transcript.includes(RESUME_MESSAGE)) {
							// Stage 1: the first native launch, before any resume.
							output.content = [{ type: "text", text: "FIRST_DONE" }];
						} else {
							const launched = context.messages.filter((message) => message.role === "toolResult" && message.toolName === "subagent");
							if (!launched.length) {
								// Stage 2: first turn of the revived run — delegate to a real descendant.
								output.content = [call("subagent", { agent: "persona", task: "Check the fixture code", async: true })];
							} else {
								// Stage 3: the launch receipt arrived; the orchestrator settles.
								if (!textOf(launched[0]!).match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/)) {
									throw new Error(`Launch result did not expose a run id: ${textOf(launched[0]!)}`);
								}
								output.content = [{ type: "text", text: "RESUMED_DONE" }];
							}
						}
					}
					output.stopReason = output.content.some((part) => part.type === "toolCall") ? "toolUse" : "stop";
					stream.push({ type: "start", partial: output });
					stream.push({ type: "done", reason: output.stopReason, message: output });
				} catch (error) {
					output.stopReason = options?.signal?.aborted ? "aborted" : "error";
					output.errorMessage = error instanceof Error ? error.message : String(error);
					stream.push({ type: "error", reason: output.stopReason, error: output });
				}
				stream.end();
			})();
			return stream;
		},
	});
}
