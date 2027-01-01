import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	bashToolTimeoutMs,
	buildControlEvent,
	claimControlNotification,
	controlNotificationKey,
	deriveActivityState,
	formatControlIntercomMessage,
	formatControlNoticeMessage,
	resolveControlConfig,
	shouldEmitOpenToolAttention,
	shouldNotifyControlEvent,
} from "../../src/runs/shared/subagent-control.ts";
import { didMutatingToolFail, isMutatingTool, nextLongRunningTrigger, resolveCurrentPath } from "../../src/runs/shared/long-running-guard.ts";

const config = resolveControlConfig(undefined, {
	needsAttentionAfterMs: 300,
});

describe("mutating tool supervision", () => {
	it("exempts only exact /dev/null redirect targets while retaining real writes", () => {
		for (const command of [
			"grep x index.ts 2>/dev/null", "grep x index.ts >/dev/null", "grep x index.ts &>/dev/null",
			"grep x index.ts 2>>/dev/null", "grep x index.ts >/dev/null 2>&1", "grep x index.ts > /dev/null",
			"grep x index.ts >/dev/null && ls", "grep x index.ts >/dev/null | cat",
			"echo 'a > b'", "grep x index.ts 2>&1", "grep x index.ts 2>&2", "grep -rn mimeType index.ts 2>/dev/null; ls *.ts",
		]) {
			assert.equal(isMutatingTool("bash", { command }), false, command);
		}
		for (const command of [
			"echo hi >/dev/nullish", "echo hi > /dev/null.bak", "echo hi > out.txt",
			"rm old.txt", "sed s/a/b/ -i file.txt", "git apply fix.patch",
		]) {
			assert.equal(isMutatingTool("bash", { command }), true, command);
		}
		assert.equal(isMutatingTool("edit", { path: "file.txt" }), true);
		assert.equal(isMutatingTool("write", { path: "file.txt" }), true);
	});

	it("uses only the tool result's isError flag to judge a failure", () => {
		assert.equal(didMutatingToolFail({ isError: false, content: [{ type: "text", text: 'return { error: "failed" }' }] }), false);
		assert.equal(didMutatingToolFail({ isError: true, content: [{ type: "text", text: "No exact match found" }] }), true);
		assert.equal(didMutatingToolFail({ isError: "true" }), false);
		assert.equal(didMutatingToolFail({ content: [{ type: "text", text: "error" }] }), false);
	});

	it("reports the file a bash command writes, not an fd duplication or /dev/null", () => {
		assert.equal(resolveCurrentPath("bash", { command: "npm test > /tmp/t.log 2>&1; tail /tmp/t.log" }), "/tmp/t.log");
		assert.equal(resolveCurrentPath("bash", { command: "grep -rn x src 2>/dev/null >out.txt" }), "out.txt");
		assert.equal(resolveCurrentPath("bash", { command: "npm test 2>&1; echo done" }), undefined);
		assert.equal(resolveCurrentPath("bash", { command: "grep x index.ts &>/dev/null" }), undefined);
		assert.equal(resolveCurrentPath("bash", { command: "npm test 2>&1>out.log" }), "out.log");
		assert.equal(resolveCurrentPath("bash", { command: "npm test >'test-results(1).log'" }), "test-results(1).log");
		assert.equal(resolveCurrentPath("bash", { command: 'npm test > "my log.txt" 2>&1' }), "my log.txt");
		assert.equal(resolveCurrentPath("bash", { command: "printf 'value > label' >out.log" }), "out.log");
		assert.equal(resolveCurrentPath("bash", { command: 'echo "a > b" && echo \\> c' }), undefined);
		assert.equal(resolveCurrentPath("bash", { command: "npm test | tee -a run.log" }), "run.log");
		assert.equal(resolveCurrentPath("bash", { command: "npm test | tee /dev/null run.log" }), "run.log");
		assert.equal(resolveCurrentPath("bash", { command: "npm test | tee /dev/null\necho done >out.log" }), "out.log");
		assert.equal(resolveCurrentPath("bash", { command: 'echo hi >"my\\_file \\"x\\".log"' }), 'my\\_file "x".log');
	});
});

