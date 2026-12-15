import {
	SUBAGENT_WATCHDOG_WARNING_TYPE,
	type WatchdogWarning,
	type WatchdogWarningDetails,
	type WatchdogWarningMessage,
} from "./types.ts";

function escapeXmlText(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function escapeXmlAttribute(value: string): string {
	return escapeXmlText(value).replace(/"/g, "&quot;");
}

function tag(name: string, value: string | number | boolean | undefined): string | undefined {
	if (value === undefined) return undefined;
	return `<${name}>${escapeXmlText(String(value))}</${name}>`;
}

export function normalizeWatchdogWarningDetails(warning: WatchdogWarning, extras: Partial<WatchdogWarningDetails> = {}): WatchdogWarningDetails {
	return {
		...warning,
		category: warning.category ?? extras.category ?? "other",
		source: warning.source ?? extras.source ?? "main",
		...extras,
	};
}

export function formatWatchdogWarningContent(warning: WatchdogWarning): string {
	const details = normalizeWatchdogWarningDetails(warning);
	const attrs = [
		`severity="${escapeXmlAttribute(details.severity)}"`,
		`importance="${escapeXmlAttribute(details.importance)}"`,
		`category="${escapeXmlAttribute(details.category)}"`,
		`source="${escapeXmlAttribute(details.source)}"`,
		`guidance="weigh, don't blindly obey"`,
	];
	const optionalTags = [
		tag("agent", details.agent),
		tag("run_id", details.runId),
		tag("state", details.state),
		tag("stale", details.stale),
	];
	return [
		`<subagent_watchdog ${attrs.join(" ")}>`,
		`<summary>${escapeXmlText(details.summary)}</summary>`,
		`<evidence>${escapeXmlText(details.evidence)}</evidence>`,
		`<recommended_action>${escapeXmlText(details.recommendedAction)}</recommended_action>`,
		...optionalTags.filter((line): line is string => Boolean(line)),
		details.severity === "blocker"
			? "<blocker_guidance>If this warning changes the outcome, produce a new self-contained final answer after addressing it.</blocker_guidance>"
			: undefined,
		"</subagent_watchdog>",
	].filter((line): line is string => Boolean(line)).join("\n");
}

export function createWatchdogWarningMessage(
	warning: WatchdogWarning,
	options: { display?: boolean; details?: Partial<WatchdogWarningDetails> } = {},
): WatchdogWarningMessage {
	const details = normalizeWatchdogWarningDetails(warning, options.details);
	return {
		customType: SUBAGENT_WATCHDOG_WARNING_TYPE,
		content: formatWatchdogWarningContent(details),
		display: options.display ?? true,
		details,
	};
}

function titleCase(value: string): string {
	return value.split("-").map((part) => part ? `${part[0]?.toUpperCase()}${part.slice(1)}` : part).join(" ");
}

export function stateLabels(warning: WatchdogWarning): string[] {
	const labels: string[] = [];
	if (warning.state === "displayed") labels.push("displayed");
	if (warning.stale || warning.state === "stale") labels.push("stale");
	if (warning.state === "failed") labels.push("failed review");
	if (warning.state === "stalemate") labels.push("stalemate");
	return labels;
}

export function formatWatchdogWarningRenderText(warning: WatchdogWarningDetails): string {
	const labels = stateLabels(warning);
	const subject = warning.severity === "blocker" ? "Blocker" : "Concern";
	const lines = [
		`Subagent watchdog ${subject}${labels.length ? ` (${labels.join(", ")})` : ""}: ${warning.summary}`,
		`Evidence: ${warning.evidence}`,
		`Recommended action: ${warning.recommendedAction}`,
		`Importance: ${titleCase(warning.importance)} · Category: ${titleCase(warning.category)} · Source: ${warning.source}${warning.agent ? ` · Agent: ${warning.agent}` : ""}${warning.runId ? ` · Run: ${warning.runId}` : ""}`,
	];
	if (warning.state === "failed" && warning.error) lines.push(`Failure: ${warning.error}`);
	if (warning.state === "stalemate" && warning.stalemateRepeats !== undefined) {
		lines.push(`Same warning ${warning.stalemateRepeats} time${warning.stalemateRepeats === 1 ? "" : "s"} in a row; the watchdog stopped continuing the run.`);
	}
	if (warning.stale || warning.state === "stale") lines.push("This warning arrived after the watchdog catch-up timeout.");
	return lines.join("\n");
}
