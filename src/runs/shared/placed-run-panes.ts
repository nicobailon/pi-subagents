import * as fs from "node:fs";
import * as path from "node:path";
import type { PlacementMachineReference } from "../../shared/types.ts";
import type { HerdrRunIdentity } from "./herdr-placed-run.ts";
import { placedRunJournalDir } from "./placed-run-owner.ts";
import type { PlacementPaneHost, PlacementSockets } from "./placement-host.ts";

/** A pane a placed run recorded (PlacedRunOwner.journal). */
export interface PlacedRunPaneRecord {
	file: string;
	identity: HerdrRunIdentity;
	machine: PlacementMachineReference;
	sourceRunId: string;
	state: string;
}

function parseRecord(file: string): PlacedRunPaneRecord | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: unknown; identity?: Partial<HerdrRunIdentity>; machine?: { provider?: unknown }; sourceRunId?: unknown; state?: unknown };
		const identity = raw.identity;
		if (raw.version !== 1 || typeof raw.sourceRunId !== "string" || !raw.machine || typeof raw.machine.provider !== "string" || !identity
			|| typeof identity.runId !== "string" || typeof identity.workspaceId !== "string" || typeof identity.paneId !== "string" || typeof identity.tabId !== "string") return undefined;
		return { file, identity: identity as HerdrRunIdentity, machine: raw.machine as PlacementMachineReference, sourceRunId: raw.sourceRunId, state: typeof raw.state === "string" ? raw.state : "ready" };
	} catch {
		return undefined;
	}
}

/** The panes a subagent run's placed children opened that are not yet recorded as closed. */
export function openPlacedRunPanes(sourceRunId: string, journalDir = placedRunJournalDir()): PlacedRunPaneRecord[] {
	let names: string[];
	try { names = fs.readdirSync(journalDir).filter((name) => name.endsWith(".json")); } catch { return []; }
	return names.map((name) => parseRecord(path.join(journalDir, name))).filter((record): record is PlacedRunPaneRecord => record !== undefined && record.sourceRunId === sourceRunId && record.state !== "closed");
}

async function hostFor(machine: PlacementMachineReference): Promise<PlacementPaneHost<PlacementSockets> | undefined> {
	if (machine.provider === "rex") return (await import("./rex-pane-host.ts")).rexPaneHost as unknown as PlacementPaneHost<PlacementSockets>;
	if (machine.provider === "herdr") return (await import("./herdr-pane-host.ts")).herdrPaneHost as unknown as PlacementPaneHost<PlacementSockets>;
	if (machine.provider === "herdr-core") return (await import("./herdr-core-host.ts")).herdrCoreHost as unknown as PlacementPaneHost<PlacementSockets>;
	return undefined;
}

/**
 * Close the still-open panes of a finished placed run, keeping its session for a later resume.
 * A pane the user already closed counts as closed. Each closed pane is marked closed in its journal record.
 */
export async function closePlacedRunPanes(sourceRunId: string, deps: { journalDir?: string; hostFor?: (machine: PlacementMachineReference) => Promise<PlacementPaneHost<PlacementSockets> | undefined> } = {}): Promise<{ closed: number; failures: string[] }> {
	const failures: string[] = []; let closed = 0;
	for (const record of openPlacedRunPanes(sourceRunId, deps.journalDir)) {
		try {
			const host = await (deps.hostFor ?? hostFor)(record.machine);
			if (!host) throw new Error(`no pane host for machine provider '${record.machine.provider}'`);
			const connection = await host.connect(record.machine);
			try {
				await host.closeOwnedPane(connection, { workspaceId: record.identity.workspaceId, tabId: record.identity.tabId, paneId: record.identity.paneId }, { runId: record.identity.runId, terminalId: record.identity.terminalId, agentName: record.identity.agentName });
			} finally {
				await connection.close();
			}
			const raw = JSON.parse(fs.readFileSync(record.file, "utf8")) as Record<string, unknown>;
			fs.writeFileSync(record.file, JSON.stringify({ ...raw, state: "closed", updatedAt: Date.now() }), { mode: 0o600 });
			closed++;
		} catch (error) {
			failures.push(`pane ${record.identity.paneId}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { closed, failures };
}
