import * as path from "node:path";
import { readRequiredExtensionsSetting } from "../../agents/agents.ts";
import { resolveRequiredChildExtensions, snapshotRequiredChildExtensions, type RequiredChildExtensionSnapshot } from "../../shared/required-child-extensions.ts";

const SETTING_ID_PREFIX = "subagents.requiredExtensions.";

export interface LaunchRequiredChildExtensionsInput {
	/** Parent session whose host registration applies. */
	sessionId: string | undefined;
	/** Launch directory; its trusted project's settings add entries. */
	cwd: string;
	/** The launching session's project trust; undefined when the host has no trust concept. */
	projectTrusted: boolean | undefined;
	/**
	 * False when settings cannot apply: nested and runner-hosted launches inherit the
	 * snapshot their root launch resolved, and external runners and machine-placed
	 * children skip non-mandatory entries, so they never read settings.
	 */
	readSettings: boolean;
}

/** A safe evidence id for a settings entry, named after the setting so errors and evidence point back to it. */
function settingEntryId(file: string, taken: ReadonlySet<string>): string {
	const stem = path.basename(file, path.extname(file));
	const name = (stem === "index" ? path.basename(path.dirname(file)) : stem).replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 96) || "extension";
	let id = `${SETTING_ID_PREFIX}${name}`;
	for (let suffix = 2; taken.has(id); suffix++) id = `${SETTING_ID_PREFIX}${name}-${suffix}`;
	return id;
}

/**
 * The required child extension snapshot a launch resolves when it carries none: the
 * host registration for the session plus `subagents.requiredExtensions` from user
 * settings and the trusted project's settings. A settings file the host already
 * registered keeps the host entry.
 */
export function resolveLaunchRequiredChildExtensions(input: LaunchRequiredChildExtensionsInput): RequiredChildExtensionSnapshot {
	const registered = resolveRequiredChildExtensions(input.sessionId);
	if (!input.readSettings) return registered;
	const files = readRequiredExtensionsSetting(input.cwd, input.projectTrusted !== false).filter((file) => !registered.some((entry) => entry.path === file));
	if (files.length === 0) return registered;
	const ids = new Set(registered.map(({ id }) => id));
	const fromSettings = files.map((file) => {
		const id = settingEntryId(file, ids);
		ids.add(id);
		return { id, path: file };
	});
	return snapshotRequiredChildExtensions([...registered, ...fromSettings], "Required child extensions");
}
