import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { runSync } from "../../src/runs/foreground/execution.ts";
import { createDefaultChildSessionFactory, setChildSessionFactory } from "../../src/runs/shared/child-session.ts";
import { resolveHostPiPackageRoot } from "../../src/runs/shared/pi-spawn.ts";
import { DIRS } from "../../src/shared/types.ts";
import { makeAgent } from "../support/helpers.ts";

for (const mode of ["wait", "yield"] as const) it(`native coordinator consumes its results via ${mode}`, {
	skip: !process.env.PI_SUBAGENTS_NATIVE_PI_ROOT && "Requires PI_SUBAGENTS_NATIVE_PI_ROOT and native-peer-loader.mjs",
	timeout: 60000,
}, async () => {
	assert.equal(resolveHostPiPackageRoot(), process.env.PI_SUBAGENTS_NATIVE_PI_ROOT, "Wrong Pi SDK. Preload test/support/native-peer-loader.mjs to use the requested host.");
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-nested-wait-"));
	const agentDir = path.join(root, "agent");
	const auditPath = path.join(root, "audit.jsonl");
	const savedEnv = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
	process.env.PI_SUBAGENTS_NATIVE_WAIT_AUDIT = auditPath;
	const extension = fileURLToPath(new URL("../fixtures/native-nested-wait-provider.ts", import.meta.url));
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
	for (const name of ["arm-a", "arm-b", "persona", "coordinator", "asking-leaf"]) {
		fs.writeFileSync(path.join(agentDir, "agents", `${name}.md`), [
			"---", `name: ${name}`, "description: Native nested wait test", `model: nested-wait-fixture/${name}`,
			`tools: ${name === "asking-leaf" ? "read, contact_supervisor" : name === "persona" ? "read" : name === "coordinator" ? "read, subagent, contact_supervisor" : "read, subagent"}`, `extensions: ${extension}`,
			"inheritGlobalContext: false", "inheritProjectContext: false", "inheritSkills: false", "acceptanceRole: read-only", "---", "Complete only the fixture task.",
		].join("\n"));
	}
	const factory = createDefaultChildSessionFactory();
	setChildSessionFactory(factory);
	try {
		const reviewer = makeAgent("reviewer", { model: `nested-wait-fixture/${mode === "wait" ? "reviewer" : "yield-root"}`, tools: ["read", "subagent"], extensions: [extension], inheritGlobalContext: false, inheritProjectContext: false, inheritSkills: false });
		const result = await runSync(root, [reviewer], "reviewer", "Review using the two assigned arms", {
			runId: "native-nested-wait", sessionDir: path.join(root, "sessions"), share: true, maxSubagentDepth: 4,
			timeoutMs: 45000, childSessionFactory: factory,
		});
		assert.equal(result.exitCode, 0, `${result.error}\nAudit: ${fs.readFileSync(auditPath, "utf8")}`);
		const audit = fs.readFileSync(auditPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		if (mode === "yield") {
			assert.equal(result.finalOutput, "CONSUMED_WORKFLOW_EVIDENCE");
			for (const [model, text] of [["coordinator", "CONSUMED_LEAF_EVIDENCE"], ["yield-root", "CONSUMED_WORKFLOW_EVIDENCE"]] as const) {
				const entries = audit.filter(entry => entry.model === model);
				const turns = entries.map(entry => entry.content);
				const yieldAt = turns.findIndex(content => content.length === 0);
				assert.deepEqual(turns.slice(yieldAt), [[], [{ type: "text", text }]], `${model}: one empty yield, then one continuation`);
				// A subagent has no user to ask and no parent task to resume; only a child that has contact_supervisor is pointed at it.
				const decision = model === "coordinator" ? " If you need a decision, use contact_supervisor." : "";
				assert.ok(entries.at(-1).notice.endsWith(`\n\nAction: Read the results above and continue your assigned task, or report your result.${decision} Do not silently yield or rerun completed work.`), `${model} was woken with: ${entries.at(-1).notice}`);
			}
			return;
		}
		assert.equal(result.finalOutput, "CONSUMED_reviewer: PERSONA_EVIDENCE");
		for (const model of ["reviewer", "arm-a", "arm-b"]) {
			assert.equal(audit.filter((entry) => entry.model === model && entry.content.some((part: { text?: string }) => part.text === `CONSUMED_${model}: PERSONA_EVIDENCE`)).length, 1, `${model} consumes its waited-for results without another wake`);
			const readTurns: string[][] = audit.filter((entry) => entry.model === model)
				.map((entry) => entry.content.filter((part: { name?: string }) => part.name === "read").map((part: { arguments: { path: string } }) => part.arguments.path))
				.filter((paths: string[]) => paths.length > 0);
			// First the addresses the wait reply named, then any saved child output those archives list by path.
			const [referenced = [], ...followUps] = readTurns;
			assert.equal(referenced.length, model === "arm-a" ? 2 : 1);
			for (const file of referenced) {
				assert.ok(fs.existsSync(file), `${model} was given ${file}, which no longer exists`);
				assert.equal(path.basename(path.dirname(file)), "output-archives", "a wait reply names the lasting completion archive");
				assert.equal(file.startsWith(path.join(DIRS.results, "nested") + path.sep), model !== "reviewer", "ordinary workflow and nested result namespaces are both exercised");
			}
			assert.deepEqual(followUps.map((paths) => paths.length), [model === "arm-b" ? 1 : 2], `${model} reads each child's saved output the archives list`);
			for (const file of followUps.flat()) {
				assert.ok(fs.existsSync(file));
				assert.match(path.basename(file), /_output\.md$/);
			}
		}
	} finally {
		await factory.dispose();
		setChildSessionFactory(undefined);
		for (const key of ["PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_SUBAGENTS_NATIVE_WAIT_AUDIT"]) {
			if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
});
