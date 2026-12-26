import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import { registerExternalJobProvider, type ExternalJobHandle } from "../../src/api/external-job-provider.ts";
import { serviceExternalJobBridgeRequests } from "../../src/runs/shared/external-job-bridge.ts";
import type { AsyncStatus } from "../../src/shared/types.ts";
import {
	ASYNC_DIR, available, createSubagentExecutor, installAsyncExecutionHooks, isAsyncAvailable,
	makeAsyncExecutor, readAsyncPayload, tempDir, waitForAsyncState,
} from "../support/async-execution-fixture.ts";
import { makeAgent, makeMinimalCtx } from "../support/helpers.ts";

describe("live external-job controls", { skip: !available || !isAsyncAvailable() || !createSubagentExecutor }, () => {
	installAsyncExecutionHooks();

	it("steers, pauses and continues the same provider conversation without redispatching start", async () => {
		const name = "live-advisor";
		const executor = makeAsyncExecutor([makeAgent(name, { runner: { type: "external-job", provider: name } })]);
		const ctx = makeMinimalCtx(tempDir);
		const invoke = async (params: Record<string, unknown>) => {
			const result = await executor.execute(String(params.action ?? "launch"), params, new AbortController().signal, undefined, ctx);
			assert.notEqual(result.isError, true, result.content[0]?.text);
			return result.details?.asyncId;
		};
		const calls: string[] = [];
		let paused = false;
		const status = (providerJobId: string): ExternalJobHandle => ({
			providerJobId, state: providerJobId === "continuation" ? "completed" : paused ? "paused" : "running",
		});
		const dispose = registerExternalJobProvider({
			name, status, reattach: status,
			start() {
				calls.push("start");
				return status("original");
			},
			steer({ providerJobId, requestId, mode, message }) {
				calls.push(`${mode}:${providerJobId}:${message}`);
				return { providerJobId, requestId, deliveryStatus: "delivered" };
			},
			interrupt({ providerJobId, requestId }) {
				calls.push(`interrupt:${providerJobId}`);
				return { providerJobId, requestId, state: "paused" };
			},
			followUp({ parentProviderJobId, prompt }) {
				assert.match(prompt, /continue review/);
				calls.push(`follow-up:${parentProviderJobId}`);
				return status("continuation");
			},
			result(id) {
				calls.push(`result:${id}`);
				return { ...status(id), output: "updated review" };
			},
		});
		// The executor fixture has no session tracker. Service only this test's runner requests.
		const runs: string[] = [];
		const bridge = setInterval(() => {
			for (const id of runs) serviceExternalJobBridgeRequests(path.join(ASYNC_DIR, id));
		}, 25);
		try {
			const id = await invoke({ agent: name, task: "review changes", async: true, timeoutMs: 30_000 });
			assert.ok(id);
			runs.push(id);
			await waitForAsyncState(id, (s) => (s as AsyncStatus).steps?.[0]?.externalJob?.state === "running");
			await invoke({ action: "steer", id, message: "focus on tests" });
			await invoke({ action: "interrupt", id });
			// An interrupt receipt alone must not allow a second turn while the runner still sees a live job.
			const early = await executor.execute("early", { action: "resume", id, message: "too soon" }, new AbortController().signal, undefined, ctx);
			assert.equal(early.isError, true);
			paused = true;
			const settled = await waitForAsyncState(id, (s) => s.state === "paused");
			assert.equal((settled as AsyncStatus).steps?.[0]?.externalJob?.state, "paused");
			const next = await invoke({ action: "resume", id, message: "continue review" });
			assert.ok(next && next !== id);
			runs.push(next);
			const result = await readAsyncPayload(next);
			assert.equal(result.success, true, result.error);
			assert.deepEqual(calls, [
				"start", "steer:original:focus on tests", "interrupt:original",
				"follow-up:original", "result:continuation",
			]);
		} finally {
			clearInterval(bridge);
			dispose();
		}
	});
});
