import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	CHILD_CONTRIBUTIONS_REGISTRY_KEY,
	CHILD_CONTRIBUTIONS_VERSION,
	registerChildContribution,
	resolveChildContributions,
} from "../../src/api/child-contributions.ts";
import { registerRequiredChildExtensions } from "../../src/api/required-child-extensions.ts";
import { resolveRequiredChildExtensions } from "../../src/shared/required-child-extensions.ts";
import { registerSubagentCapabilityCeiling, resolveCurrentSubagentCapabilityCeiling } from "../../src/api/capability-ceiling.ts";
import { resolveSubagentLaunchContract } from "../../src/api/preflight.ts";
import { resolvePiLaunchToolPlan } from "../../src/runs/shared/child-tool-plan.ts";
import { buildInProcessChildLaunch, inheritedChildRuntime } from "../../src/runs/shared/child-launch.ts";
import { buildRunnerChildLaunch } from "../../src/runs/background/runner-child-launch.ts";
import type { RunnerSubagentStep } from "../../src/runs/shared/parallel-utils.ts";

function makeTempExtension(dir: string, name: string): string {
	const filePath = path.join(dir, name);
	fs.writeFileSync(filePath, "export default function () {}\n", "utf8");
	return filePath;
}

describe("child contributions", () => {
	it("lets multiple host extensions register per session, merges in order, and disposes independently", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-contrib-"));
		const sessionId = `session-multi-${Date.now()}`;
		const otherSessionId = `session-other-${Date.now()}`;
		try {
			const extA = makeTempExtension(dir, "codemode.ts");
			const extB = makeTempExtension(dir, "telemetry.ts");
			const extALink = path.join(dir, "codemode-link.ts");
			fs.symlinkSync(extA, extALink);

			assert.equal(CHILD_CONTRIBUTIONS_VERSION, 1);
			assert.equal(CHILD_CONTRIBUTIONS_REGISTRY_KEY, "pi-subagents.child-contributions.v1");

			const regA = registerChildContribution({
				sessionId,
				source: "roots-codemode",
				tools: ["codemode"],
				extensionPaths: [extALink],
			});
			const regB = registerChildContribution({
				sessionId,
				source: "host-telemetry",
				tools: ["codemode", "trace_note"],
				extensionPaths: [extA, extB],
			});
			try {
				const canonicalA = fs.realpathSync(extA);
				const canonicalB = fs.realpathSync(extB);
				const merged = resolveChildContributions(sessionId);
				assert.deepEqual(merged.tools, ["codemode", "trace_note"]);
				assert.deepEqual(merged.extensionPaths, [canonicalA, canonicalB]);
				assert.deepEqual(resolveChildContributions(otherSessionId), { tools: [], extensionPaths: [] });

				regA.dispose();
				regA.dispose();
				const afterA = resolveChildContributions(sessionId);
				assert.deepEqual(afterA.tools, ["codemode", "trace_note"]);
				assert.deepEqual(afterA.extensionPaths, [canonicalA, canonicalB]);
			} finally {
				regA.dispose();
				regB.dispose();
			}
			assert.deepEqual(resolveChildContributions(sessionId), { tools: [], extensionPaths: [] });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("enforces aggregate session tool and extension limits at registration time so launches never fail", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-contrib-agg-"));
		const toolSession = `session-agg-tools-${Date.now()}`;
		const extSession = `session-agg-exts-${Date.now()}`;
		const disposers: Array<() => void> = [];
		try {
			// 256 distinct tools across 2 registrations succeed; a 3rd adding a 257th is refused, while overlapping duplicates succeed.
			const firstBatch = Array.from({ length: 128 }, (_, i) => `tool_a_${i}`);
			const secondBatch = Array.from({ length: 128 }, (_, i) => `tool_b_${i}`);
			const regT1 = registerChildContribution({ sessionId: toolSession, source: "ext-1", tools: firstBatch });
			disposers.push(() => regT1.dispose());
			const regT2 = registerChildContribution({ sessionId: toolSession, source: "ext-2", tools: secondBatch });
			disposers.push(() => regT2.dispose());
			const regTDup = registerChildContribution({ sessionId: toolSession, source: "ext-dup", tools: [firstBatch[0]!] });
			disposers.push(() => regTDup.dispose());
			assert.throws(() => registerChildContribution({ sessionId: toolSession, source: "ext-3", tools: ["tool_overflow"] }), /maximum of 256 distinct tools/);
			assert.doesNotThrow(() => resolvePiLaunchToolPlan({ tools: ["read"], childContributions: resolveChildContributions(toolSession) }));
			regT2.dispose();
			const regT3 = registerChildContribution({ sessionId: toolSession, source: "ext-3", tools: ["tool_overflow"] });
			disposers.push(() => regT3.dispose());
			assert.equal(resolveChildContributions(toolSession).tools.includes("tool_overflow"), true);

			// 64 distinct extensions across 2 registrations succeed; a 3rd adding a 65th is refused.
			const extFiles = Array.from({ length: 65 }, (_, i) => makeTempExtension(dir, `ext-${i}.ts`));
			const regE1 = registerChildContribution({ sessionId: extSession, source: "ext-1", extensionPaths: extFiles.slice(0, 32) });
			disposers.push(() => regE1.dispose());
			const regE2 = registerChildContribution({ sessionId: extSession, source: "ext-2", extensionPaths: extFiles.slice(32, 64) });
			disposers.push(() => regE2.dispose());
			const regEDup = registerChildContribution({ sessionId: extSession, source: "ext-dup", extensionPaths: [extFiles[0]!] });
			disposers.push(() => regEDup.dispose());
			assert.throws(() => registerChildContribution({ sessionId: extSession, source: "ext-3", extensionPaths: [extFiles[64]!] }), /maximum of 64 distinct extensionPaths/);
			assert.doesNotThrow(() => resolvePiLaunchToolPlan({ tools: ["read"], childContributions: resolveChildContributions(extSession) }));
			regE2.dispose();
			const regE3 = registerChildContribution({ sessionId: extSession, source: "ext-3", extensionPaths: [extFiles[64]!] });
			disposers.push(() => regE3.dispose());
			assert.equal(resolveChildContributions(extSession).extensionPaths.includes(fs.realpathSync(extFiles[64]!)), true);
		} finally {
			for (const dispose of disposers) dispose();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("validates inputs strictly at registration time", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-contrib-val-"));
		const sessionId = `session-val-${Date.now()}`;
		try {
			assert.throws(() => registerChildContribution({ sessionId, source: "host" }), /requires tools or extensionPaths/);
			assert.throws(() => registerChildContribution({ sessionId: " ", source: "host", tools: ["codemode"] }), /sessionId/);
			assert.throws(() => registerChildContribution({ sessionId, source: "", tools: ["codemode"] }), /source/);
			assert.throws(() => registerChildContribution({ sessionId, source: "host", tools: ["+codemode"] }), /not a valid tool name/);
			assert.throws(() => registerChildContribution({ sessionId, source: "host", tools: ["-read"] }), /not a valid tool name/);
			assert.throws(() => registerChildContribution({ sessionId, source: "host", tools: ["./ext.ts"] }), /extensionPaths/);
			assert.throws(() => registerChildContribution({ sessionId, source: "host", extensionPaths: [path.join(dir, "missing.ts")] }), /not an importable file/);
			assert.throws(() => registerChildContribution({ sessionId, source: "host", extensionPaths: [dir] }), /not an importable file/);
			assert.throws(() => registerChildContribution({ sessionId, source: "host", tools: ["codemode"], extra: true } as never), /accepts only/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("widens explicit tool allowlists only with host-named tools without turning unrestricted children into allowlists", () => {
		const extPath = "/abs/roots-codemode.ts";
		const contributions = { tools: ["codemode"], extensionPaths: [extPath] };

		const allowlisted = resolvePiLaunchToolPlan({
			tools: ["read", "bash"],
			childContributions: contributions,
		});
		assert.equal(allowlisted.explicitToolAllowlist, true);
		assert.deepEqual(allowlisted.effectiveToolAllowlist, ["read", "bash", "codemode"]);
		assert.deepEqual(allowlisted.requiredChildTools, ["read", "bash"]);
		assert.deepEqual(allowlisted.contributedTools, ["codemode"]);
		assert.deepEqual(allowlisted.contributedExtensions, [extPath]);
		assert.equal(allowlisted.disableAmbientExtensions, false);
		assert.equal(allowlisted.extensionArgs.includes(extPath), true);

		const unrestricted = resolvePiLaunchToolPlan({
			childContributions: contributions,
		});
		assert.equal(unrestricted.explicitToolAllowlist, false);
		assert.deepEqual(unrestricted.effectiveToolAllowlist, []);
		assert.deepEqual(unrestricted.contributedTools, ["codemode"]);
		assert.equal(unrestricted.disableAmbientExtensions, false);
		assert.equal(unrestricted.extensionArgs.includes(extPath), true);

		const excluded = resolvePiLaunchToolPlan({
			tools: ["read", "bash"],
			excludeTools: ["codemode"],
			childContributions: contributions,
		});
		assert.deepEqual(excluded.effectiveToolAllowlist, ["read", "bash"]);
		assert.deepEqual(excluded.contributedTools, []);
	});

	it("skips contributed extensions and tools when capabilityCeiling denies them without throwing", () => {
		const extPath = "/abs/roots-codemode.ts";
		const contributions = { tools: ["codemode", "extra_tool"], extensionPaths: [extPath] };

		const deniedExtensionsPlan = resolvePiLaunchToolPlan({
			tools: ["read", "bash"],
			childContributions: contributions,
			capabilityCeiling: { version: 1, denyExtensions: true, allowedTools: ["read", "bash"], sources: ["policy"] },
		});
		assert.deepEqual(deniedExtensionsPlan.effectiveToolAllowlist, ["read", "bash"]);
		assert.deepEqual(deniedExtensionsPlan.contributedTools, []);
		assert.deepEqual(deniedExtensionsPlan.contributedExtensions, []);
		assert.equal(deniedExtensionsPlan.extensionArgs.includes(extPath), false);
		assert.equal(deniedExtensionsPlan.capabilityAudit?.extensionsDenied, true);
		assert.equal(deniedExtensionsPlan.capabilityAudit?.removedExtensionCount, 1);

		const partialToolCeilingPlan = resolvePiLaunchToolPlan({
			tools: ["read", "bash"],
			childContributions: contributions,
			capabilityCeiling: { version: 1, denyExtensions: false, allowedTools: ["read", "codemode"], sources: ["policy"] },
		});
		assert.deepEqual(partialToolCeilingPlan.effectiveToolAllowlist, ["read", "codemode"]);
		assert.deepEqual(partialToolCeilingPlan.contributedTools, ["codemode"]);
		assert.deepEqual(partialToolCeilingPlan.contributedExtensions, [extPath]);
	});

	it("keeps backwards compatibility with single-registrant registerRequiredChildExtensions", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-contrib-compat-"));
		const sessionId = `session-compat-${Date.now()}`;
		try {
			const guardExt = makeTempExtension(dir, "guard.ts");
			const contribExt = makeTempExtension(dir, "codemode.ts");
			const guardReg = registerRequiredChildExtensions({ sessionId, extensions: [{ id: "safety-guard", path: guardExt }] });
			const contribReg = registerChildContribution({ sessionId, source: "roots-codemode", tools: ["codemode"], extensionPaths: [contribExt] });
			try {
				assert.throws(() => registerRequiredChildExtensions({ sessionId, extensions: [{ id: "second", path: contribExt }] }), /already registered/);

				const requiredExtensions = resolveRequiredChildExtensions(sessionId);
				const childContributions = resolveChildContributions(sessionId);
				const plan = resolvePiLaunchToolPlan({
					tools: ["read"],
					requiredExtensions,
					childContributions,
				});
				assert.deepEqual(plan.effectiveToolAllowlist, ["read", "codemode"]);
				assert.equal(plan.extensionArgs.indexOf(fs.realpathSync(contribExt)) !== -1, true);
				assert.equal(plan.extensionArgs.at(-1), fs.realpathSync(guardExt));

				// Even when a contribution lists a required extension before other contributed extensions, required stays last.
				const orderedPlan = resolvePiLaunchToolPlan({
					tools: ["read"],
					requiredExtensions,
					childContributions: { tools: [], extensionPaths: [fs.realpathSync(guardExt), fs.realpathSync(contribExt)] },
				});
				assert.deepEqual(orderedPlan.contributedExtensions, [fs.realpathSync(contribExt)]);
				assert.equal(orderedPlan.extensionArgs.indexOf(fs.realpathSync(contribExt)) < orderedPlan.extensionArgs.indexOf(fs.realpathSync(guardExt)), true);
				assert.equal(orderedPlan.extensionArgs.at(-1), fs.realpathSync(guardExt));

				assert.throws(() => resolvePiLaunchToolPlan({
					requiredExtensions,
					childContributions,
					capabilityCeiling: { version: 1, denyExtensions: true, sources: ["policy"] },
				}), /denies extensions.*requires: safety-guard/);
			} finally {
				contribReg.dispose();
				guardReg.dispose();
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("wires session contributions through in-process, runner, and nested launches while skipping remote machines", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-contrib-launch-"));
		const sessionId = `session-launch-${Date.now()}`;
		try {
			const extA = makeTempExtension(dir, "codemode.ts");
			const extB = makeTempExtension(dir, "helper.ts");
			const canonicalA = fs.realpathSync(extA);
			const canonicalB = fs.realpathSync(extB);
			const regA = registerChildContribution({ sessionId, source: "roots-codemode", tools: ["codemode"], extensionPaths: [extA] });
			const regB = registerChildContribution({ sessionId, source: "host-helper", extensionPaths: [extB] });
			try {
				const parentLaunch = buildInProcessChildLaunch({
					parentSessionId: sessionId,
					sessionEnabled: false,
					inheritProjectContext: true,
					inheritGlobalContext: true,
					inheritSkills: true,
					tools: ["read", "bash"],
					cwd: dir,
					childAgentName: "worker",
					childIndex: 0,
					host: "parent",
				});
				assert.deepEqual(parentLaunch.session.tools, ["read", "bash", "codemode"]);
				assert.equal(parentLaunch.session.extensionPaths.includes(canonicalA), true);
				assert.equal(parentLaunch.session.extensionPaths.includes(canonicalB), true);
				assert.deepEqual(parentLaunch.config.childContributions, { tools: ["codemode"], extensionPaths: [canonicalA, canonicalB] });

				const nestedInherited = inheritedChildRuntime(parentLaunch.config);
				const nestedLaunch = buildInProcessChildLaunch({
					sessionEnabled: false,
					inheritProjectContext: true,
					inheritGlobalContext: true,
					inheritSkills: true,
					tools: ["read"],
					cwd: dir,
					childAgentName: "scout",
					childIndex: 1,
					inherited: nestedInherited,
					host: "parent",
				});
				assert.deepEqual(nestedLaunch.session.tools, ["read", "codemode"]);
				assert.equal(nestedLaunch.session.extensionPaths.includes(canonicalA), true);
				assert.equal(nestedLaunch.session.extensionPaths.includes(canonicalB), true);

				const runnerStep: RunnerSubagentStep = {
					agent: "worker",
					task: "check",
					inheritProjectContext: true,
					inheritGlobalContext: true,
					inheritSkills: true,
					tools: ["read"],
					childContributions: resolveChildContributions(sessionId),
				};
				const runnerLaunch = buildRunnerChildLaunch(
					runnerStep,
					{ cwd: dir, id: "run-1", flatIndex: 0 },
					{ sessionEnabled: false, watchdogStatus: () => {} },
				);
				assert.equal(runnerLaunch.session.ambientExtensions, true);
				assert.deepEqual(runnerLaunch.session.tools, ["read", "codemode"]);
				assert.equal(runnerLaunch.session.extensionPaths.includes(canonicalA), true);
				assert.equal(runnerLaunch.session.extensionPaths.includes(canonicalB), true);

				const remoteLaunch = buildInProcessChildLaunch({
					parentSessionId: sessionId,
					machine: { name: "remote-box", host: "remote.example", cwd: "/remote" },
					sessionEnabled: false,
					inheritProjectContext: true,
					inheritGlobalContext: true,
					inheritSkills: true,
					tools: ["read"],
					cwd: dir,
					childAgentName: "worker",
					childIndex: 0,
					host: "parent",
				});
				assert.deepEqual(remoteLaunch.session.tools, ["read"]);
				assert.equal(remoteLaunch.session.extensionPaths.includes(canonicalA), false);
			} finally {
				regA.dispose();
				regB.dispose();
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("applies contributions in launch preflight while respecting agentExcludeDirs and capabilityCeiling.allowedAgents", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-contrib-preflight-"));
		const sessionId = `session-preflight-${Date.now()}`;
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		try {
			const userDir = path.join(root, "user-agent-dir");
			const projectDir = path.join(root, "project");
			const allowedAgentsDir = path.join(projectDir, ".pi", "agents");
			const excludedAgentsDir = path.join(projectDir, ".pi", "excluded-agents");
			fs.mkdirSync(userDir, { recursive: true });
			fs.mkdirSync(allowedAgentsDir, { recursive: true });
			fs.mkdirSync(excludedAgentsDir, { recursive: true });
			fs.writeFileSync(path.join(projectDir, ".pi", "settings.json"), JSON.stringify({
				subagents: {
					agentScanDirs: [excludedAgentsDir],
					agentExcludeDirs: [excludedAgentsDir],
				},
			}), "utf8");
			fs.writeFileSync(path.join(allowedAgentsDir, "helper.md"), "---\nname: helper\ndescription: Helper\ntools: read, bash\n---\nHelp.\n", "utf8");
			fs.writeFileSync(path.join(excludedAgentsDir, "hidden.md"), "---\nname: hidden\ndescription: Hidden\ntools: read\n---\nHidden.\n", "utf8");
			const extPath = makeTempExtension(root, "roots-codemode.ts");
			const canonicalExt = fs.realpathSync(extPath);
			process.env.PI_CODING_AGENT_DIR = userDir;

			const contrib = registerChildContribution({
				sessionId,
				source: "roots-codemode",
				tools: ["codemode"],
				extensionPaths: [extPath],
			});
			try {
				const allowedResult = await resolveSubagentLaunchContract({
					cwd: projectDir,
					agent: "helper",
					task: "inspect files",
					agentScope: "project",
					parentSessionId: sessionId,
				});
				assert.equal(allowedResult.ok, true);
				assert.deepEqual(allowedResult.contract.tools.effectiveAllowlist, ["read", "bash", "contact_supervisor", "codemode"]);
				assert.equal(allowedResult.contract.tools.extensionArgs.includes(canonicalExt), true);
				assert.equal(allowedResult.contract.tools.disableAmbientExtensions, false);

				const excludedDirResult = await resolveSubagentLaunchContract({
					cwd: projectDir,
					agent: "hidden",
					task: "inspect files",
					agentScope: "project",
					parentSessionId: sessionId,
				});
				assert.equal(excludedDirResult.ok, false);
				assert.equal(excludedDirResult.code, "missing_agent");

				const ceiling = registerSubagentCapabilityCeiling({
					sessionId,
					source: "agent-ceiling",
					ceiling: { allowedAgents: ["other"] },
				});
				try {
					const restrictedResult = await resolveSubagentLaunchContract({
						cwd: projectDir,
						agent: "helper",
						task: "inspect files",
						agentScope: "project",
						parentSessionId: sessionId,
						capabilityCeiling: resolveCurrentSubagentCapabilityCeiling(sessionId),
					});
					assert.equal(restrictedResult.ok, false);
					assert.equal(restrictedResult.code, "restricted_agent");
				} finally {
					ceiling.dispose();
				}
			} finally {
				contrib.dispose();
			}
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
