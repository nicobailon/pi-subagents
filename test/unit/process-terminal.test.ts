import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { ACTIVE_RUN_INDEX_DIR, updateActiveRunIndex } from "../../src/runs/background/active-run-index.ts";
import {
	finalizeProcessTerminal,
	initializeProcessTerminal,
	processTerminalPath,
	readProcessTerminal,
	sanitizeProcessTerminal,
	unobservedRunnerExitPath,
	writeProcessTerminalCandidate,
} from "../../src/runs/background/process-terminal.ts";
import { acquireSessionLease } from "../../src/runs/shared/session-lease.ts";

test("process-terminal proof requires the matching runner instance and writer close records", () => {
	const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-terminal-"));
	try {
		writeProcessTerminalCandidate(asyncDir, {
			version: 1,
			runId: "run-1",
			runnerProcessInstanceId: "runner-1",
			expectedWriters: { "0": 1 },
			writers: {
				"0": [{
					processInstanceId: "writer-1",
					kind: "pi-writer",
					attempt: 0,
					closeObservedAt: 10,
					exitCode: 0,
					signal: null,
					processTree: { state: "observed", mechanism: "posix-process-group", processGroupId: 123, verifiedAt: 11 },
				}],
			},
		});
		fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ runId: "run-1", state: "complete", lifecycleArtifactVersion: 3, steps: [{ agent: "worker", status: "complete" }] }));
		fs.writeFileSync(path.join(asyncDir, "events.jsonl"), "");

		const mismatch = finalizeProcessTerminal(asyncDir, "run-1", {
			processInstanceId: "runner-2",
			closeObservedAt: 20,
			exitCode: 0,
			signal: null,
		});
		assert.equal(mismatch.state, "unknown");
		assert.equal(mismatch.reason, "runner-instance-mismatch");

		fs.rmSync(processTerminalPath(asyncDir), { force: true });
		const observed = finalizeProcessTerminal(asyncDir, "run-1", {
			processInstanceId: "runner-1",
			closeObservedAt: 30,
			exitCode: 0,
			signal: null,
		});
		assert.equal(observed.state, "observed");
		assert.equal(observed.instances?.length, 2);
		assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8")).processTerminal.state, "observed");
	} finally {
		fs.rmSync(asyncDir, { recursive: true, force: true });
	}
});

test("startup process-terminal candidate does not certify unobserved writers", () => {
	const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-terminal-startup-"));
	try {
		initializeProcessTerminal(asyncDir, "run-startup", "runner-startup");
		fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ runId: "run-startup", state: "running", lifecycleArtifactVersion: 3, steps: [{ agent: "worker", status: "running" }] }));
		fs.writeFileSync(path.join(asyncDir, "events.jsonl"), "");

		const proof = finalizeProcessTerminal(asyncDir, "run-startup", {
			processInstanceId: "runner-startup",
			closeObservedAt: 20,
			exitCode: 1,
			signal: null,
		});

		assert.equal(proof.state, "unknown");
		assert.equal(proof.reason, "writer-close-unverified");
	} finally {
		fs.rmSync(asyncDir, { recursive: true, force: true });
	}
});

test("process-terminal rejects missing writer close evidence", () => {
	const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-terminal-"));
	try {
		writeProcessTerminalCandidate(asyncDir, {
			version: 1,
			runId: "run-missing-writer",
			runnerProcessInstanceId: "runner-missing-writer",
			expectedWriters: { "0": 1 },
			writers: { "0": [] },
		});
		fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ runId: "run-missing-writer", state: "complete", lifecycleArtifactVersion: 3, steps: [{ agent: "worker", status: "complete" }] }));
		fs.writeFileSync(path.join(asyncDir, "events.jsonl"), "");
		const proof = finalizeProcessTerminal(asyncDir, "run-missing-writer", {
			processInstanceId: "runner-missing-writer",
			closeObservedAt: 40,
			exitCode: 1,
			signal: null,
		});
		assert.equal(proof.state, "unknown");
		assert.equal(proof.reason, "writer-close-unverified");
	} finally {
		fs.rmSync(asyncDir, { recursive: true, force: true });
	}
});

