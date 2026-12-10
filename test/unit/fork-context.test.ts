import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { canPreferFork, canPreferForkFromSnapshot, createForkContextResolver, resolveSubagentContext } from "../../src/shared/fork-context.ts";

function writeMinimalSessionFile(filePath: string, id = "session"): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, `{"type":"session","version":1,"id":"${id}","timestamp":"2026-04-16T00:00:00.000Z","cwd":"/tmp"}\n`, "utf-8");
}

function writeSessionJsonl(filePath: string, entries: unknown[]): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf-8");
}

type Entry = { type: string; id: string; [key: string]: unknown };
const user: Entry = { type: "message", id: "user", message: { role: "user", content: "prompt" } };
const calls = (id: string, ...callIds: string[]): Entry => ({ type: "message", id, message: { role: "assistant", content: callIds.map((callId) => ({ type: "toolCall", id: callId, name: "subagent", arguments: {} })) } });
const result = (callId: string): Entry => ({ type: "message", id: `result-${callId}`, message: { role: "toolResult", toolCallId: callId, content: [] } });
const ids = (entries: Entry[]) => entries.map(({ id }) => id);

/** Forks a parent whose branch holds `entries` and returns the entries the fork session was written with. */
function forkedEntries(entries: Entry[], { persistedByResolver = false } = {}): Entry[] {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-tail-"));
	try {
		const parentSessionFile = path.join(tempDir, "parent.jsonl");
		const childSessionFile = path.join(tempDir, "child.jsonl");
		writeMinimalSessionFile(parentSessionFile, "parent");
		const header = { type: "session", version: 1, id: "child", timestamp: "2026-12-06T00:00:00.000Z", cwd: "/tmp", parentSession: parentSessionFile };
		if (!persistedByResolver) writeSessionJsonl(childSessionFile, [header, ...entries]);
		createForkContextResolver({ getSessionFile: () => parentSessionFile, getLeafId: () => entries.at(-1)!.id }, "fork", {
			runDirName: () => "child-run",
			openSession: () => ({ createBranchedSession: () => childSessionFile, getHeader: () => header, getEntries: () => [...entries] }),
		}).sessionFileForIndex(0);
		return fs.readFileSync(childSessionFile, "utf-8").trim().split("\n").slice(1).map((line) => JSON.parse(line));
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
}

describe("resolveSubagentContext", () => {
	it("defaults to fresh", () => {
		assert.equal(resolveSubagentContext(undefined), "fresh");
		assert.equal(resolveSubagentContext("anything"), "fresh");
	});

	it("accepts fork", () => {
		assert.equal(resolveSubagentContext("fork"), "fork");
	});
});

describe("canPreferFork", () => {
	it("requires a persisted session file and a current leaf", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-prefer-fork-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			assert.equal(canPreferFork({
				getSessionFile: () => undefined,
				getLeafId: () => "leaf-123",
			}), false);
			assert.equal(canPreferFork({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "leaf-123",
			}), false);
			writeMinimalSessionFile(parentSessionFile, "parent");
			assert.equal(canPreferFork({
				getSessionFile: () => parentSessionFile,
			}), false);
			assert.equal(canPreferFork({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => null,
			}), false);
			assert.equal(canPreferFork({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "leaf-123",
			}), true);
			assert.equal(canPreferForkFromSnapshot({
				parentSessionFile,
				leafId: "leaf-123",
			}), true);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

describe("createForkContextResolver", () => {
	it("fresh mode never calls createBranchedSession", () => {
		let calls = 0;
		const resolver = createForkContextResolver({
			getSessionFile: () => "/tmp/parent.jsonl",
			getLeafId: () => "leaf-123",
		}, "fresh", {
			runDirName: () => "child-run",
			openSession: () => ({
				createBranchedSession: () => {
					calls++;
					return "/tmp/child.jsonl";
				},
			}),
		});

		assert.equal(resolver.sessionFileForIndex(0), undefined);
		assert.equal(calls, 0);
	});

	it("fails fast when parent session file is missing", () => {
		assert.throws(
			() => createForkContextResolver({
				getSessionFile: () => undefined,
				getLeafId: () => "leaf-123",
			}, "fork", { runDirName: () => "child-run", openSession: () => ({ createBranchedSession: () => "/tmp/child.jsonl" }) }),
			/Forked subagent context requires a persisted parent session\./,
		);
	});

	it("fails fast when leaf id is missing", () => {
		assert.throws(
			() => createForkContextResolver({
				getSessionFile: () => "/tmp/parent.jsonl",
				getLeafId: () => null,
			}, "fork", { runDirName: () => "child-run", openSession: () => ({ createBranchedSession: () => "/tmp/child.jsonl" }) }),
			/Forked subagent context requires a current leaf to fork from\./,
		);
	});

	it("opens a throwaway manager from the persisted parent session file", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-open-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			const openedPaths: string[] = [];
			const seenLeafIds: string[] = [];
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "leaf-xyz",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: (sessionFile: string) => {
					openedPaths.push(sessionFile);
					return {
						createBranchedSession: (leafId: string) => {
							seenLeafIds.push(leafId);
							const childSessionFile = path.join(tempDir, `child-${seenLeafIds.length}.jsonl`);
							writeMinimalSessionFile(childSessionFile, `child-${seenLeafIds.length}`);
							return childSessionFile;
						},
					};
				},
			});

			resolver.sessionFileForIndex(0);
			resolver.sessionFileForIndex(1);
			resolver.sessionFileForIndex(2);

			assert.deepEqual(openedPaths, [parentSessionFile, parentSessionFile, parentSessionFile]);
			assert.deepEqual(seenLeafIds, ["leaf-xyz", "leaf-xyz", "leaf-xyz"]);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("creates forked sessions through the default package opener", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-default-"));
		try {
			const sessionDir = path.join(tempDir, "sessions");
			const parent = SessionManager.create(tempDir, sessionDir);
			parent.appendMessage({ role: "user", content: "parent prompt" });
			parent.appendMessage({ role: "assistant", content: "parent response" });
			const parentSessionFile = parent.getSessionFile();
			const leafId = parent.getLeafId();

			assert.ok(parentSessionFile);
			assert.ok(leafId);

			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => leafId,
				getSessionDir: () => sessionDir,
			}, "fork", { runDirName: () => "child-run" });

			const childSessionFile = resolver.sessionFileForIndex(0);
			assert.ok(childSessionFile);
			assert.notEqual(childSessionFile, parentSessionFile);
			assert.equal(fs.existsSync(childSessionFile), true);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("nests forked sessions under a per-parent directory so pi -c never picks them", () => {
		// Regression test: fork files used to be created as top-level siblings of
		// the parent session. Pi's findMostRecentSession (`pi -c`) scans that
		// directory non-recursively and picks the largest-mtime *.jsonl, so a
		// still-running forked subagent out-writes the idle parent and the next
		// `pi -c` resumed the subagent instead of the conversation the user left.
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-nested-"));
		try {
			const sessionDir = path.join(tempDir, "sessions");
			const parent = SessionManager.create(tempDir, sessionDir);
			parent.appendMessage({ role: "user", content: "parent prompt" });
			parent.appendMessage({ role: "assistant", content: "parent response" });
			const parentSessionFile = parent.getSessionFile();
			const leafId = parent.getLeafId();

			assert.ok(parentSessionFile);
			assert.ok(leafId);

			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => leafId,
				getSessionDir: () => sessionDir,
			}, "fork", { runDirName: () => "child-run-id" });

			const childSessionFile = resolver.sessionFileForIndex(0);
			assert.ok(childSessionFile);
			assert.equal(fs.existsSync(childSessionFile), true);

			// The fork is nested under <sessionDir>/<parentBase>/forks/<run id>/, never a
			// top-level sibling of the parent.
			assert.equal(
				path.dirname(childSessionFile),
				path.join(sessionDir, path.basename(parentSessionFile, ".jsonl"), "forks", "child-run-id"),
			);
			// Top-level listing — what pi -c sees — still contains only the parent.
			const topLevel = fs.readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl"));
			assert.deepEqual(topLevel, [path.basename(parentSessionFile)]);
			// The official parentSession header still records the tree relationship.
			const header = JSON.parse(fs.readFileSync(childSessionFile, "utf-8").split("\n")[0]);
			assert.equal(header.parentSession, parentSessionFile);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("fails clearly when the parent session file is missing", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-user-only-"));
		try {
			const sessionDir = path.join(tempDir, "sessions");
			const parent = SessionManager.create(tempDir, sessionDir);
			parent.appendMessage({ role: "user", content: "first turn prompt" });
			const parentSessionFile = parent.getSessionFile();
			const leafId = parent.getLeafId();

			assert.ok(parentSessionFile);
			assert.ok(leafId);
			// Pi 1.2 persists a user-only parent at once, so remove the file to reach the missing-parent path.
			fs.rmSync(parentSessionFile);

			const resolver = createForkContextResolver(parent, "fork", { runDirName: () => "child-run" });
			assert.throws(
				() => resolver.sessionFileForIndex(0),
				/Failed to create forked subagent session: Parent session file does not exist: .*Pi has not persisted enough history to fork yet\./,
			);
			assert.equal(parent.getSessionFile(), parentSessionFile);
			assert.equal(parent.getLeafId(), leafId);
			assert.equal(fs.existsSync(parentSessionFile), false);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("creates isolated branched sessions per index (parallel and chain compatible)", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-index-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			let count = 0;
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "leaf-abc",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: () => ({
					createBranchedSession: () => {
						count++;
						const childSessionFile = path.join(tempDir, `fork-${count}.jsonl`);
						writeMinimalSessionFile(childSessionFile, `child-${count}`);
						return childSessionFile;
					},
				}),
			});

			const singleSession = resolver.sessionFileForIndex(0);
			const parallelSessions = [resolver.sessionFileForIndex(1), resolver.sessionFileForIndex(2)];
			const chainSessions = [resolver.sessionFileForIndex(3), resolver.sessionFileForIndex(4)];

			assert.equal(singleSession, path.join(tempDir, "fork-1.jsonl"));
			assert.deepEqual(parallelSessions, [path.join(tempDir, "fork-2.jsonl"), path.join(tempDir, "fork-3.jsonl")]);
			assert.deepEqual(chainSessions, [path.join(tempDir, "fork-4.jsonl"), path.join(tempDir, "fork-5.jsonl")]);
			assert.equal(count, 5);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("memoizes per index to keep behavior deterministic", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-memo-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			let calls = 0;
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "leaf-abc",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: () => ({
					createBranchedSession: () => {
						calls++;
						const childSessionFile = path.join(tempDir, `fork-${calls}.jsonl`);
						writeMinimalSessionFile(childSessionFile, `child-${calls}`);
						return childSessionFile;
					},
				}),
			});

			const first = resolver.sessionFileForIndex(7);
			const second = resolver.sessionFileForIndex(7);
			assert.equal(first, second);
			assert.equal(calls, 1);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("persists a forked session when Pi defers writing the branched file", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-deferred-child-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			const childSessionFile = path.join(tempDir, "nested", "child.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			const header = { type: "session", version: 1, id: "child", timestamp: "2026-04-16T00:00:00.000Z", cwd: "/tmp", parentSession: parentSessionFile };
			const entries = [{ type: "message", id: "leaf-abc", parentId: null, timestamp: "2026-04-16T00:00:01.000Z", message: { role: "user", content: "first turn" } }];
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "leaf-abc",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: () => ({
					createBranchedSession: () => childSessionFile,
					getHeader: () => header,
					getEntries: () => entries,
				}),
			});

			assert.equal(resolver.sessionFileForIndex(0), childSessionFile);
			assert.equal(fs.existsSync(childSessionFile), true);
			assert.deepEqual(
				fs.readFileSync(childSessionFile, "utf-8").trim().split("\n").map((line) => JSON.parse(line)),
				[header, ...entries],
			);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps verbatim signed Anthropic thinking blocks so the fork reuses the parent's prompt cache", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-thinking-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			const childSessionFile = path.join(tempDir, "child.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			writeSessionJsonl(childSessionFile, [
				{ type: "session", version: 1, id: "child", timestamp: "2026-04-16T00:00:00.000Z", cwd: "/tmp", parentSession: parentSessionFile },
				{ type: "message", id: "user-1", parentId: null, timestamp: "2026-04-16T00:00:01.000Z", message: { role: "user", content: "prompt" } },
				{ type: "message", id: "assistant-1", parentId: "user-1", timestamp: "2026-04-16T00:00:02.000Z", message: { role: "assistant", provider: "anthropic", api: "anthropic-messages", model: "anthropic/claude-sonnet-4", content: [{ type: "thinking", thinking: "private chain", thinkingSignature: "signed" }, { type: "text", text: "answer" }] } },
			]);
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "assistant-1",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: () => ({
					createBranchedSession: () => childSessionFile,
				}),
			});

			const original = fs.readFileSync(childSessionFile, "utf-8");
			assert.equal(resolver.sessionFileForIndex(0), childSessionFile);
			assert.equal(fs.readFileSync(childSessionFile, "utf-8"), original);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("removes signed Anthropic thinking blocks from context-edit replacements", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-context-edit-thinking-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			const childSessionFile = path.join(tempDir, "child.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			writeSessionJsonl(childSessionFile, [
				{ type: "session", version: 3, id: "child", timestamp: "2026-09-21T00:00:00.000Z", cwd: "/tmp", parentSession: parentSessionFile },
				{ type: "message", id: "assistant-1", parentId: null, timestamp: "2026-09-21T00:00:01.000Z", message: { role: "assistant", provider: "anthropic", api: "anthropic-messages", model: "anthropic/claude-sonnet-4", content: [{ type: "text", text: "original" }] } },
				{ type: "context_edit", id: "edit-1", parentId: "assistant-1", timestamp: "2026-09-21T00:00:02.000Z", targetId: "assistant-1", replacement: { content: [{ type: "thinking", thinking: "private replacement", thinkingSignature: "signed" }, { type: "text", text: "replacement" }] } },
			]);
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "edit-1",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: () => ({ createBranchedSession: () => childSessionFile }),
			});

			assert.equal(resolver.sessionFileForIndex(0), childSessionFile);
			const entries = fs.readFileSync(childSessionFile, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
			assert.deepEqual(entries[2].replacement.content, [{ type: "text", text: "replacement" }]);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("removes signed Anthropic thinking blocks from a fork that will be pruned", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-pruned-thinking-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			const childSessionFile = path.join(tempDir, "child.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			writeSessionJsonl(childSessionFile, [
				{ type: "session", version: 1, id: "child", timestamp: "2026-04-16T00:00:00.000Z", cwd: "/tmp", parentSession: parentSessionFile },
				{ type: "message", id: "assistant-1", parentId: null, timestamp: "2026-04-16T00:00:02.000Z", message: { role: "assistant", provider: "anthropic", api: "anthropic-messages", model: "anthropic/claude-sonnet-4", content: [{ type: "thinking", thinking: "private chain", thinkingSignature: "signed" }, { type: "text", text: "answer" }] } },
			]);
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "assistant-1",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: () => ({ createBranchedSession: () => childSessionFile }),
				pruneSession: async () => {},
			});

			await resolver.prepareSessionForIndex(0);
			const entries = fs.readFileSync(childSessionFile, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
			assert.deepEqual(entries[1].message.content, [{ type: "text", text: "answer" }]);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("allows unsigned thinking blocks in forked sessions", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-unsigned-thinking-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			const childSessionFile = path.join(tempDir, "child.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			writeSessionJsonl(childSessionFile, [
				{ type: "session", version: 1, id: "child", timestamp: "2026-04-16T00:00:00.000Z", cwd: "/tmp", parentSession: parentSessionFile },
				{ type: "message", id: "assistant-1", parentId: null, timestamp: "2026-04-16T00:00:02.000Z", message: { role: "assistant", provider: "anthropic", api: "anthropic-messages", model: "anthropic/claude-sonnet-4", content: [{ type: "thinking", thinking: "summary without provider signature" }, { type: "text", text: "answer" }] } },
			]);
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "assistant-1",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: () => ({
					createBranchedSession: () => childSessionFile,
				}),
			});

			const original = fs.readFileSync(childSessionFile, "utf-8");
			assert.equal(resolver.sessionFileForIndex(0), childSessionFile);
			assert.equal(fs.readFileSync(childSessionFile, "utf-8"), original);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("allows non-Anthropic signed thinking blocks in forked sessions", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-openai-thinking-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			const childSessionFile = path.join(tempDir, "child.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			writeSessionJsonl(childSessionFile, [
				{ type: "session", version: 1, id: "child", timestamp: "2026-04-16T00:00:00.000Z", cwd: "/tmp", parentSession: parentSessionFile },
				{ type: "message", id: "assistant-1", parentId: null, timestamp: "2026-04-16T00:00:02.000Z", message: { role: "assistant", provider: "openai", api: "openai-responses", model: "openai/gpt-5.5", content: [{ type: "thinking", thinking: "reasoning summary", thinkingSignature: "rs_123" }, { type: "text", text: "answer" }] } },
			]);
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "assistant-1",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: () => ({
					createBranchedSession: () => childSessionFile,
				}),
			});

			const original = fs.readFileSync(childSessionFile, "utf-8");
			assert.equal(resolver.sessionFileForIndex(0), childSessionFile);
			assert.equal(fs.readFileSync(childSessionFile, "utf-8"), original);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("removes redacted thinking blocks before fallback-persisting a forked session", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-redacted-thinking-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			const childSessionFile = path.join(tempDir, "child.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			const header = { type: "session", version: 1, id: "child", timestamp: "2026-04-16T00:00:00.000Z", cwd: "/tmp", parentSession: parentSessionFile };
			const entries = [
				{ type: "message", id: "user-1", parentId: null, timestamp: "2026-04-16T00:00:01.000Z", message: { role: "user", content: "prompt" } },
				{ type: "message", id: "assistant-1", parentId: "user-1", timestamp: "2026-04-16T00:00:02.000Z", message: { role: "assistant", content: [{ type: "redacted_thinking", data: "encrypted" }, { type: "text", text: "answer" }] } },
			];
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "assistant-1",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: () => ({
					createBranchedSession: () => childSessionFile,
					getHeader: () => header,
					getEntries: () => entries,
				}),
			});

			assert.equal(resolver.sessionFileForIndex(0), childSessionFile);
			const written = fs.readFileSync(childSessionFile, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
			assert.deepEqual(written[2].message.content, [{ type: "text", text: "answer" }]);
			assert.equal(written.length, 3);
			assert.ok(!written.some((entry: { type: string }) => entry.type === "thinking_level_change"));
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("ends a fork at its last fully answered message", () => {
		assert.deepEqual(ids(forkedEntries([user, calls("read", "call-read"), result("call-read"), calls("launch", "call-live")])), ["user", "read", "result-call-read"]);
		assert.deepEqual(ids(forkedEntries([user, calls("parallel", "call-a", "call-b"), result("call-a")])), ["user"], "a partial result goes with its message");
		assert.deepEqual(ids(forkedEntries([user, calls("parallel", "call-a", "call-b"), { type: "custom_message", id: "notice", customType: "subagent-notify", content: "child finished", display: true }, result("call-a")])), ["user"], "so does a notice between them");
		assert.deepEqual(ids(forkedEntries([user, calls("launch", "call-live"), { type: "label", id: "label", targetId: "launch", label: "launch" }])), ["user"], "and a label after the message");
		assert.deepEqual(ids(forkedEntries([user, calls("launch", "call-live")], { persistedByResolver: true })), ["user"], "when Pi left the branched file to the resolver");
	});

	it("fails clearly when branch extraction returns a missing child file without fallback state", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-missing-child-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			const missingChildSessionFile = path.join(tempDir, "missing-child.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "leaf-abc",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: () => ({
					createBranchedSession: () => missingChildSessionFile,
				}),
			});

			assert.throws(
				() => resolver.sessionFileForIndex(0),
				/Failed to create forked subagent session: Session manager returned a forked session file that does not exist and cannot be persisted by fallback: .*missing-child\.jsonl/,
			);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("does not silently fallback to fresh when branch extraction fails", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-fork-no-path-"));
		try {
			const parentSessionFile = path.join(tempDir, "parent.jsonl");
			writeMinimalSessionFile(parentSessionFile, "parent");
			const resolver = createForkContextResolver({
				getSessionFile: () => parentSessionFile,
				getLeafId: () => "leaf-abc",
			}, "fork", {
				runDirName: () => "child-run",
				openSession: () => ({
					createBranchedSession: () => undefined,
				}),
			});

			assert.throws(
				() => resolver.sessionFileForIndex(0),
				/Failed to create forked subagent session: Session manager did not return a forked session file\./,
			);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
