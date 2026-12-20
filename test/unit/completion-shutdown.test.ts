import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
const tick = () => sleep(5);
import registerNotify, { PENDING_NOTICE_ENTRY, unreplayedPendingNotices } from "../../src/runs/background/notify.ts";

type Entry = { type: string; id?: string; customType?: string; content?: unknown; data?: unknown };

// One session file shared by successive Pi processes. `appended` false is a busy parent:
// Pi queues the notice as a steer, which it drops if the process ends before starting it.
// `abandoned` holds entries on another branch of the session tree: in the file, but not on the active branch.
function session() {
	const id = randomUUID();
	const entries: Entry[] = [];
	const abandoned: Entry[] = [];
	return { entries, abandoned, manager: () => ({ getSessionId: () => id, getEntries: () => [...entries, ...abandoned], getBranch: () => entries }) };
}

// A reload keeps Pi's session manager object; a new process creates a new one. "throws" is a Pi that refuses the send.
function processOn(file: ReturnType<typeof session>, appended: boolean | "throws" = false, manager = file.manager()) {
	const sent: Array<{ message: any; options: any }> = [];
	const notifier = registerNotify({
		events: { on: () => () => {} }, isHeld: () => false, on: () => () => {},
		sendMessage(message: any, options: any) {
			if (appended === "throws") throw new Error("extension context is stale");
			sent.push({ message, options });
			if (appended) file.entries.push({ type: "custom_message", id: randomUUID(), customType: message.customType, content: message.content });
			return appended;
		},
		appendEntry(customType: string, data: unknown) { file.entries.push({ type: "custom", id: randomUUID(), customType, data }); },
	} as never, { currentSessionId: manager.getSessionId(), completionOwnerId: randomUUID() }, { batchConfig: { enabled: false }, ownership: { owns: () => true, claimedSessionIds: () => [] } });
	return {
		notifier, sent, manager,
		bind: () => notifier.bindSession(manager),
		deliver: (runId = randomUUID()) => notifier.deliver({
			id: runId, runId, sessionId: manager.getSessionId(), completionOwnerId: "owner",
			success: true, agent: "worker", summary: "Saved report ready.",
		}),
		quit() { notifier.sessionShutdown("quit"); notifier.dispose(); },
	};
}

it("resends a notice whose wake Pi never started when the next process opens the session", async () => {
	const file = session();
	const runId = randomUUID();
	const first = processOn(file);
	first.bind();
	assert.equal(await first.deliver(runId), true);
	assert.equal(first.sent[0]!.options.triggerTurn, true);
	first.quit();
	assert.equal(unreplayedPendingNotices(file.manager()).length, 1, "shutdown records the unstarted notice in the session");

	const second = processOn(file, true);
	second.bind();
	assert.equal(second.sent.length, 0, "the resend waits until session_start has returned");
	await tick();
	try {
		assert.equal(second.sent.length, 1, "the next process resends it");
		assert.equal(second.sent[0]!.options.triggerTurn, true);
		assert.equal(second.sent[0]!.message.content, first.sent[0]!.message.content);
		assert.deepEqual(second.sent[0]!.message.details, first.sent[0]!.message.details);
		assert.equal(second.sent[0]!.message.details.runs[0].runId, runId);
		assert.equal(unreplayedPendingNotices(file.manager()).length, 0);
	} finally {
		second.quit();
	}
	const third = processOn(file, true);
	third.bind();
	await tick();
	try {
		assert.equal(third.sent.length, 0, "a notice already in the session is not sent again");
	} finally {
		third.quit();
	}
});

it("resends a pending notice that only another branch of the session carries", async () => {
	const file = session();
	const first = processOn(file);
	first.bind();
	await first.deliver();
	first.quit();
	file.abandoned.push({ type: "custom_message", customType: "subagent-notify", content: first.sent[0]!.message.content });
	const second = processOn(file, true);
	second.bind();
	await tick();
	try {
		assert.equal(second.sent.length, 1, "a resend on an abandoned branch does not cancel the active branch's notice");
	} finally {
		second.quit();
	}
});

it("leaves nothing to resend for a notice Pi started or an idle parent appended", async () => {
	const started = session();
	const busy = processOn(started);
	busy.bind();
	await busy.deliver();
	const { message } = busy.sent[0]!;
	busy.notifier.messageStarted({ ...message, role: "custom" });
	// Pi appends the notice when its message ends.
	started.entries.push({ type: "custom_message", customType: message.customType, content: message.content });
	busy.quit();
	assert.equal(unreplayedPendingNotices(started.manager()).length, 0);

	const idle = session();
	const host = processOn(idle, true);
	host.bind();
	await host.deliver();
	host.quit();
	assert.equal(idle.entries.filter((entry) => entry.customType === PENDING_NOTICE_ENTRY).length, 0);
});