test("process-terminal fails closed when process-tree verification is unknown", () => {
	const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-terminal-"));
	try {
		writeProcessTerminalCandidate(asyncDir, {
			version: 1,
			runId: "run-tree-unknown",
			runnerProcessInstanceId: "runner-tree-unknown",
			expectedWriters: { "0": 1 },
			writers: {
				"0": [{
					processInstanceId: "writer-tree-unknown",
					kind: "pi-writer",
					attempt: 0,
					closeObservedAt: 10,
					exitCode: 1,
					signal: "SIGKILL",
					processTree: { state: "unknown", reason: "verification-failed", diagnostic: "still live" },
				}],
			},
		});
		fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ runId: "run-tree-unknown", state: "failed", lifecycleArtifactVersion: 3, steps: [{ agent: "worker", status: "failed" }] }));
		fs.writeFileSync(path.join(asyncDir, "events.jsonl"), "");
		updateActiveRunIndex(asyncDir, "running");
		const markerPath = path.join(path.dirname(asyncDir), ACTIVE_RUN_INDEX_DIR, path.basename(asyncDir));
		const proof = finalizeProcessTerminal(asyncDir, "run-tree-unknown", {
			processInstanceId: "runner-tree-unknown",
			closeObservedAt: 20,
			exitCode: 1,
			signal: null,
		});
		assert.equal(proof.state, "unknown");
		assert.equal(proof.reason, "process-tree-unverified");
		assert.equal(fs.existsSync(markerPath), true);
		fs.rmSync(processTerminalPath(asyncDir), { force: true });
		const candidatePath = path.join(asyncDir, "process-terminal-candidate.json");
		const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf-8"));
		candidate.writers["0"][0].processTree = { state: "observed", mechanism: "posix-process-group", processGroupId: 126, verifiedAt: 21 };
		fs.writeFileSync(candidatePath, JSON.stringify(candidate));
		const observed = finalizeProcessTerminal(asyncDir, "run-tree-unknown", {
			processInstanceId: "runner-tree-unknown",
			closeObservedAt: 30,
			exitCode: 1,
			signal: null,
		});
		assert.equal(observed.state, "observed");
		assert.equal(fs.existsSync(markerPath), false);
	} finally {
		fs.rmSync(asyncDir, { recursive: true, force: true });
	}
});

test("malformed process-terminal sidecars project unknown instead of throwing", () => {
	const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-terminal-"));
	try {
		fs.writeFileSync(processTerminalPath(asyncDir), JSON.stringify({ version: 1, state: "bogus" }));
		const proof = readProcessTerminal(asyncDir, { runId: "malformed-run", runnerProcessInstanceId: "malformed-runner" });
		assert.equal(proof?.state, "unknown");
		assert.equal(proof?.reason, "proof-write-failed");
		assert.match(proof?.diagnostic ?? "", /Invalid process-terminal proof/);
		fs.writeFileSync(path.join(asyncDir, "events.jsonl"), "");
		const finalized = finalizeProcessTerminal(asyncDir, "malformed-run", {
			processInstanceId: "malformed-runner",
			closeObservedAt: 10,
			exitCode: 1,
			signal: null,
		});
		assert.equal(finalized.state, "unknown");
	} finally {
		fs.rmSync(asyncDir, { recursive: true, force: true });
	}
});