describe("subagent control attention state", () => {
	it("notifies once for each distinct long-open tool call even when notice text matches", () => {
		const seen = new Set<string>();
		const event = buildControlEvent({ to: "needs_attention", runId: "run", agent: "worker", reason: "tool_open_threshold", currentTool: "bash", toolCallId: "first", hasCommandController: true });
		assert.equal(claimControlNotification(resolveControlConfig(), event, seen), true);
		assert.equal(claimControlNotification(resolveControlConfig(), { ...event, ts: event.ts + 1000 }, seen), false);
		assert.equal(claimControlNotification(resolveControlConfig(), { ...event, toolCallId: "second" }, seen), true);
		const notice = formatControlNoticeMessage({ ...event, index: 2 });
		assert.match(notice, /subagent_child_command\(\{op:"cancel", id:"run", index:2, toolCallId:"first"\}\)/);
		assert.match(notice, /subagent_child_command\(\{op:"yield"/);
	});

	it("marks a run as needing attention only after the idle threshold", () => {
		assert.equal(deriveActivityState({ config, startedAt: 0, lastActivityAt: 0, now: 50 }), undefined);
		assert.equal(deriveActivityState({ config, startedAt: 0, lastActivityAt: 0, turnCount: 1, now: 400 }), "needs_attention");
		assert.equal(deriveActivityState({ config, startedAt: 0, lastActivityAt: 0, currentTool: "bash", now: 400 }), undefined);
		assert.equal(deriveActivityState({ config, startedAt: 0, turnCount: 1, now: 400 }), "needs_attention");
	});

	it("does not mark a zero-turn run as needing attention", () => {
		assert.equal(deriveActivityState({ config, startedAt: 0, lastActivityAt: 0, turnCount: 0, now: 400 }), undefined);
		assert.equal(deriveActivityState({ config, startedAt: 0, lastActivityAt: 0, now: 400 }), undefined);
	});

	it("builds compact needs-attention control events", () => {
		const event = buildControlEvent({
			to: "needs_attention",
			runId: "run-1",
			agent: "worker",
			index: 2,
			ts: 1_000,
			lastActivityAt: 100,
		});
		assert.deepEqual(event, {
			type: "needs_attention",
			to: "needs_attention",
			ts: 1_000,
			runId: "run-1",
			agent: "worker",
			index: 2,
			message: "worker needs attention (no observed activity for 0s)",
			reason: "idle",
			elapsedMs: 900,
		});
	});

	it("supports a specific attention message", () => {
		const event = buildControlEvent({
			to: "needs_attention",
			runId: "run-1",
			agent: "worker",
			message: "worker needs attention",
		});

		assert.equal(event.message, "worker needs attention");
	});

	it("defaults notifications to active-long-running and needs attention", () => {
		const event = buildControlEvent({ to: "needs_attention", runId: "run-1", agent: "worker" });
		const activeEvent = buildControlEvent({ type: "active_long_running", to: "active_long_running", runId: "run-1", agent: "worker" });
		assert.equal(shouldNotifyControlEvent(config, event), true);
		assert.equal(shouldNotifyControlEvent(config, activeEvent), true);
		assert.deepEqual(config.notifyOn, ["active_long_running", "needs_attention"]);
		assert.deepEqual(config.notifyChannels, ["event", "async", "intercom"]);
	});

	it("defaults active-long-running notices to elapsed time only", () => {
		const defaults = resolveControlConfig();

		assert.equal(defaults.activeNoticeAfterMs, 240_000);
		assert.equal(defaults.activeNoticeAfterTurns, undefined);
		assert.equal(defaults.activeNoticeAfterTokens, undefined);
		assert.equal(nextLongRunningTrigger(defaults, {
			startedAt: 0,
			now: 77_000,
			turns: 50,
			tokens: 800_000,
		}), undefined);
		assert.equal(nextLongRunningTrigger(defaults, {
			startedAt: 0,
			now: 240_000,
			turns: 1,
			tokens: 1,
		}), "time_threshold");
	});

	it("scales the default idle threshold for higher thinking levels", () => {
		const defaults = resolveControlConfig();

		assert.equal(deriveActivityState({ config: defaults, startedAt: 0, turnCount: 1, now: 60_001 }), "needs_attention");
		assert.equal(deriveActivityState({ config: defaults, startedAt: 0, turnCount: 1, thinking: "low", now: 60_001 }), "needs_attention");
		assert.equal(deriveActivityState({ config: defaults, startedAt: 0, turnCount: 1, thinking: "minimal", now: 60_001 }), "needs_attention");
		assert.equal(deriveActivityState({ config: defaults, startedAt: 0, turnCount: 1, thinking: "high", now: 60_001 }), undefined);
		assert.equal(deriveActivityState({ config: defaults, startedAt: 0, turnCount: 1, thinking: "high", now: 300_001 }), "needs_attention");
	});

	it("keeps explicit idle threshold overrides higher priority than thinking scale", () => {
		const explicit = resolveControlConfig(undefined, { needsAttentionAfterMs: 90_000 });

		assert.equal(explicit.needsAttentionAfterMsIsExplicit, true);
		assert.equal(deriveActivityState({ config: explicit, startedAt: 0, turnCount: 1, thinking: "high", now: 90_001 }), "needs_attention");
	});

	it("preserves inherited default idle scaling when merging a resolved control config", () => {
		const inherited = resolveControlConfig();
		const merged = resolveControlConfig(inherited, { activeNoticeAfterMs: 123_000 });

		assert.equal(merged.needsAttentionAfterMsIsExplicit, false);
		assert.equal(merged.activeNoticeAfterMs, 123_000);
		assert.equal(deriveActivityState({ config: merged, startedAt: 0, turnCount: 1, thinking: "high", now: 60_001 }), undefined);
	});

	it("treats recovered resolved configs without explicitness metadata as fixed thresholds", () => {
		const recovered = { ...resolveControlConfig(undefined, { needsAttentionAfterMs: 90_000 }) };
		delete recovered.needsAttentionAfterMsIsExplicit;

		assert.equal(deriveActivityState({ config: recovered, startedAt: 0, turnCount: 1, thinking: "high", now: 90_001 }), "needs_attention");
	});

	it("marks non-exempt open tools for attention at the active threshold", () => {
		const defaults = resolveControlConfig();

		assert.equal(shouldEmitOpenToolAttention({ config: defaults, currentTool: "bash", currentToolStartedAt: 0, now: 239_999 }), false);
		assert.equal(shouldEmitOpenToolAttention({ config: defaults, currentTool: "bash", currentToolStartedAt: 0, now: 240_000 }), true);
		assert.equal(shouldEmitOpenToolAttention({ config: defaults, currentTool: "contact_supervisor", currentToolStartedAt: 0, now: 999_999 }), false);
		assert.equal(shouldEmitOpenToolAttention({ config: { ...defaults, enabled: false }, currentTool: "bash", currentToolStartedAt: 0, now: 999_999 }), false);
	});

	it("lets a bash call's own timeout raise its open-tool attention threshold", () => {
		const defaults = resolveControlConfig();

		assert.equal(shouldEmitOpenToolAttention({ config: defaults, currentTool: "bash", currentToolStartedAt: 0, now: 599_999, toolTimeoutMs: 600_000 }), false);
		assert.equal(shouldEmitOpenToolAttention({ config: defaults, currentTool: "bash", currentToolStartedAt: 0, now: 600_000, toolTimeoutMs: 600_000 }), true);
		const slowerNotice = { ...defaults, activeNoticeAfterMs: 900_000 };
		assert.equal(shouldEmitOpenToolAttention({ config: slowerNotice, currentTool: "bash", currentToolStartedAt: 0, now: 600_000, toolTimeoutMs: 600_000 }), false);
		assert.equal(shouldEmitOpenToolAttention({ config: slowerNotice, currentTool: "bash", currentToolStartedAt: 0, now: 900_000, toolTimeoutMs: 600_000 }), true);
	});

	it("reads only positive finite bash timeouts from tool args", () => {
		assert.equal(bashToolTimeoutMs("bash", { command: "sleep 600", timeout: 600 }), 600_000);
		assert.equal(bashToolTimeoutMs("bash", { command: "sleep 1", timeout: 1.5 }), 1_500);
		assert.equal(bashToolTimeoutMs("bash", { command: "sleep 1", timeout: 2_147_483.647 }), 2_147_483_647);
		assert.equal(bashToolTimeoutMs("bash", { command: "sleep 1", timeout: 2_147_483.648 }), undefined);
		assert.equal(bashToolTimeoutMs("read", { path: "x", timeout: 1 }), undefined);
		assert.equal(bashToolTimeoutMs("bash", {}), undefined);
		assert.equal(bashToolTimeoutMs("bash", { timeout: "10" }), undefined);
		for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, null]) {
			assert.equal(bashToolTimeoutMs("bash", { timeout }), undefined, String(timeout));
		}
	});

	it("supports opt-in turn and token long-running thresholds", () => {
		const tokenBudget = resolveControlConfig(undefined, { activeNoticeAfterMs: 999_999, activeNoticeAfterTokens: 500_000 });
		const turnBudget = resolveControlConfig(undefined, { activeNoticeAfterMs: 999_999, activeNoticeAfterTurns: 5 });

		assert.equal(nextLongRunningTrigger(tokenBudget, {
			startedAt: 0,
			now: 77_000,
			turns: 1,
			tokens: 500_000,
		}), "token_threshold");
		assert.equal(nextLongRunningTrigger(turnBudget, {
			startedAt: 0,
			now: 77_000,
			turns: 5,
			tokens: 1,
		}), "turn_threshold");
	});

	it("resolves custom notification config", () => {
		const custom = resolveControlConfig(undefined, {
			needsAttentionAfterMs: 1234,
			activeNoticeAfterMs: 2345,
			activeNoticeAfterTurns: 7,
			activeNoticeAfterTokens: 8000,
			failedToolAttemptsBeforeAttention: 4,
			notifyOn: ["active_long_running", "needs_attention", "nope" as never],
			notifyChannels: ["event", "intercom", "bad" as never],
		});
		assert.equal(custom.needsAttentionAfterMs, 1234);
		assert.equal(custom.activeNoticeAfterMs, 2345);
		assert.equal(custom.activeNoticeAfterTurns, 7);
		assert.equal(custom.activeNoticeAfterTokens, 8000);
		assert.equal(custom.failedToolAttemptsBeforeAttention, 4);
		assert.deepEqual(custom.notifyOn, ["active_long_running", "needs_attention"]);
		assert.deepEqual(custom.notifyChannels, ["event", "intercom"]);
	});

	it("falls back to defaults for invalid non-empty notification arrays", () => {
		const custom = resolveControlConfig(undefined, {
			notifyOn: ["bogus" as never],
			notifyChannels: ["bogus" as never],
		});
		assert.deepEqual(custom.notifyOn, ["active_long_running", "needs_attention"]);
		assert.deepEqual(custom.notifyChannels, ["event", "async", "intercom"]);
	});

	it("allows empty notification arrays to disable notifications", () => {
		const custom = resolveControlConfig(undefined, {
			notifyOn: [],
			notifyChannels: [],
		});
		const event = buildControlEvent({ to: "needs_attention", runId: "run-1", agent: "worker" });
		assert.deepEqual(custom.notifyOn, []);
		assert.deepEqual(custom.notifyChannels, []);
		assert.equal(shouldNotifyControlEvent(custom, event), false);
	});

	it("formats control notices with a proactive hint and concrete commands", () => {
		const event = buildControlEvent({ to: "needs_attention", runId: "78f659a3", agent: "worker" });

		const message = formatControlNoticeMessage(event, "subagent-worker-78f659a3");

		assert.match(message, /Subagent needs attention: worker/);
		assert.match(message, /Hint: Inspect status first unless the run is clearly blocked/);
		assert.match(message, /steer for a top-level live async child, routed resume for a live nested child/);
		assert.match(message, /Top-level live async nudge: subagent_steer\(\{id:"78f659a3", message:"What are you blocked on\?/);
		assert.match(message, /Routed live nested nudge: subagent_resume\(\{id:"78f659a3", message:"What are you blocked on\?/);
		assert.match(message, /Direct intercom target: subagent-worker-78f659a3/);
		assert.match(message, /Status: subagent_status\(\{id:"78f659a3"\}\)/);
		assert.match(message, /Interrupt: subagent_stop\(\{ids:\["78f659a3"\], interrupt:true\}\)/);
		assert.doesNotMatch(message, /Wait:/);
		assert.match(formatControlNoticeMessage({ ...event, index: 2 }), /Top-level live async nudge: subagent_steer\(\{id:"78f659a3", message:"[^"]*", index:2\}\)/);
	});

	it("formats open-tool attention notices with tool facts", () => {
		const event = buildControlEvent({
			to: "needs_attention",
			runId: "78f659a3",
			agent: "worker",
			reason: "tool_open_threshold",
			message: "worker has had tool 'bash' open for 240s",
			currentTool: "bash",
			currentToolDurationMs: 240_000,
			currentPath: "scripts/run-tests.sh",
			currentToolArgs: "make test",
		});

		const message = formatControlNoticeMessage(event, "subagent-worker-78f659a3");

		assert.match(message, /worker has had tool 'bash' open for 240s/);
		assert.match(message, /Facts: tool bash 240s \| path scripts\/run-tests\.sh/);
		assert.match(message, /\nRunning: make test\n/);
		assert.match(message, /Inspect the running command and recent output/);
		assert.match(message, /A queued steer does not cancel an in-flight bash call/);
		assert.match(message, /dev server or watch command/);
		assert.match(message, /Elapsed time alone does not prove/);
		assert.match(message, /yield a needed persistent command or cancel the exact incorrect command/);
		assert.match(message, /Transcript: subagent_status\(\{id:"78f659a3", view:"transcript"\}\)/);
		assert.doesNotMatch(message, /live async nudge|live nested nudge|Interrupt:|Direct intercom target:/);
		assert.match(formatControlIntercomMessage(event), /A queued steer does not cancel an in-flight bash call/);
	});

	it("caps the running-command line of an open-bash notice at one short line", () => {
		const longCommand = `npm test -- ${"--grep slow-case ".repeat(20)}\nrm -rf build`;
		const event = buildControlEvent({
			to: "needs_attention", runId: "78f659a3", agent: "worker",
			reason: "tool_open_threshold", currentTool: "bash", currentToolArgs: longCommand,
		});
		const line = formatControlNoticeMessage(event).split("\n").find((entry) => entry.startsWith("Running: "));
		assert.ok(line, "the notice names the running command");
		assert.equal(line.length, "Running: ".length + 60);
		assert.match(line, /^Running: npm test -- --grep slow-case .*\.\.\.$/);
		assert.doesNotMatch(formatControlNoticeMessage(buildControlEvent({ ...event, currentToolArgs: undefined })), /Running:/);
	});

	it("only suggests command controls when the child has a command controller", () => {
		const base = {
			to: "needs_attention" as const,
			runId: "78f659a3",
			agent: "worker",
			reason: "tool_open_threshold" as const,
			currentTool: "bash",
			toolCallId: "call-1",
		};
		const omitted = formatControlNoticeMessage(buildControlEvent(base));
		assert.doesNotMatch(omitted, /subagent_child_command\(/);
		assert.match(omitted, /Transcript: subagent_status\(/);
		assert.match(omitted, /Recovery: For a local Pi child explicitly granted subagent_command/);

		const unavailable = formatControlNoticeMessage(buildControlEvent({ ...base, hasCommandController: false }));
		assert.doesNotMatch(unavailable, /subagent_child_command\(/);

		const available = formatControlNoticeMessage(buildControlEvent({ ...base, hasCommandController: true }));
		assert.match(available, /subagent_child_command\(\{op:"status", id:"78f659a3"/);
		assert.match(available, /subagent_child_command\(\{op:"yield"/);
		assert.match(available, /subagent_child_command\(\{op:"cancel"/);
	});

	it("scopes open-bash transcript inspection to the selected child without suggesting a run-wide interrupt", () => {
		const event = buildControlEvent({
			to: "needs_attention", runId: "parallel-run", agent: "worker", index: 2,
			reason: "tool_open_threshold", currentTool: "bash",
		});
		const message = formatControlNoticeMessage(event);
		assert.match(message, /Transcript: subagent_status\(\{id:"parallel-run", view:"transcript", index:2\}\)/);
		assert.match(message, /interrupt is run-scoped and may affect siblings/);
		assert.doesNotMatch(message, /interrupt:true/);
	});

	it("preserves nudge guidance for other tools and bash notices unrelated to an open call", () => {
		for (const input of [
			{ reason: "tool_open_threshold" as const, currentTool: "read" },
			{ reason: "tool_failures" as const, currentTool: "bash" },
		]) {
			const event = buildControlEvent({ to: "needs_attention", runId: "run-1", agent: "worker", ...input });
			const message = formatControlNoticeMessage(event);
			assert.match(message, /Top-level live async nudge:/);
			assert.doesNotMatch(message, /A queued steer does not cancel/);
		}
	});

	it("uses bounded task context in nudges and de-duplicates distinct contexts", () => {
		const first = buildControlEvent({ to: "needs_attention", runId: "run-1", agent: "reviewer", label: `release gate ${"x".repeat(200)}` });
		const second = buildControlEvent({ to: "needs_attention", runId: "run-1", agent: "reviewer", label: "security gate" });
		const firstMessage = formatControlNoticeMessage(first);
		const nudge = firstMessage.match(/message:("(?:[^"\\]|\\.)*")/)?.[1];
		assert.ok(nudge);
		assert.ok((JSON.parse(nudge) as string).length <= 160);
		assert.notEqual(controlNotificationKey(first), controlNotificationKey(second));
	});

	it("formats supervisor-request notices with pending-channel guidance", () => {
		const event = buildControlEvent({
			to: "needs_attention",
			runId: "78f659a3",
			agent: "worker",
			reason: "supervisor_request",
			currentTool: "contact_supervisor",
		});

		const message = formatControlNoticeMessage(event, "subagent-worker-78f659a3");

		assert.match(message, /Supervisor request: reply to the pending request/);
		assert.match(message, /subagent_status lists no child question/);
		assert.match(message, /intercom pending/);
	});

	it("formats active-long-running notices as informational", () => {
		const event = buildControlEvent({
			type: "active_long_running",
			to: "active_long_running",
			runId: "78f659a3",
			agent: "worker",
			turns: 15,
			tokens: 160000,
			toolCount: 42,
			currentTool: "edit",
			currentPath: "src/runs/background/async-status.ts",
			reason: "turn_threshold",
		});

		const message = formatControlNoticeMessage(event, "subagent-worker-78f659a3-1");

		assert.match(message, /Subagent active but long-running: worker/);
		assert.match(message, /Inspect status/);
		assert.match(message, /steer for a top-level live async child, routed resume for a live nested child/);
		assert.match(message, /Top-level live async nudge: subagent_steer\(\{id:"78f659a3", message:"Check tool edit at path src\/runs\/background\/async-status\.ts/);
		assert.match(message, /Routed live nested nudge: subagent_resume\(\{id:"78f659a3", message:"Check tool edit at path src\/runs\/background\/async-status\.ts/);
		assert.match(message, /15 turns/);
		assert.match(message, /160000 tokens/);
		assert.match(message, /path src\/runs\/background\/async-status\.ts/);
		assert.doesNotMatch(message, /Subagent needs attention/);
	});

	it("formats intercom notifications with the same control commands", () => {
		const event = buildControlEvent({ to: "needs_attention", runId: "78f659a3", agent: "worker" });

		const message = formatControlIntercomMessage(event, "subagent-worker-78f659a3");

		assert.match(message, /worker needs attention in run 78f659a3/);
		assert.match(message, /Top-level live async nudge: subagent_steer\(\{id:"78f659a3", message:"What are you blocked on\?/);
		assert.match(message, /Routed live nested nudge: subagent_resume\(\{id:"78f659a3", message:"What are you blocked on\?/);
	});

	it("dedupes notifications once per child target and attention state", () => {
		const event = buildControlEvent({ to: "needs_attention", runId: "run-1", agent: "worker", index: 0 });
		const seen = new Set<string>();

		assert.match(controlNotificationKey(event, "subagent-worker-run-1-1"), /^subagent-worker-run-1-1:needs_attention:idle:[a-f0-9]{8}$/);
		assert.equal(claimControlNotification(resolveControlConfig(), event, seen, "subagent-worker-run-1-1"), true);
		assert.equal(claimControlNotification(resolveControlConfig(), event, seen, "subagent-worker-run-1-1"), false);

		const terminalEvent = buildControlEvent({
			to: "needs_attention",
			runId: "run-1",
			agent: "worker",
			index: 0,
			message: "worker needs attention",
			reason: "tool_failures",
		});
		assert.equal(claimControlNotification(resolveControlConfig(), terminalEvent, seen, "subagent-worker-run-1-1"), true);
	});
});