it("keeps a queued notice through reload and records it when the session later quits", async () => {
	const file = session();
	const first = processOn(file);
	first.bind();
	await first.deliver();
	first.notifier.sessionShutdown("reload");
	first.notifier.dispose();
	const reloaded = processOn(file, false, first.manager);
	reloaded.bind();
	await tick();
	assert.equal(reloaded.sent.length, 0, "reload does not resend");
	reloaded.quit();
	const [pending] = unreplayedPendingNotices(file.manager());
	assert.equal(pending?.message.content, first.sent[0]!.message.content);
	assert.deepEqual(pending?.message.details, first.sent[0]!.message.details);
});

it("resends a notice Pi only queued when the Pi process that queued it crashed", async () => {
	const file = session();
	const first = processOn(file);
	first.bind();
	assert.equal(await first.deliver(), true);
	// A crash: no session_shutdown, and Pi's queue ends with the process.
	const second = processOn(file, true);
	second.bind();
	await tick();
	try {
		assert.equal(second.sent.length, 1);
		assert.equal(second.sent[0]!.message.content, first.sent[0]!.message.content);
	} finally {
		second.quit();
	}
});

it("lets only one of two windows opening the session together resend a saved notice", async () => {
	for (const ending of ["quit", "crash"] as const) {
		const file = session();
		const first = processOn(file);
		first.bind();
		await first.deliver();
		// A crash runs no shutdown and leaves only the entry recorded when Pi queued the wake.
		if (ending === "quit") first.quit();
		const windows = [processOn(file, true), processOn(file, true)];
		// Both windows read the session before either one's resend runs.
		for (const window of windows) window.bind();
		await tick();
		try {
			assert.deepEqual(windows.flatMap(({ sent }) => sent.map(({ message }) => message.content)), [first.sent[0]!.message.content], ending);
		} finally {
			for (const window of windows) window.quit();
		}
	}
});

it("leaves a saved notice for the next window when a window's resend fails", async () => {
	const file = session();
	const first = processOn(file);
	first.bind();
	await first.deliver();
	first.quit();
	const failing = processOn(file, "throws");
	failing.bind();
	await tick();
	const next = processOn(file, true);
	next.bind();
	await tick();
	try {
		assert.deepEqual(next.sent.map(({ message }) => message.content), [first.sent[0]!.message.content], "the failing window, still open, does not keep the notice");
	} finally {
		failing.quit();
		next.quit();
	}
});

it("leaves a recorded notice to the live Pi process that still queues it", async () => {
	const file = session();
	const sessionId = file.manager().getSessionId();
	const notice = (content: string, pid: number) => ({ type: "custom", id: randomUUID(), customType: PENDING_NOTICE_ENTRY, data: { message: { customType: "subagent-notify", content, display: true, details: { runs: [] } }, owner: { pid }, sessionId } });
	file.entries.push(notice("queued by a live window", process.ppid), notice("queued by an exited window", spawnSync(process.execPath, ["-e", ""]).pid));
	const opened = processOn(file, true);
	opened.bind();
	await tick();
	try {
		assert.deepEqual(opened.sent.map(({ message }) => message.content), ["queued by an exited window"]);
	} finally {
		opened.quit();
	}
});

it("does not resend a started notice into a fork or a tree branch cut between its queueing and its start", async () => {
	const file = session();
	const busy = processOn(file);
	busy.bind();
	await busy.deliver();
	const { message } = busy.sent[0]!;
	// A user steer is delivered before the queued notice, which then starts and is appended.
	file.entries.push({ type: "message", content: "user steer" });
	busy.notifier.messageStarted({ ...message, role: "custom" });
	file.entries.push({ type: "custom_message", customType: message.customType, content: message.content });
	busy.quit();
	const steer = file.entries.findIndex((entry) => entry.content === "user steer");
	// /fork at the steer copies the branch before it into a new session; /tree to it leaves the rest on another branch.
	const fork = session();
	fork.entries.push(...file.entries.slice(0, steer));
	file.abandoned.push(...file.entries.splice(steer));
	const opened = [processOn(fork, true), processOn(file, true)];
	for (const host of opened) host.bind();
	await tick();
	try {
		assert.deepEqual(opened.map((host) => host.sent.length), [0, 0]);
	} finally {
		for (const host of opened) host.quit();
	}
});

it("resends a recorded notice when a reload lands before the resend ran, and only once", async () => {
	const file = session();
	const first = processOn(file);
	first.bind();
	await first.deliver();
	first.quit();
	const second = processOn(file, true);
	second.bind();
	second.notifier.sessionShutdown("reload");
	second.notifier.dispose();
	const reloaded = processOn(file, true, second.manager);
	reloaded.bind();
	await tick();
	assert.equal(second.sent.length, 0);
	assert.deepEqual(reloaded.sent.map(({ message }) => message.content), [first.sent[0]!.message.content]);
	reloaded.notifier.sessionShutdown("reload");
	reloaded.notifier.dispose();
	const again = processOn(file, true, second.manager);
	again.bind();
	await tick();
	try {
		assert.equal(again.sent.length, 0, "a later reload does not resend it");
	} finally {
		again.quit();
	}
});