test("process-terminal preserves stopped non-resumability and requires lease release acknowledgement", () => {
	const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-terminal-"));
	try {
		writeProcessTerminalCandidate(asyncDir, {
			version: 1,
			runId: "stopped-run",
			runnerProcessInstanceId: "stopped-runner",
			expectedWriters: { "0": 1 },
			writers: {
				"0": [{ processInstanceId: "stopped-writer", kind: "pi-writer", attempt: 0, closeObservedAt: 10, exitCode: 0, signal: null, processTree: { state: "observed", mechanism: "posix-process-group", processGroupId: 124, verifiedAt: 11 } }],
			},
			revivalLeaseToken: "lease-token",
			revivalLeaseReleaseAcknowledged: false,
		});
		fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ runId: "stopped-run", state: "stopped", lifecycleArtifactVersion: 3, steps: [{ agent: "worker", status: "stopped" }] }));
		fs.writeFileSync(path.join(asyncDir, "events.jsonl"), "");
		const unverified = finalizeProcessTerminal(asyncDir, "stopped-run", { processInstanceId: "stopped-runner", closeObservedAt: 20, exitCode: 0, signal: null });
		assert.equal(unverified.state, "unknown");
		assert.equal(unverified.reason, "canonical-session-release-unverified");

		fs.rmSync(processTerminalPath(asyncDir), { force: true });
		const candidatePath = path.join(asyncDir, "process-terminal-candidate.json");
		const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
		candidate.revivalLeaseReleaseAcknowledged = true;
		delete candidate.revivalLeaseToken;
		fs.writeFileSync(candidatePath, JSON.stringify(candidate));
		const observed = finalizeProcessTerminal(asyncDir, "stopped-run", { processInstanceId: "stopped-runner", closeObservedAt: 30, exitCode: 0, signal: null });
		assert.equal(observed.state, "observed");
		assert.equal(observed.resumeDisposition, "non-resumable");
	} finally {
		fs.rmSync(asyncDir, { recursive: true, force: true });
	}
});


test("process-terminal observes a revival that released its lease even when the next resume already holds it", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-terminal-lease-"));
	const asyncDir = path.join(root, "revival");
	const sessionFile = path.join(root, "session.jsonl");
	fs.mkdirSync(asyncDir);
	fs.writeFileSync(sessionFile, "");
	const finalizeWithSuccessor = (released: boolean) => {
		const own = acquireSessionLease({ sessionFile, runId: "revival", sourceRunId: "first-run" });
		writeProcessTerminalCandidate(asyncDir, {
			version: 1, runId: "revival", runnerProcessInstanceId: "revival-runner", expectedWriters: { "0": 0 }, writers: { "0": [] },
			sessionFile, revivalLeaseToken: own.owner.token, revivalLeaseReleaseAcknowledged: released,
		});
		if (released) own.release();
		const successor = released ? acquireSessionLease({ sessionFile, runId: "next-resume", sourceRunId: "revival" }) : own;
		try {
			fs.rmSync(processTerminalPath(asyncDir), { force: true });
			return finalizeProcessTerminal(asyncDir, "revival", { processInstanceId: "revival-runner", closeObservedAt: 20, exitCode: 0, signal: null });
		} finally {
			successor.release();
		}
	};
	try {
		fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ runId: "revival", state: "complete", lifecycleArtifactVersion: 3, steps: [{ agent: "worker", status: "complete" }] }));
		fs.writeFileSync(path.join(asyncDir, "events.jsonl"), "");
		const ownLeaseHeld = finalizeWithSuccessor(false);
		assert.equal(ownLeaseHeld.state, "unknown");
		assert.equal(ownLeaseHeld.reason, "canonical-session-lease-active");
		const successorHolds = finalizeWithSuccessor(true);
		assert.equal(successorHolds.state, "observed");
		assert.equal(successorHolds.resumeDisposition, "resumable");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("process-terminal rejects cross-run observed sidecars and inconsistent expected writer maps", () => {
	const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-terminal-"));
	try {
		fs.writeFileSync(processTerminalPath(asyncDir), JSON.stringify({
			version: 1,
			state: "observed",
			runId: "wrong-run",
			runnerProcessInstanceId: "runner-1",
			observedAt: 10,
			instances: [{ processInstanceId: "runner-1", kind: "runner", closeObservedAt: 10, exitCode: 0, signal: null }],
		}));
		const crossRun = finalizeProcessTerminal(asyncDir, "actual-run", { processInstanceId: "runner-1", closeObservedAt: 20, exitCode: 0, signal: null });
		assert.equal(crossRun.state, "unknown");
		assert.equal(crossRun.reason, "proof-write-failed");
		assert.match(crossRun.diagnostic ?? "", /wrong-run|expected/);

		fs.rmSync(processTerminalPath(asyncDir), { force: true });
		writeProcessTerminalCandidate(asyncDir, {
			version: 1,
			runId: "actual-run",
			runnerProcessInstanceId: "runner-1",
			expectedWriters: { "0": 0 },
			writers: {
				"0": [{ processInstanceId: "unexpected-writer", kind: "pi-writer", attempt: 0, closeObservedAt: 10, exitCode: 0, signal: null, processTree: { state: "observed", mechanism: "posix-process-group", processGroupId: 125, verifiedAt: 11 } }],
			},
		});
		fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ runId: "actual-run", state: "complete", lifecycleArtifactVersion: 3, steps: [{ agent: "worker", status: "complete" }] }));
		fs.writeFileSync(path.join(asyncDir, "events.jsonl"), "");
		const inconsistent = finalizeProcessTerminal(asyncDir, "actual-run", { processInstanceId: "runner-1", closeObservedAt: 30, exitCode: 0, signal: null });
		assert.equal(inconsistent.state, "unknown");
		assert.equal(inconsistent.reason, "writer-close-unverified");
	} finally {
		fs.rmSync(asyncDir, { recursive: true, force: true });
	}
});

test("process-terminal sanitizes malformed status fallback proofs", () => {
	const malformed = readProcessTerminal("/no/such/dir", { runId: "run-fallback", runnerProcessInstanceId: "runner-fallback" });
	assert.equal(malformed, undefined);
	const sanitized = sanitizeProcessTerminal({ version: 1, state: "bogus", runId: "run-fallback", runnerProcessInstanceId: "runner-fallback" }, { runId: "run-fallback", runnerProcessInstanceId: "runner-fallback" }, "status.json");
	assert.equal(sanitized?.state, "unknown");
	assert.equal(sanitized?.reason, "proof-write-failed");
});

test("process-terminal reports unknown when the runner candidate is unavailable", () => {
	const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-terminal-"));
	try {
		const proof = finalizeProcessTerminal(asyncDir, "run-2", {
			processInstanceId: "runner-2",
			closeObservedAt: 40,
			exitCode: 1,
			signal: null,
		});
		assert.deepEqual(proof, {
			version: 1,
			state: "unknown",
			runId: "run-2",
			runnerProcessInstanceId: "runner-2",
			reason: "runner-candidate-missing",
			instances: [{ kind: "runner", processInstanceId: "runner-2", closeObservedAt: 40, exitCode: 1, signal: null }],
		});
	} finally {
		fs.rmSync(asyncDir, { recursive: true, force: true });
	}
});

test("process-terminal adds the observed runner exit to a sticky runner-published unknown proof", () => {
	const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-terminal-"));
	try {
		const sticky = { version: 1, state: "unknown", runId: "run-3", runnerProcessInstanceId: "runner-3", reason: "process-tree-unverified", diagnostic: "Worktree setup settlement unknown" };
		fs.writeFileSync(path.join(asyncDir, "process-terminal.json"), JSON.stringify(sticky));
		const exit = { processInstanceId: "runner-3", closeObservedAt: 50, exitCode: null, signal: "SIGKILL" };
		const expected = { ...sticky, instances: [{ kind: "runner", ...exit }] };

		assert.deepEqual(finalizeProcessTerminal(asyncDir, "run-3", exit), expected);
		assert.deepEqual(readProcessTerminal(asyncDir, { runId: "run-3", runnerProcessInstanceId: "runner-3" }), expected);
	} finally {
		fs.rmSync(asyncDir, { recursive: true, force: true });
	}
});

test("process-terminal shows an unobserved runner exit only for the pending proof's own runner", () => {
	const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-terminal-"));
	try {
		initializeProcessTerminal(asyncDir, "run-4", "runner-4");
		const unobserved = (runnerProcessInstanceId: string) => fs.writeFileSync(unobservedRunnerExitPath(asyncDir), JSON.stringify({ version: 1, state: "unknown", runId: "run-4", runnerProcessInstanceId, reason: "observer-unavailable" }));

		unobserved("runner-earlier");
		assert.equal(readProcessTerminal(asyncDir)?.state, "pending");

		unobserved("runner-4");
		assert.equal(readProcessTerminal(asyncDir)?.reason, "observer-unavailable");

		fs.writeFileSync(unobservedRunnerExitPath(asyncDir), "{");
		assert.equal(readProcessTerminal(asyncDir)?.reason, "proof-write-failed");
	} finally {
		fs.rmSync(asyncDir, { recursive: true, force: true });
	}
});
